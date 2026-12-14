import { getBrand } from '../services/brand.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAdmin } from '../auth.js';
import { one, run } from '../db.js';
import * as mon from '../services/monitor.js';
import * as extra from '../services/monitorExtra.js';
import { systemInfo } from '../services/system.js';

const https = z.string().trim().max(500).refine((u) => u === '' || /^https:\/\/[^\s]+$/.test(u), 'URL https:// attendue');

export default async function monitorRoutes(app: FastifyInstance) {
  const guard = { preHandler: requireAdmin };

  app.get('/monitor/overview', guard, async (req) => {
    const hours = Math.min(168, Math.max(1, Number((req.query as { hours?: string }).hours) || 24));
    const s = await systemInfo();
    return {
      now: { cpu: s.cpuPercent, mem: Math.round((1 - s.ram.free / s.ram.total) * 1000) / 10, disk: Math.round((1 - s.disk.free / s.disk.total) * 1000) / 10, load: s.load[0], uptime: s.uptime, ramTotal: s.ram.total, diskTotal: s.disk.total },
      series: mon.series(hours), sites: mon.monitorSites(), events: mon.recentEvents(), config: mon.readAlerts(),
    };
  });

  /** Vue détaillée : serveur (réseau, swap, services, processus), panel, et consommation / trafic de chaque projet. */
  app.get('/monitor/detail', guard, async (req) => {
    const hours = Math.min(168, Math.max(1, Number((req.query as { hours?: string }).hours) || 24));
    return extra.extraOverview(hours);
  });

  app.get('/monitor/sites/:id/series', guard, async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    if (!one('SELECT 1 FROM sites WHERE id = ?', id)) return reply.code(404).send({ error: 'Site introuvable' });
    const hours = Math.min(168, Math.max(1, Number((req.query as { hours?: string }).hours) || 24));
    return { series: extra.siteSeries(id, hours) };
  });

  app.put('/monitor/config', guard, async (req, reply) => {
    const p = z.object({
      webhook: https, email: z.string().trim().max(200).refine((e) => e === '' || /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e), 'Adresse e-mail invalide'),
      disk: z.number().int().min(50).max(99), mem: z.number().int().min(50).max(99), certDays: z.number().int().min(1).max(60),
      notify: z.object({ siteDown: z.boolean(), resources: z.boolean(), certs: z.boolean(), backups: z.boolean() }),
    }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: p.error.issues[0]?.message ?? 'Requête invalide' });
    mon.saveAlerts(p.data);
    return { config: mon.readAlerts() };
  });

  app.put('/monitor/sites/:id', guard, async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const p = z.object({ enabled: z.boolean(), path: z.string().trim().regex(/^\/[^\s]*$/, 'Chemin commençant par /').max(200), expect: z.string().trim().max(60).regex(/^(\s*(\d{3}|\dxx|\d{3}-\d{3})\s*)(,\s*(\d{3}|\dxx|\d{3}-\d{3})\s*)*$|^$/i, 'Codes attendus invalides') }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: p.error.issues[0]?.message ?? 'Requête invalide' });
    if (!one('SELECT 1 FROM sites WHERE id = ?', id)) return reply.code(404).send({ error: 'Site introuvable' });
    run('INSERT OR IGNORE INTO monitor_sites (site_id) VALUES (?)', id);
    run("UPDATE monitor_sites SET enabled = ?, path = ?, expect = ?, fails = 0, state = CASE WHEN ? = 0 THEN 'unknown' ELSE state END WHERE site_id = ?", p.data.enabled ? 1 : 0, p.data.path, p.data.expect, p.data.enabled ? 1 : 0, id);
    return { ok: true };
  });

  app.post('/monitor/test', guard, async (_req, reply) => {
    const c = mon.readAlerts();
    if (!c.webhook && !c.email) return reply.code(400).send({ error: 'Aucun canal configuré (webhook ou e-mail)' });
    const errors = await mon.notify('Test d’alerte', 'Si vous lisez ce message, les alertes de ' + (getBrand()?.name ?? 'Farbound Panel') + ' fonctionnent.', 'ok');
    return errors.length ? reply.code(502).send({ error: errors.join(' · ') }) : { ok: true };
  });
}
