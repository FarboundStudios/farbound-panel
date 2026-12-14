import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../auth.js';
import { all, one, run } from '../db.js';
import type { Site } from '../types.js';
import { assertPublicTarget, computeNext, executeTask, isTaskRunning, type CronTask } from '../services/cron.js';
import { nextRun, parseCron } from '../services/cronExpr.js';

const FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'connection', 'transfer-encoding', 'upgrade']);

const headerSchema = z.object({
  name: z.string().trim().regex(/^[A-Za-z0-9-]{1,64}$/, 'Nom d’en-tête invalide'),
  value: z.string().max(2000).refine((v) => !/[\r\n]/.test(v), 'Valeur d’en-tête invalide'),
});

const urlSchema = z.object({
  url: z.string().trim().max(2000).refine((u) => { try { return ['http:', 'https:'].includes(new URL(u).protocol); } catch { return false; } }, 'URL http(s) invalide'),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']).default('GET'),
  headers: z.array(headerSchema).max(20).default([]),
  body: z.string().max(20_000).default(''),
  expect: z.string().trim().max(60).regex(/^(\s*(\d{3}|\dxx|\d{3}-\d{3})\s*)(,\s*(\d{3}|\dxx|\d{3}-\d{3})\s*)*$|^$/i, 'Codes attendus invalides (ex. 200,204 ou 2xx)').default(''),
  follow_redirects: z.boolean().default(true),
  verify_tls: z.boolean().default(true),
});

const taskSchema = z.object({
  name: z.string().trim().min(1).max(80),
  kind: z.enum(['url', 'command', 'php']),
  site_id: z.number().int().nullable().default(null),
  schedule: z.string().trim().min(1).max(100),
  timeout_s: z.number().int().min(1).max(3600).default(60),
  enabled: z.boolean().default(true),
  url: urlSchema.optional(),
  command: z.string().max(2000).optional(),
  php: z.object({ script: z.string().trim().min(1).max(300), args: z.string().max(500).default('') }).optional(),
});

function loadSiteFor(req: FastifyRequest, siteId: number): Site | undefined {
  const site = one<Site>('SELECT * FROM sites WHERE id = ?', siteId);
  return site && (req.user!.role === 'admin' || site.owner_id === req.user!.id) ? site : undefined;
}

function loadTask(req: FastifyRequest, reply: FastifyReply): CronTask | undefined {
  const t = one<CronTask>('SELECT * FROM cron_tasks WHERE id = ?', Number((req.params as { id: string }).id));
  if (!t || (req.user!.role !== 'admin' && t.owner_id !== req.user!.id)) {
    reply.code(404).send({ error: 'Tâche introuvable' });
    return undefined;
  }
  return t;
}

const view = (t: CronTask & { site_domain?: string | null; owner?: string }) => ({
  ...t, enabled: !!t.enabled, running: isTaskRunning(t.id), config: JSON.parse(t.config) as unknown,
});

/** Construit la configuration enregistrée (en-têtes sous forme d'objet) ; lève une erreur lisible si incohérent. */
function buildConfig(d: z.infer<typeof taskSchema>): unknown {
  if (d.kind === 'url') {
    if (!d.url) throw new Error('Paramètres de la requête manquants');
    const headers: Record<string, string> = {};
    for (const h of d.url.headers) {
      if (FORBIDDEN_HEADERS.has(h.name.toLowerCase())) throw new Error(`L’en-tête ${h.name} ne peut pas être défini`);
      headers[h.name] = h.value;
    }
    return { ...d.url, headers };
  }
  if (!d.site_id) throw new Error('Choisissez le site dans lequel exécuter la tâche');
  if (d.kind === 'command') {
    if (!d.command?.trim()) throw new Error('Commande manquante');
    return { command: d.command.trim() };
  }
  if (!d.php) throw new Error('Script PHP manquant');
  if (/(^|[\\/])\.\.([\\/]|$)/.test(d.php.script) || d.php.script.startsWith('/')) throw new Error('Chemin du script : relatif au dossier du site, sans « .. »');
  return d.php;
}

export default async function cronRoutes(app: FastifyInstance) {
  app.get('/cron/tasks', { preHandler: requireAuth }, async (req) => {
    const admin = req.user!.role === 'admin';
    const rows = all<CronTask & { site_domain: string | null; owner: string }>(
      `SELECT c.*, s.domain AS site_domain, u.username AS owner FROM cron_tasks c
       LEFT JOIN sites s ON s.id = c.site_id JOIN users u ON u.id = c.owner_id
       ${admin ? '' : 'WHERE c.owner_id = ?'} ORDER BY c.id`, ...(admin ? [] : [req.user!.id]),
    );
    return rows.map(view);
  });

  app.post('/cron/preview', { preHandler: requireAuth }, async (req, reply) => {
    const p = z.object({ schedule: z.string().trim().max(100) }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Requête invalide' });
    try {
      const spec = parseCron(p.data.schedule);
      const out: number[] = [];
      let t = Date.now();
      for (let i = 0; i < 5; i++) { const n = nextRun(spec, t); if (n === null) break; out.push(n); t = n; }
      return { next: out };
    } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
  });

  const save = async (req: FastifyRequest, reply: FastifyReply, existing?: CronTask) => {
    const p = taskSchema.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: p.error.issues[0]?.message ?? 'Requête invalide' });
    const d = p.data;
    if (d.site_id !== null && !loadSiteFor(req, d.site_id)) return reply.code(404).send({ error: 'Site introuvable' });
    let config: unknown;
    try {
      config = buildConfig(d);
      parseCron(d.schedule);
      if (d.kind === 'url' && req.user!.role !== 'admin') await assertPublicTarget(d.url!.url);
    } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    const next = d.enabled ? computeNext(d.schedule) : null;
    if (existing) {
      run('UPDATE cron_tasks SET site_id=?, name=?, kind=?, schedule=?, config=?, timeout_s=?, enabled=?, next_run=? WHERE id=?',
        d.site_id, d.name, d.kind, d.schedule, JSON.stringify(config), d.timeout_s, d.enabled ? 1 : 0, next, existing.id);
      return view(one<CronTask>('SELECT * FROM cron_tasks WHERE id = ?', existing.id)!);
    }
    const r = run('INSERT INTO cron_tasks (owner_id, site_id, name, kind, schedule, config, timeout_s, enabled, next_run, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      req.user!.id, d.site_id, d.name, d.kind, d.schedule, JSON.stringify(config), d.timeout_s, d.enabled ? 1 : 0, next, Date.now());
    return view(one<CronTask>('SELECT * FROM cron_tasks WHERE id = ?', Number(r.lastInsertRowid))!);
  };

  app.post('/cron/tasks', { preHandler: requireAuth }, async (req, reply) => save(req, reply));
  app.put('/cron/tasks/:id', { preHandler: requireAuth }, async (req, reply) => {
    const t = loadTask(req, reply);
    if (t) return save(req, reply, t);
  });

  app.post('/cron/tasks/:id/toggle', { preHandler: requireAuth }, async (req, reply) => {
    const t = loadTask(req, reply);
    if (!t) return;
    const enabled = !t.enabled;
    run('UPDATE cron_tasks SET enabled = ?, next_run = ? WHERE id = ?', enabled ? 1 : 0, enabled ? computeNext(t.schedule) : null, t.id);
    return view(one<CronTask>('SELECT * FROM cron_tasks WHERE id = ?', t.id)!);
  });

  app.delete('/cron/tasks/:id', { preHandler: requireAuth }, async (req, reply) => {
    const t = loadTask(req, reply);
    if (!t) return;
    run('DELETE FROM cron_tasks WHERE id = ?', t.id);
    return { ok: true };
  });

  /** Lance la tâche tout de suite (en arrière-plan) ; le résultat apparaît dans l'historique. */
  app.post('/cron/tasks/:id/run', { preHandler: requireAuth }, async (req, reply) => {
    const t = loadTask(req, reply);
    if (!t) return;
    if (isTaskRunning(t.id)) return reply.code(409).send({ error: 'La tâche est déjà en cours d’exécution' });
    void executeTask(t, 'manual');
    return { started: true };
  });

  app.get('/cron/tasks/:id/runs', { preHandler: requireAuth }, async (req, reply) => {
    const t = loadTask(req, reply);
    if (!t) return;
    return all('SELECT id, started, duration_ms, status, trigger, output FROM cron_runs WHERE task_id = ? ORDER BY id DESC LIMIT 50', t.id);
  });
}
