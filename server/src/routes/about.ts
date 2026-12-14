import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { requireAdmin } from '../auth.js';
import { DATA_DIR } from '../config.js';
import { all, one } from '../db.js';
import { certStatus, runCertMaintenance } from '../services/systemJobs.js';
import { edition } from '../services/edition.js';
import * as rt from '../services/runtimes.js';
import { componentStatus } from '../services/systemOps.js';

const count = (sql: string) => one<{ n: number }>(sql)?.n ?? 0;

export default async function aboutRoutes(app: FastifyInstance) {
  /** Fiche d'identité du panel : version, environnement d'exécution, composants et chiffres clés (administrateur). */
  app.get('/about', { preHandler: requireAdmin }, async () => {
    const e = edition();
    const entry = path.resolve(import.meta.dirname, '..', 'index.js');
    const builtAt = fs.statSync(entry, { throwIfNoEntry: false })?.mtimeMs ?? null;
    const dbSize = fs.statSync(path.join(DATA_DIR, 'panel.db'), { throwIfNoEntry: false })?.size ?? 0;
    return {
      version: e.version,
      edition: e.edition,
      builtAt,
      node: process.version,
      platform: `${os.type()} ${os.release()} (${os.arch()})`,
      hostname: os.hostname(),
      panelUptime: Math.round(process.uptime()),
      serverUptime: Math.round(os.uptime()),
      memory: { rss: process.memoryUsage().rss, heapLimit: Number(process.env.NODE_OPTIONS?.match(/max-old-space-size=(\d+)/)?.[1] ?? 0) },
      dataDir: DATA_DIR,
      dbSize,
      counts: {
        sites: count('SELECT COUNT(*) n FROM sites'),
        accounts: count('SELECT COUNT(*) n FROM users'),
        databases: count('SELECT COUNT(*) n FROM user_databases'),
        mailDomains: count('SELECT COUNT(*) n FROM mail_domains'),
        ftp: count('SELECT COUNT(*) n FROM ftp_accounts'),
        admins2fa: count("SELECT COUNT(*) n FROM users WHERE role = 'admin' AND totp_enabled = 1"),
        admins: count("SELECT COUNT(*) n FROM users WHERE role = 'admin'"),
      },
      components: await componentStatus().catch(() => ({})),
      certs: await certStatus().catch(() => null),
      siteCerts: all<{ domain: string; cert_expires: number | null }>('SELECT domain, cert_expires FROM sites WHERE https = 1 ORDER BY cert_expires').map((s) => ({ domain: s.domain, expires: s.cert_expires })),
      php: rt.listInstalled('php').map((i) => ({ version: i.version, flavor: i.flavor })),
      node_versions: rt.listInstalled('node').map((i) => i.version),
    };
  });

  /** Lance tout de suite la maintenance des certificats (elle tourne déjà seule chaque jour). */
  app.post('/certs/maintain', { preHandler: requireAdmin }, async (_req, reply) => {
    try { return { job: await runCertMaintenance() }; }
    catch (e) { return reply.code(409).send({ error: (e as Error).message.slice(0, 200) }); }
  });
}
