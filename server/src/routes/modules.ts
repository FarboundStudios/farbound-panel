import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { requireAdmin } from '../auth.js';
import { SYSTEM_AVAILABLE } from '../config.js';
import { all, one, run } from '../db.js';
import { edition } from '../services/edition.js';
import * as mod from '../services/modules.js';
import { helper } from '../services/systemOps.js';

/**
 * Modules — réservé à l'édition communautaire (edition.json). L'édition officielle ne les expose pas : ces routes y répondent 404.
 * Un module s'exécute avec les droits du panel : toutes les routes sont réservées aux administrateurs.
 */
const BUNDLED_DIR = path.resolve(import.meta.dirname, '..', '..', '..', 'modules');

function bundled(): { dir: string; manifest: mod.Manifest }[] {
  const out: { dir: string; manifest: mod.Manifest }[] = [];
  try {
    for (const e of fs.readdirSync(BUNDLED_DIR, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const dir = path.join(BUNDLED_DIR, e.name);
      try { out.push({ dir, manifest: mod.parseManifest(JSON.parse(fs.readFileSync(path.join(dir, 'module.json'), 'utf8'))) }); } catch { /* module d'exemple illisible : ignoré */ }
    }
  } catch { /* pas de dossier modules */ }
  return out;
}

const summary = (m: mod.Manifest) => ({
  id: m.id, name: m.name, version: m.version, author: m.author, description: m.description, icon: m.icon, homepage: m.homepage,
  fields: m.fields, ports: m.ports,
  requires: m.requires.map((r) => ({ bin: r.bin, hint: r.hint, installer: r.installer ?? null, present: mod.binExists(r.bin) })),
  steps: m.install.map((s) => Object.keys(s)[0]), commands: [...m.install.filter((s): s is { run: string } => 'run' in s).map((s) => s.run), m.start],
});

function loadInstance(req: FastifyRequest, reply: FastifyReply): mod.InstanceRow | undefined {
  const r = one<mod.InstanceRow>('SELECT * FROM module_instances WHERE id = ?', Number((req.params as { id: string }).id));
  if (!r) { reply.code(404).send({ error: 'Instance introuvable' }); return undefined; }
  return r;
}

const portTargets = (m: mod.Manifest, values: Record<string, string>): string[] => m.ports.flatMap((k) => {
  const p = m.fields.find((f) => f.key === k);
  const proto = p && p.type === 'port' ? p.protocol : 'tcp';
  return (proto === 'both' ? ['tcp', 'udp'] : [proto]).map((x) => `${values[k]}/${x}`);
});

async function openPorts(targets: string[]): Promise<string[]> {
  const notes: string[] = [];
  if (!SYSTEM_AVAILABLE) return targets.length ? ['Pare-feu : module Système indisponible, ouvrez les ports à la main.'] : notes;
  for (const t of targets) {
    const r = await helper(['ufw-allow', t]).catch(() => null);
    notes.push(r && r.code === 0 ? `Port ${t} ouvert dans le pare-feu.` : `Port ${t} : pare-feu (ufw) non installé ou refus — ouvrez-le dans Système → Pare-feu si besoin.`);
  }
  return notes;
}
async function closePorts(targets: string[]): Promise<void> {
  if (!SYSTEM_AVAILABLE) return;
  for (const t of targets) await helper(['ufw-delete', t]).catch(() => undefined);
}

export default async function moduleRoutes(app: FastifyInstance) {
  app.addHook('preHandler', async (req, reply) => {
    if (edition().edition !== 'community') return reply.code(404).send({ error: 'Introuvable' });
    return requireAdmin(req, reply);
  });

  // ------------------------------------------------------------------ catalogue --
  app.get('/modules', async () => {
    const installed = all<{ id: string; manifest: string; source: string; installed_at: number }>('SELECT * FROM modules ORDER BY name');
    const ids = new Set(installed.map((m) => m.id));
    return {
      installed: installed.map((m) => ({ ...summary(JSON.parse(m.manifest) as mod.Manifest), source: m.source, installedAt: m.installed_at, instances: one<{ c: number }>('SELECT COUNT(*) c FROM module_instances WHERE module_id = ?', m.id)!.c })),
      available: bundled().filter((b) => !ids.has(b.manifest.id)).map((b) => summary(b.manifest)),
      systemAvailable: SYSTEM_AVAILABLE,
    };
  });

  app.post('/modules/install-bundled', async (req, reply) => {
    const p = z.object({ id: z.string().regex(/^[a-z0-9-]{2,41}$/) }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Requête invalide' });
    const b = bundled().find((x) => x.manifest.id === p.data.id);
    if (!b) return reply.code(404).send({ error: 'Module introuvable' });
    try { return summary(await mod.registerModuleFromDir(b.dir, 'fourni avec le panel')); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
  });

  app.post('/modules/install-url', async (req, reply) => {
    const p = z.object({ url: z.string().trim().max(500), sha256: z.string().regex(/^[0-9a-fA-F]{64}$/).optional() }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Adresse invalide' });
    try { return summary(await mod.installModuleFromUrl(p.data.url, p.data.sha256)); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
  });

  app.delete('/modules/:id', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (one('SELECT 1 FROM module_instances WHERE module_id = ?', id)) return reply.code(409).send({ error: 'Supprimez d’abord les instances de ce module' });
    run('DELETE FROM modules WHERE id = ?', id);
    if (/^[a-z0-9-]{2,41}$/.test(id)) await fsp.rm(path.join(mod.MODULES_DIR, id), { recursive: true, force: true });
    return { ok: true };
  });

  // ------------------------------------------------------------------ instances --
  const view = async (r: mod.InstanceRow) => {
    const m = mod.getManifest(r.module_id);
    const u = await mod.usage(r.id);
    return {
      id: r.id, name: r.name, module_id: r.module_id, module: m ? { name: m.name, icon: m.icon, fields: m.fields } : null,
      values: JSON.parse(r.values_json) as Record<string, string>, autostart: !!r.autostart, install_state: r.state, error: r.error,
      ports: JSON.parse(r.ports) as string[], createdAt: r.created_at, ...mod.state(r.id), usage: u,
    };
  };

  app.get('/modules/instances', async () => Promise.all(all<mod.InstanceRow>('SELECT * FROM module_instances ORDER BY id').map(view)));

  app.post('/modules/instances', async (req, reply) => {
    const p = z.object({ module_id: z.string(), name: z.string().trim().min(1).max(60), values: z.record(z.unknown()).default({}), autostart: z.boolean().default(false) }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Requête invalide' });
    const m = mod.getManifest(p.data.module_id);
    if (!m) return reply.code(404).send({ error: 'Module introuvable' });
    for (const r of m.requires) if (!mod.binExists(r.bin)) return reply.code(400).send({ error: `« ${r.bin} » est requis par ce module et introuvable sur le serveur${r.hint ? ` — ${r.hint}` : ''}` });
    let values: Record<string, string>;
    try { values = mod.resolveValues(m, p.data.values); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    const targets = portTargets(m, values);
    const ins = run('INSERT INTO module_instances (module_id, name, dir, values_json, autostart, state, ports, created_at) VALUES (?,?,?,?,?,?,?,?)',
      m.id, p.data.name, '', JSON.stringify(values), p.data.autostart ? 1 : 0, 'installing', JSON.stringify(targets), Date.now());
    const id = Number(ins.lastInsertRowid);
    const dir = mod.safeInstanceDir(p.data.name, id);
    await fsp.mkdir(dir, { recursive: true });
    run('UPDATE module_instances SET dir = ? WHERE id = ?', dir, id);
    const notes = await openPorts(targets);
    void mod.installInstance(id);                      // en arrière-plan : la console de l'instance montre l'avancement
    return reply.code(202).send({ ...(await view(one<mod.InstanceRow>('SELECT * FROM module_instances WHERE id = ?', id)!)), notes });
  });

  app.get('/modules/instances/:id', async (req, reply) => { const r = loadInstance(req, reply); if (r) return view(r); });

  app.patch('/modules/instances/:id', async (req, reply) => {
    const r = loadInstance(req, reply); if (!r) return;
    const p = z.object({ autostart: z.boolean().optional(), name: z.string().trim().min(1).max(60).optional(), values: z.record(z.unknown()).optional() }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Requête invalide' });
    if (p.data.values) {
      if (mod.isRunning(r.id)) return reply.code(409).send({ error: 'Arrêtez l’instance avant de changer ses réglages' });
      const m = mod.getManifest(r.module_id);
      if (!m) return reply.code(404).send({ error: 'Module introuvable' });
      let values: Record<string, string>;
      try { values = mod.resolveValues(m, { ...(JSON.parse(r.values_json) as Record<string, string>), ...p.data.values }, r.id); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
      const next = portTargets(m, values), prev = JSON.parse(r.ports) as string[];
      await closePorts(prev.filter((t) => !next.includes(t)));
      await openPorts(next.filter((t) => !prev.includes(t)));
      run('UPDATE module_instances SET values_json = ?, ports = ? WHERE id = ?', JSON.stringify(values), JSON.stringify(next), r.id);
    }
    if (p.data.autostart !== undefined) run('UPDATE module_instances SET autostart = ? WHERE id = ?', p.data.autostart ? 1 : 0, r.id);
    if (p.data.name) run('UPDATE module_instances SET name = ? WHERE id = ?', p.data.name, r.id);
    return view(one<mod.InstanceRow>('SELECT * FROM module_instances WHERE id = ?', r.id)!);
  });

  for (const action of ['start', 'stop', 'restart'] as const) {
    app.post(`/modules/instances/:id/${action}`, async (req, reply) => {
      const r = loadInstance(req, reply); if (!r) return;
      try {
        if (action !== 'start') await mod.stopInstance(r.id);
        if (action !== 'stop') mod.startInstance(r);
      } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
      return view(r);
    });
  }

  app.post('/modules/instances/:id/input', async (req, reply) => {
    const r = loadInstance(req, reply); if (!r) return;
    const p = z.object({ line: z.string().max(1000) }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Requête invalide' });
    try { mod.sendInput(r.id, p.data.line); } catch (e) { return reply.code(409).send({ error: (e as Error).message }); }
    return { ok: true };
  });

  app.delete('/modules/instances/:id', async (req, reply) => {
    const r = loadInstance(req, reply); if (!r) return;
    await mod.stopInstance(r.id);
    await closePorts(JSON.parse(r.ports) as string[]);
    run('DELETE FROM module_instances WHERE id = ?', r.id);
    if (r.dir && path.dirname(r.dir) === mod.INSTANCES_DIR) await fsp.rm(r.dir, { recursive: true, force: true });
    return { ok: true };
  });

  app.get('/modules/instances/:id/logs', async (req, reply) => {
    const r = loadInstance(req, reply); if (!r) return;
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    const send = (ev: string, data: unknown) => res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
    send('backlog', mod.getLogs(r.id));
    const off = mod.subscribe(r.id, (l) => send('log', l), () => send('state', mod.state(r.id)));
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    req.raw.on('close', () => { clearInterval(ping); off(); });
  });

  // --------------------------------------------------------------------- fichiers --
  /** Chemin dans le dossier de l'instance, sans lien symbolique sur le trajet (le programme du module peut en créer). */
  async function resolveIn(r: mod.InstanceRow, rel: string): Promise<string> {
    const parts = rel.split('/').filter((x) => x && x !== '.');
    if (parts.includes('..') || rel.includes('\0')) throw new Error('Chemin refusé');
    let cur = r.dir;
    for (const c of parts) {
      cur = path.join(cur, c);
      const st = await fsp.lstat(cur).catch(() => null);
      if (st?.isSymbolicLink()) throw new Error('Les liens symboliques ne sont pas suivis');
    }
    return cur;
  }

  app.get('/modules/instances/:id/files', async (req, reply) => {
    const r = loadInstance(req, reply); if (!r) return;
    const rel = String((req.query as { path?: string }).path ?? '');
    try {
      const dir = await resolveIn(r, rel);
      const list = await fsp.readdir(dir, { withFileTypes: true });
      const entries = await Promise.all(list.slice(0, 2000).map(async (e) => {
        const st = await fsp.lstat(path.join(dir, e.name)).catch(() => null);
        return { name: e.name, type: e.isDirectory() ? 'dir' : e.isSymbolicLink() ? 'link' : 'file', size: st?.size ?? 0, mtime: st ? Math.floor(st.mtimeMs) : 0 };
      }));
      entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
      return { path: rel, entries };
    } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
  });

  app.get('/modules/instances/:id/files/content', async (req, reply) => {
    const r = loadInstance(req, reply); if (!r) return;
    try {
      const f = await resolveIn(r, String((req.query as { path?: string }).path ?? ''));
      const st = await fsp.lstat(f);
      if (!st.isFile() || st.size > 2 * 1024 * 1024) throw new Error('Fichier introuvable ou trop volumineux pour l’éditeur (2 Mo)');
      return { content: await fsp.readFile(f, 'utf8') };
    } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
  });

  app.put('/modules/instances/:id/files/content', { bodyLimit: 3 * 1024 * 1024 }, async (req, reply) => {
    const r = loadInstance(req, reply); if (!r) return;
    const p = z.object({ path: z.string().max(1000), content: z.string().max(2 * 1024 * 1024) }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Requête invalide' });
    try {
      const f = await resolveIn(r, p.data.path);
      const st = await fsp.lstat(f);
      if (!st.isFile()) throw new Error('Ce n’est pas un fichier');
      await fsp.writeFile(f, p.data.content);
      return { ok: true };
    } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
  });

  app.delete('/modules/instances/:id/files', async (req, reply) => {
    const r = loadInstance(req, reply); if (!r) return;
    const p = z.object({ path: z.string().min(1).max(1000) }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Requête invalide' });
    try {
      const f = await resolveIn(r, p.data.path);
      if (f === r.dir) throw new Error('Le dossier de l’instance ne peut pas être supprimé ici');
      await fsp.rm(f, { recursive: true, force: false });
      return { ok: true };
    } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
  });
}
