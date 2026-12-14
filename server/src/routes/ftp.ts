import type { FastifyInstance } from 'fastify';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { hashPassword, requireAdmin, requireAuth } from '../auth.js';
import { all, one, run } from '../db.js';
import type { Plan, Site } from '../types.js';
import * as ftp from '../services/ftp.js';

interface AccountRow {
  id: number; site_id: number; username: string; subdir: string; readonly: number; enabled: number;
  last_login: number | null; created_at: number; domain: string; owner: string;
}

const FTP_RESERVED = /^(root|admin|anonymous|ftp|nobody|www-data|farboundpanel)$/;
const accountView = (a: AccountRow) => ({ ...a, readonly: !!a.readonly, enabled: !!a.enabled });
const newPassword = () => crypto.randomBytes(12).toString('base64url');
const passwordSchema = z.string().min(10, 'Mot de passe : 10 caractères minimum').max(200);

const settingsSchema = z.object({
  enabled: z.boolean(),
  port: z.number().int().min(1).max(65535),
  pasvMin: z.number().int().min(1024).max(65535),
  pasvMax: z.number().int().min(1024).max(65535),
  publicIp: z.string().regex(/^(\d{1,3}\.){3}\d{1,3}$/, 'Adresse IPv4 publique attendue').or(z.literal('')),
  requireTls: z.boolean(),
}).refine((s) => s.pasvMin <= s.pasvMax, 'Plage passive invalide');

function serverInfo(admin: boolean) {
  const s = ftp.readSettings();
  const st = ftp.status();
  const base = { enabled: s.enabled, running: st.running, port: s.port, publicIp: s.publicIp, tlsAvailable: st.tlsAvailable, requireTls: s.requireTls };
  return admin ? { ...base, pasvMin: s.pasvMin, pasvMax: s.pasvMax, error: st.error, sessions: ftp.sessionCount() } : base;
}

const SELECT = `SELECT a.id, a.site_id, a.username, a.subdir, a.readonly, a.enabled, a.last_login, a.created_at, s.domain, u.username AS owner
                FROM ftp_accounts a JOIN sites s ON s.id = a.site_id JOIN users u ON u.id = s.owner_id`;

export default async function ftpRoutes(app: FastifyInstance) {
  app.get('/ftp/server', { preHandler: requireAuth }, async (req) => serverInfo(req.user!.role === 'admin'));

  app.put('/ftp/server', { preHandler: requireAdmin }, async (req, reply) => {
    const p = settingsSchema.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: p.error.issues[0]?.message ?? 'Requête invalide' });
    if (p.data.requireTls && !ftp.tlsAvailable()) {
      return reply.code(400).send({ error: 'TLS requis impossible : définissez FTP_TLS_CERT et FTP_TLS_KEY puis redémarrez le panel' });
    }
    ftp.writeSettings(p.data);
    try {
      if (p.data.enabled) await ftp.start();
      else await ftp.stop();
    } catch (e) {
      return reply.code(500).send({ error: `Le serveur FTP n’a pas pu démarrer : ${(e as Error).message}`, ...serverInfo(true) });
    }
    return serverInfo(true);
  });

  app.get('/ftp/accounts', { preHandler: requireAuth }, async (req) => {
    const q = z.object({ site_id: z.coerce.number().int().optional() }).parse(req.query);
    const u = req.user!;
    const where: string[] = [];
    const params: number[] = [];
    if (u.role !== 'admin') { where.push('s.owner_id = ?'); params.push(u.id); }
    if (q.site_id) { where.push('a.site_id = ?'); params.push(q.site_id); }
    return all<AccountRow>(`${SELECT}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY a.id`, ...params).map(accountView);
  });

  app.post('/ftp/accounts', { preHandler: requireAuth }, async (req, reply) => {
    const p = z.object({
      site_id: z.number().int(),
      name: z.string().regex(/^[a-z0-9._-]{2,32}$/, 'Identifiant : 2 à 32 caractères a-z / 0-9 . _ -'),
      // false = identifiant exact, sans le préfixe p<id>_ (administrateurs seulement)
      prefix: z.boolean().default(true),
      password: passwordSchema.optional(),
      readonly: z.boolean().default(false),
      subdir: z.string().max(120).default(''),
    }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: p.error.issues[0]?.message ?? 'Requête invalide' });
    const d = p.data;
    const user = req.user!;
    const site = one<Site>('SELECT * FROM sites WHERE id = ?', d.site_id);
    if (!site || (user.role !== 'admin' && site.owner_id !== user.id)) return reply.code(404).send({ error: 'Site introuvable' });

    if (user.role !== 'admin') {
      const plan = user.plan_id ? one<Plan>('SELECT * FROM plans WHERE id = ?', user.plan_id) : undefined;
      if (!plan) return reply.code(403).send({ error: 'Aucun plan attribué à votre compte' });
      const n = one<{ c: number }>('SELECT COUNT(*) c FROM ftp_accounts a JOIN sites s ON s.id = a.site_id WHERE s.owner_id = ?', user.id)!.c;
      if (n >= plan.max_ftp) return reply.code(403).send({ error: `Limite atteinte (${plan.max_ftp} comptes FTP)` });
    }
    let subdir: string;
    try { subdir = ftp.normalizeSubdir(d.subdir); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }

    if (d.prefix && !/^[a-z0-9]{2,16}$/.test(d.name)) return reply.code(400).send({ error: 'Identifiant : 2 à 16 caractères a-z / 0-9 (caractères . _ - réservés aux noms sans préfixe)' });
    if (!d.prefix && user.role !== 'admin') return reply.code(403).send({ error: 'Les identifiants sans préfixe sont réservés aux administrateurs' });
    if (!d.prefix && FTP_RESERVED.test(d.name)) return reply.code(400).send({ error: 'Identifiant réservé' });
    const username = d.prefix ? `p${site.id}_${d.name}` : d.name;
    if (one('SELECT 1 FROM ftp_accounts WHERE username = ?', username)) return reply.code(409).send({ error: 'Cet identifiant existe déjà' });
    fs.mkdirSync(path.join(site.root_dir, subdir), { recursive: true });

    const password = d.password ?? newPassword();
    const r = run(
      'INSERT INTO ftp_accounts (site_id, username, password_hash, subdir, readonly, created_at) VALUES (?,?,?,?,?,?)',
      site.id, username, hashPassword(password), subdir, d.readonly ? 1 : 0, Date.now(),
    );
    const info = serverInfo(false);
    return { id: Number(r.lastInsertRowid), username, password, server: info };
  });

  app.patch('/ftp/accounts/:id', { preHandler: requireAuth }, async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const row = one<AccountRow>(`${SELECT} WHERE a.id = ?`, id);
    const site = row ? one<Site>('SELECT * FROM sites WHERE id = ?', row.site_id) : undefined;
    if (!row || !site || (req.user!.role !== 'admin' && site.owner_id !== req.user!.id)) return reply.code(404).send({ error: 'Compte introuvable' });
    const p = z.object({
      password: passwordSchema.optional(),
      regenerate: z.boolean().optional(),
      enabled: z.boolean().optional(),
      readonly: z.boolean().optional(),
      subdir: z.string().max(120).optional(),
      // Nouvel identifiant (administrateurs) : exact, sans préfixe imposé
      username: z.string().regex(/^[a-z0-9._-]{2,32}$/, 'Identifiant : 2 à 32 caractères a-z / 0-9 . _ -').optional(),
    }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: p.error.issues[0]?.message ?? 'Requête invalide' });
    const d = p.data;
    if (d.username !== undefined && d.username !== row.username) {
      if (req.user!.role !== 'admin') return reply.code(403).send({ error: 'Renommer un identifiant est réservé aux administrateurs' });
      if (FTP_RESERVED.test(d.username)) return reply.code(400).send({ error: 'Identifiant réservé' });
      if (one('SELECT 1 FROM ftp_accounts WHERE username = ? AND id <> ?', d.username, id)) return reply.code(409).send({ error: 'Cet identifiant existe déjà' });
      run('UPDATE ftp_accounts SET username = ? WHERE id = ?', d.username, id);
    }

    let password: string | undefined;
    if (d.password || d.regenerate) {
      password = d.password ?? newPassword();
      run('UPDATE ftp_accounts SET password_hash = ? WHERE id = ?', hashPassword(password), id);
    }
    if (d.enabled !== undefined) run('UPDATE ftp_accounts SET enabled = ? WHERE id = ?', d.enabled ? 1 : 0, id);
    if (d.readonly !== undefined) run('UPDATE ftp_accounts SET readonly = ? WHERE id = ?', d.readonly ? 1 : 0, id);
    if (d.subdir !== undefined) {
      try {
        const sub = ftp.normalizeSubdir(d.subdir);
        fs.mkdirSync(path.join(site.root_dir, sub), { recursive: true });
        run('UPDATE ftp_accounts SET subdir = ? WHERE id = ?', sub, id);
      } catch (e) {
        return reply.code(400).send({ error: (e as Error).message });
      }
    }
    ftp.closeAccount(id);
    return { ok: true, password };
  });

  app.delete('/ftp/accounts/:id', { preHandler: requireAuth }, async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const row = one<AccountRow>(`${SELECT} WHERE a.id = ?`, id);
    const site = row ? one<Site>('SELECT * FROM sites WHERE id = ?', row.site_id) : undefined;
    if (!row || !site || (req.user!.role !== 'admin' && site.owner_id !== req.user!.id)) return reply.code(404).send({ error: 'Compte introuvable' });
    run('DELETE FROM ftp_accounts WHERE id = ?', id);
    ftp.closeAccount(id);
    return { ok: true };
  });
}
