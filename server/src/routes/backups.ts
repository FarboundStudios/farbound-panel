import type { FastifyInstance } from 'fastify';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { requireAdmin } from '../auth.js';
import { all, one } from '../db.js';
import { decrypt } from '../secrets.js';
import * as bk from '../services/backup.js';
import { parseCron } from '../services/cronExpr.js';
import type { Conn, Engine } from '../services/dbEngines.js';
import { diskFree } from '../services/system.js';

const ids = z.union([z.literal('all'), z.array(z.number().int()).max(500)]);

function adminConn(serverId: number): Conn {
  const s = one<{ engine: Engine; host: string; port: number; admin_user: string; admin_password_enc: string }>('SELECT * FROM db_servers WHERE id = ?', serverId);
  if (!s) throw new Error('Serveur de bases introuvable');
  return { engine: s.engine, host: s.host, port: s.port, user: s.admin_user, password: decrypt(s.admin_password_enc) };
}

export default async function backupRoutes(app: FastifyInstance) {
  const guard = { preHandler: requireAdmin };

  app.get('/backups', guard, async () => ({
    backups: await bk.listBackups(),
    state: bk.getState(),
    config: bk.readConfig(),
    next: bk.nextScheduled(),
    free: await diskFree(bk.BACKUP_DIR).catch(() => null),
    sites: all('SELECT id, domain FROM sites ORDER BY domain'),
    databases: all('SELECT d.id, d.name, s.name AS server FROM user_databases d JOIN db_servers s ON s.id = d.server_id ORDER BY d.name'),
  }));
  app.get('/backups/state', guard, async () => bk.getState());

  app.post('/backups', guard, async (req, reply) => {
    const p = z.object({ panel: z.boolean(), sites: ids, databases: ids }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Requête invalide' });
    try { bk.startBackup({ ...p.data, trigger: 'manual' }, (ok, summary) => notifyResult(ok, summary)); } catch (e) { return reply.code(409).send({ error: (e as Error).message }); }
    return { started: true };
  });

  app.put('/backups/settings', guard, async (req, reply) => {
    const p = z.object({ enabled: z.boolean(), schedule: z.string().trim().max(100), keep: z.number().int().min(1).max(60), panel: z.boolean(), sites: ids, databases: ids }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Requête invalide' });
    try { parseCron(p.data.schedule); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    bk.saveConfig(p.data);
    return { config: bk.readConfig(), next: bk.nextScheduled() };
  });

  app.get('/backups/:name/download', guard, async (req, reply) => {
    const name = (req.params as { name: string }).name;
    if (!bk.NAME_RE.test(name)) return reply.code(400).send({ error: 'Nom invalide' });
    const file = path.join(bk.BACKUP_DIR, name);
    const st = await fsp.stat(file).catch(() => null);
    if (!st) return reply.code(404).send({ error: 'Sauvegarde introuvable' });
    return reply.header('Content-Type', 'application/x-tar').header('Content-Length', st.size)
      .header('Content-Disposition', `attachment; filename="${name}"`).header('X-Content-Type-Options', 'nosniff').send(fs.createReadStream(file));
  });

  app.delete('/backups/:name', guard, async (req, reply) => {
    try { await bk.deleteBackup((req.params as { name: string }).name); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    return { ok: true };
  });

  /** Restauration : fichiers d'un site, ou une base. (Le panel lui-même se restaure en ligne de commande : `farboundpanel restore-panel`.) */
  app.post('/backups/:name/restore', guard, async (req, reply) => {
    const name = (req.params as { name: string }).name;
    const p = z.discriminatedUnion('type', [
      z.object({ type: z.literal('site'), domain: z.string().regex(/^[a-z0-9.-]+$/).max(253) }),
      z.object({ type: z.literal('database'), database_id: z.number().int() }),
    ]).safeParse(req.body);
    if (!p.success || !bk.NAME_RE.test(name)) return reply.code(400).send({ error: 'Requête invalide' });
    try {
      if (p.data.type === 'site') await bk.restoreSite(name, p.data.domain);
      else await bk.restoreDatabase(name, p.data.database_id, adminConn);
    } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    return { ok: true };
  });
}

/** Branchement des alertes (surveillance) : défini plus tard pour éviter une dépendance circulaire. */
let notifyHook: ((ok: boolean, summary: string) => void) | null = null;
export const setBackupNotifier = (fn: (ok: boolean, summary: string) => void) => { notifyHook = fn; };
export const notifyResult = (ok: boolean, summary: string) => notifyHook?.(ok, summary);
