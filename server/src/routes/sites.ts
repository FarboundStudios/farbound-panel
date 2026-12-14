import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { requireAuth } from '../auth.js';
import { APP_PORT_RANGE, MOCK, SITES_DIR, SYSTEM_AVAILABLE } from '../config.js';
import { all, getSetting, one, run } from '../db.js';
import { insertRedirect, wwwOf } from './redirects.js';
import { afterSiteCreated, requestCertificate, upsertDns } from '../services/siteHttps.js';
import type { Plan, Site } from '../types.js';
import { applyAll, applySite, removeSite } from '../services/nginx.js';
import * as pm from '../services/processManager.js';
import { dirSize } from '../services/system.js';
import { diskOf } from '../services/siteUsage.js';
import { BUILTIN_OFFLINE_HTML, OFFLINE_FILE, defaultOfflineHtml, hasCustomDefault, setDefaultOfflineHtml, validateOfflineHtml } from '../services/offlinePage.js';
import * as deps from '../services/deps.js';
import * as fpm from '../services/fpm.js';
import * as ftp from '../services/ftp.js';
import { isInstalled, phpInstalledMinors } from '../services/runtimes.js';

const domainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, 'Nom de domaine invalide');

const createSchema = z.object({
  name: z.string().trim().min(1).max(60),
  domain: domainSchema,
  type: z.enum(['node', 'php', 'static']),
  port: z.number().int().min(APP_PORT_RANGE[0]).max(65535).nullable().optional(),
  start_command: z.string().trim().max(500).nullable().optional(),
  env: z.string().max(10_000).default(''),
  autostart: z.boolean().default(false),
  php_version: z.string().regex(/^\d+\.\d+$/).nullable().optional(),
  node_version: z.string().regex(/^\d+\.\d+\.\d+$/).nullable().optional(),
  waf_mode: z.enum(['off', 'detect', 'block']).optional(),
  rate_limit: z.number().int().min(0).max(1000).optional(),
  /** Rediriger automatiquement www.<domaine> vers le domaine (domaines nus uniquement). */
  www: z.boolean().default(true),
});

const updateSchema = createSchema.omit({ type: true }).partial();

const RESERVED_PORTS = new Set([3000, 3306, 5432, 6379, 8080, 8443]);

function findFreePort(): number {
  const used = new Set(all<{ port: number }>('SELECT port FROM sites WHERE port IS NOT NULL').map((r) => r.port));
  for (let p = APP_PORT_RANGE[0]; p <= APP_PORT_RANGE[1]; p++) if (!used.has(p) && !RESERVED_PORTS.has(p)) return p;
  throw new Error('Plus aucun port libre dans la plage');
}

function view(site: Site) {
  return { ...site, autostart: !!site.autostart, https_error: getSetting(`https.err.${site.domain}`, ''), ...pm.getState(site.id) };
}

/** Récupère un site si l'utilisateur en est propriétaire (ou admin). */
function loadSite(req: FastifyRequest, reply: FastifyReply): Site | undefined {
  const id = Number((req.params as { id: string }).id);
  const site = one<Site>('SELECT * FROM sites WHERE id = ?', id);
  if (!site || (req.user!.role !== 'admin' && site.owner_id !== req.user!.id)) {
    reply.code(404).send({ error: 'Site introuvable' });
    return undefined;
  }
  return site;
}

export default async function siteRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireAuth);

  app.get('/sites', async (req) => {
    const user = req.user!;
    const rows =
      user.role === 'admin'
        ? all<Site & { owner: string }>('SELECT s.*, u.username AS owner FROM sites s JOIN users u ON u.id = s.owner_id ORDER BY s.id')
        : all<Site & { owner: string }>(
            'SELECT s.*, u.username AS owner FROM sites s JOIN users u ON u.id = s.owner_id WHERE s.owner_id = ? ORDER BY s.id',
            user.id,
          );
    return rows.map((r) => ({ ...view(r), owner: r.owner }));
  });

  app.post('/sites', async (req, reply) => {
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Requête invalide' });
    const d = parsed.data;
    const user = req.user!;

    if (user.role !== 'admin') {
      const plan = user.plan_id ? one<Plan>('SELECT * FROM plans WHERE id = ?', user.plan_id) : undefined;
      if (!plan) return reply.code(403).send({ error: 'Aucun plan de services attribué à votre compte' });
      if (!plan.allowed_types.split(',').includes(d.type)) {
        return reply.code(403).send({ error: `Le type « ${d.type} » n’est pas inclus dans votre plan` });
      }
      const count = one<{ c: number }>('SELECT COUNT(*) c FROM sites WHERE owner_id = ?', user.id)!.c;
      if (count >= plan.max_sites) return reply.code(403).send({ error: `Limite atteinte (${plan.max_sites} sites)` });
    }
    if (one('SELECT 1 FROM sites WHERE domain = ?', d.domain)) return reply.code(409).send({ error: 'Ce domaine est déjà utilisé' });

    let port: number | null = null;
    if (d.type === 'node') {
      port = d.port ?? findFreePort();
      if (RESERVED_PORTS.has(port) || one('SELECT 1 FROM sites WHERE port = ?', port)) {
        return reply.code(409).send({ error: `Le port ${port} est déjà utilisé ou réservé` });
      }
      if (!d.start_command) return reply.code(400).send({ error: 'Une commande de démarrage est requise pour Node.js' });
    }

    if (d.type === 'node' && d.node_version && !isInstalled('node', d.node_version)) {
      return reply.code(400).send({ error: `Node.js ${d.node_version} n’est pas installé` });
    }
    let phpVersion: string | null = null;
    if (d.type === 'php') {
      const minors = phpInstalledMinors();
      phpVersion = d.php_version ?? minors[0] ?? '8.3';
      // Hors mode dev, une version PHP installée est indispensable (sinon nginx pointerait vers un socket inexistant).
      if (!MOCK && !minors.includes(phpVersion)) {
        return reply.code(400).send({ error: `PHP ${phpVersion} n’est pas installé (menu Versions PHP / Node)` });
      }
    }

    const rootDir = path.join(SITES_DIR, d.domain);
    if (path.dirname(rootDir) !== SITES_DIR) return reply.code(400).send({ error: 'Domaine invalide' });
    await fs.mkdir(rootDir, { recursive: true });

    const r = run(
      `INSERT INTO sites (owner_id, name, domain, type, port, root_dir, start_command, env, autostart, php_version, node_version, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      user.id, d.name, d.domain, d.type, port, rootDir, d.start_command ?? null, d.env, d.autostart ? 1 : 0,
      phpVersion, d.type === 'node' ? (d.node_version ?? null) : null, Date.now(),
    );
    const site = one<Site>('SELECT * FROM sites WHERE id = ?', Number(r.lastInsertRowid))!;
    // www.<domaine> -> <domaine> par defaut (si ce nom n'est pas deja pris par un autre site)
    const www = d.www ? wwwOf(site.domain) : null;
    if (www) insertRedirect(site, { host: www, target: '@', code: 301, keep_path: true });
    try {
      await applySite(site);
    } catch (e) {
      run('DELETE FROM sites WHERE id = ?', site.id);
      return reply.code(500).send({ error: (e as Error).message });
    }
    if (site.type === 'php') void fpm.reconcile();
    // Cloudflare : enregistrement DNS (jamais écrasé) et HTTPS selon les options de Système → Cloudflare.
    const notes = await afterSiteCreated(site);
    return { ...view(one<Site>('SELECT * FROM sites WHERE id = ?', site.id)!), notes };
  });

  app.get('/sites/:id', async (req, reply) => {
    const site = loadSite(req, reply);
    if (site) return view(site);
  });

  app.patch('/sites/:id', async (req, reply) => {
    const site = loadSite(req, reply);
    if (!site) return;
    const parsed = updateSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Requête invalide' });
    const d = parsed.data;

    if (d.domain && d.domain !== site.domain) {
      return reply.code(400).send({ error: 'Le domaine ne peut pas être changé : recréez le site' });
    }
    if (d.port && d.port !== site.port) {
      if (site.type !== 'node') return reply.code(400).send({ error: 'Port réservé aux sites Node.js' });
      if (RESERVED_PORTS.has(d.port) || one('SELECT 1 FROM sites WHERE port = ? AND id != ?', d.port, site.id)) {
        return reply.code(409).send({ error: `Le port ${d.port} est déjà utilisé ou réservé` });
      }
    }
    if (d.node_version && site.type === 'node' && !isInstalled('node', d.node_version)) {
      return reply.code(400).send({ error: `Node.js ${d.node_version} n’est pas installé` });
    }
    if (d.php_version && site.type === 'php' && !MOCK && !phpInstalledMinors().includes(d.php_version)) {
      return reply.code(400).send({ error: `PHP ${d.php_version} n’est pas installé` });
    }
    const next: Site = {
      ...site,
      name: d.name ?? site.name,
      port: d.port ?? site.port,
      start_command: d.start_command === undefined ? site.start_command : d.start_command,
      env: d.env ?? site.env,
      autostart: d.autostart === undefined ? site.autostart : d.autostart ? 1 : 0,
      php_version: d.php_version === undefined ? site.php_version : d.php_version,
      node_version: d.node_version === undefined ? site.node_version : d.node_version,
      waf_mode: d.waf_mode ?? site.waf_mode,
      rate_limit: d.rate_limit ?? site.rate_limit,
    };
    run(
      'UPDATE sites SET name=?, port=?, start_command=?, env=?, autostart=?, php_version=?, node_version=?, waf_mode=?, rate_limit=? WHERE id=?',
      next.name, next.port, next.start_command, next.env, next.autostart, next.php_version, next.node_version, next.waf_mode, next.rate_limit, site.id,
    );
    try {
      await applySite(next);
    } catch (e) {
      run(
        'UPDATE sites SET name=?, port=?, start_command=?, env=?, autostart=?, php_version=?, node_version=?, waf_mode=?, rate_limit=? WHERE id=?',
        site.name, site.port, site.start_command, site.env, site.autostart, site.php_version, site.node_version, site.waf_mode, site.rate_limit, site.id,
      );
      return reply.code(500).send({ error: (e as Error).message });
    }
    if (next.type === 'php') void fpm.reconcile();
    return view(next);
  });

  /**
   * HTTPS d'un site : certificat Let's Encrypt validé par DNS (API Cloudflare), émis par l'assistant root.
   * `enabled` demande / retire le HTTPS, `force` redirige le HTTP vers le HTTPS (seulement une fois le certificat présent).
   */
  app.put('/sites/:id/https', async (req, reply) => {
    const site = loadSite(req, reply);
    if (!site) return;
    const p = z.object({ enabled: z.boolean().optional(), force: z.boolean().optional() }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Requête invalide' });
    const { enabled, force } = p.data;
    const before = { https: site.https, force_https: site.force_https };
    let job: string | null = null;

    if (enabled === true) {
      try {
        requestCertificate(site);
      } catch (e) {
        return reply.code(400).send({ error: (e as Error).message });
      }
    } else if (enabled === false) {
      run('UPDATE sites SET https = 0, force_https = 0 WHERE id = ?', site.id);
    }
    if (force !== undefined) {
      const cur = one<Site>('SELECT * FROM sites WHERE id = ?', site.id)!;
      if (force && !(cur.https === 1 && cur.cert_expires)) return reply.code(400).send({ error: 'Le certificat n’est pas encore prêt : la redirection ne peut pas être activée' });
      run('UPDATE sites SET force_https = ? WHERE id = ?', force ? 1 : 0, site.id);
    }
    const next = one<Site>('SELECT * FROM sites WHERE id = ?', site.id)!;
    try {
      await applySite(next);
    } catch (e) {
      run('UPDATE sites SET https = ?, force_https = ? WHERE id = ?', before.https, before.force_https, site.id);
      return reply.code(500).send({ error: (e as Error).message });
    }
    return { ...view(next), job };
  });

  /** Installation des dépendances en un clic (npm install / composer install). */
  app.get('/sites/:id/deps', async (req, reply) => {
    const site = loadSite(req, reply);
    if (site) return { found: deps.detect(site), state: deps.getState(site.id) };
  });
  app.post('/sites/:id/deps', async (req, reply) => {
    const site = loadSite(req, reply);
    if (!site) return;
    try {
      deps.start(site);
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
    return { found: deps.detect(site), state: deps.getState(site.id) };
  });

  /** Crée / remplace l'enregistrement A du site dans Cloudflare (bouton explicite : peut rediriger le trafic vers ce serveur). */
  app.post('/sites/:id/dns', async (req, reply) => {
    const site = loadSite(req, reply);
    if (!site) return;
    if (req.user!.role !== 'admin') return reply.code(403).send({ error: 'Réservé aux administrateurs' });
    try {
      return { message: await upsertDns(site.domain, 'overwrite') };
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });

  app.delete('/sites/:id', async (req, reply) => {
    const site = loadSite(req, reply);
    if (!site) return;
    const deleteFiles = (req.query as { deleteFiles?: string }).deleteFiles === '1';
    ftp.closeSite(site.id);
    await pm.stopSite(site.id);
    await removeSite(site.domain);
    run('DELETE FROM sites WHERE id = ?', site.id);
    await applyAll().catch(() => {}); // les règles d'autres sites qui visaient celui-ci (supprimées en cascade) disparaissent de leur nginx
    if (deleteFiles) await fs.rm(site.root_dir, { recursive: true, force: true });
    if (site.type === 'php') void fpm.reconcile();
    return { ok: true };
  });

  for (const action of ['start', 'stop', 'restart'] as const) {
    app.post(`/sites/:id/${action}`, async (req, reply) => {
      const site = loadSite(req, reply);
      if (!site) return;
      try {
        if (action === 'start') pm.startSite(site);
        else if (action === 'stop') await pm.stopSite(site.id);
        else await pm.restartSite(site);
      } catch (e) {
        return reply.code(400).send({ error: (e as Error).message });
      }
      return view(site);
    });
  }

  /** Consommation de chaque site (tableau de bord) : mémoire et processeur des sites Node en cours, espace disque (mis en cache). */
  app.get('/sites/usage', async (req) => {
    const user = req.user!;
    const list = user.role === 'admin' ? all<Site>('SELECT * FROM sites ORDER BY domain') : all<Site>('SELECT * FROM sites WHERE owner_id = ? ORDER BY domain', user.id);
    return Promise.all(list.map(async (s) => {
      const u = s.type === 'node' ? await pm.getUsage(s.id) : null;
      return { id: s.id, ramBytes: u ? u.ramBytes : null, cpuPercent: u ? u.cpuPercent : null, diskBytes: diskOf(s) };
    }));
  });

  app.get('/sites/:id/stats', async (req, reply) => {
    const site = loadSite(req, reply);
    if (!site) return;
    const [usage, disk] = await Promise.all([pm.getUsage(site.id), dirSize(site.root_dir)]);
    return { ...pm.getState(site.id), ramBytes: usage?.ramBytes ?? 0, cpuPercent: usage?.cpuPercent ?? 0, diskBytes: disk };
  });

  // ---- Page « hors ligne » (affichée à la place du 502 quand le site ne répond pas) ----
  const offlineFile = (site: Site) => path.join(site.root_dir, OFFLINE_FILE);
  const readCustom = async (site: Site): Promise<string | null> => {
    try {
      const st = await fs.lstat(offlineFile(site));
      if (!st.isFile()) return null; // un lien symbolique n'est pas pris en compte
      return await fs.readFile(offlineFile(site), 'utf8');
    } catch {
      return null;
    }
  };

  app.get('/sites/:id/offline-page', async (req, reply) => {
    const site = loadSite(req, reply);
    if (!site) return;
    const custom = await readCustom(site);
    return { applicable: site.type !== 'static', custom: custom !== null, html: custom ?? defaultOfflineHtml(), defaultHtml: defaultOfflineHtml(), file: OFFLINE_FILE };
  });

  app.put('/sites/:id/offline-page', async (req, reply) => {
    const site = loadSite(req, reply);
    if (!site) return;
    if (site.type === 'static') return reply.code(400).send({ error: 'Réservé aux sites Node.js et PHP (un site statique est servi directement par nginx)' });
    let html: string;
    try { html = validateOfflineHtml((req.body as { html?: unknown } | undefined)?.html); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    await fs.rm(offlineFile(site), { force: true }); // supprime un éventuel lien symbolique avant d'écrire
    await fs.writeFile(offlineFile(site), html);
    return { ok: true };
  });

  app.delete('/sites/:id/offline-page', async (req, reply) => {
    const site = loadSite(req, reply);
    if (!site) return;
    await fs.rm(offlineFile(site), { force: true });
    return { ok: true };
  });

  // Page par défaut du serveur (administrateur)
  const adminOnly = (req: FastifyRequest, reply: FastifyReply) => {
    if (req.user!.role === 'admin') return true;
    reply.code(403).send({ error: 'Réservé aux administrateurs' });
    return false;
  };
  app.get('/offline-page', async (req, reply) => {
    if (!adminOnly(req, reply)) return;
    return { custom: hasCustomDefault(), html: defaultOfflineHtml(), builtin: BUILTIN_OFFLINE_HTML };
  });
  app.put('/offline-page', async (req, reply) => {
    if (!adminOnly(req, reply)) return;
    let html: string;
    try { html = validateOfflineHtml((req.body as { html?: unknown } | undefined)?.html); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    const before = defaultOfflineHtml();
    setDefaultOfflineHtml(html);
    try { await applyAll(); } catch (e) { setDefaultOfflineHtml(before === BUILTIN_OFFLINE_HTML ? '' : before); return reply.code(500).send({ error: (e as Error).message }); }
    return { ok: true };
  });
  app.delete('/offline-page', async (req, reply) => {
    if (!adminOnly(req, reply)) return;
    setDefaultOfflineHtml('');
    try { await applyAll(); } catch (e) { return reply.code(500).send({ error: (e as Error).message }); }
    return { ok: true };
  });

  /** Console en direct (Server-Sent Events) : historique puis nouvelles lignes. */
  app.get('/sites/:id/logs', async (req, reply) => {
    const site = loadSite(req, reply);
    if (!site) return;
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send('backlog', pm.getLogs(site.id));
    send('state', pm.getState(site.id));
    const unsub = pm.subscribe(
      site.id,
      (line) => send('log', line),
      () => send('state', pm.getState(site.id)),
    );
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    req.raw.on('close', () => {
      clearInterval(ping);
      unsub();
    });
  });
}
