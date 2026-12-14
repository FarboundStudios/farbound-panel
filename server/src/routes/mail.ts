import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import crypto from 'node:crypto';
import { z } from 'zod';
import { requireAdmin, requireAuth } from '../auth.js';
import { all, one, run } from '../db.js';
import { encrypt } from '../secrets.js';
import type { Plan } from '../types.js';
import { checkHostname, checkRecords, checkVerification, expectedRecords, type DomainInfo } from '../services/dnsCheck.js';
import {
  DOMAIN_RE, EMAIL_RE, LOCAL_RE, applyMail, generateDkim, hashMailPassword, mailHostname, mailPublicIp, newSelector,
  saveMailSettings, serverStatus, setupSnippets, type MailAlias, type MailDomain, type Mailbox,
} from '../services/mail.js';

const passwordSchema = z.string().min(10, 'Mot de passe : 10 caractères minimum').max(200);
const newPassword = () => crypto.randomBytes(12).toString('base64url');

/** Applique les changements aux fichiers Postfix/Dovecot/OpenDKIM ; les erreurs deviennent des avertissements. */
let queue: Promise<unknown> = Promise.resolve();
function apply(): Promise<string[]> {
  const job = queue.then(() => applyMail()).catch((e: Error) => [`Écriture des fichiers de configuration impossible : ${e.message}`]);
  queue = job;
  return job;
}

function loadDomain(req: FastifyRequest, reply: FastifyReply, id: number): MailDomain | undefined {
  const d = one<MailDomain>('SELECT * FROM mail_domains WHERE id = ?', id);
  if (!d || (req.user!.role !== 'admin' && d.owner_id !== req.user!.id)) {
    reply.code(404).send({ error: 'Domaine introuvable' });
    return undefined;
  }
  return d;
}
const info = (d: MailDomain): DomainInfo => ({ domain: d.domain, selector: d.dkim_selector, dkimPublic: d.dkim_public, verifyToken: d.verify_token, hostname: mailHostname() });
const domainView = (d: MailDomain & { owner?: string; mailboxes?: number; aliases?: number }) => ({
  id: d.id, domain: d.domain, enabled: !!d.enabled, verified: !!d.verified, selector: d.dkim_selector, owner: d.owner, mailboxes: d.mailboxes ?? 0, aliases: d.aliases ?? 0, created_at: d.created_at,
});
const idParam = (req: FastifyRequest) => Number((req.params as { id: string }).id);

export default async function mailRoutes(app: FastifyInstance) {
  // ---------- serveur ----------
  app.get('/mail/server', { preHandler: requireAdmin }, async () => {
    const status = await serverStatus();
    return { status, snippets: setupSnippets(status.dovecot) };
  });

  app.put('/mail/server', { preHandler: requireAdmin }, async (req, reply) => {
    const p = z.object({
      hostname: z.string().toLowerCase().regex(DOMAIN_RE, 'Nom d’hôte invalide (ex. mail.exemple.com)'),
      publicIp: z.string().regex(/^(\d{1,3}\.){3}\d{1,3}$/, 'Adresse IPv4 attendue').or(z.literal('')),
    }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: p.error.issues[0]?.message ?? 'Requête invalide' });
    saveMailSettings(p.data.hostname, p.data.publicIp);
    const warnings = await apply();
    const status = await serverStatus();
    return { status, snippets: setupSnippets(status.dovecot), warnings };
  });

  app.get('/mail/server/hostname-check', { preHandler: requireAdmin }, async () => checkHostname(mailHostname(), mailPublicIp()));

  // ---------- domaines ----------
  app.get('/mail/domains', { preHandler: requireAuth }, async (req) => {
    const u = req.user!;
    const sql = `SELECT d.*, u.username AS owner,
                   (SELECT COUNT(*) FROM mailboxes m WHERE m.domain_id = d.id) AS mailboxes,
                   (SELECT COUNT(*) FROM mail_aliases a WHERE a.domain_id = d.id) AS aliases
                 FROM mail_domains d JOIN users u ON u.id = d.owner_id`;
    const rows = u.role === 'admin' ? all<MailDomain & { owner: string }>(`${sql} ORDER BY d.id`) : all<MailDomain & { owner: string }>(`${sql} WHERE d.owner_id = ? ORDER BY d.id`, u.id);
    return rows.map(domainView);
  });

  app.post('/mail/domains', { preHandler: requireAuth }, async (req, reply) => {
    const p = z.object({ domain: z.string().trim().toLowerCase().regex(DOMAIN_RE, 'Nom de domaine invalide') }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: p.error.issues[0]?.message ?? 'Requête invalide' });
    const user = req.user!;
    if (one('SELECT 1 FROM mail_domains WHERE domain = ?', p.data.domain)) return reply.code(409).send({ error: 'Ce domaine est déjà configuré' });
    if (user.role !== 'admin' && one<{ c: number }>('SELECT COUNT(*) c FROM mail_domains WHERE owner_id = ?', user.id)!.c >= 20) {
      return reply.code(403).send({ error: 'Limite de 20 domaines mail atteinte' });
    }
    const key = generateDkim();
    const verified = user.role === 'admin' ? 1 : 0; // les autres comptes doivent prouver la propriété du domaine par DNS
    const r = run(
      'INSERT INTO mail_domains (owner_id, domain, verified, verify_token, dkim_selector, dkim_private_enc, dkim_public, created_at) VALUES (?,?,?,?,?,?,?,?)',
      user.id, p.data.domain, verified, crypto.randomBytes(16).toString('hex'), newSelector(), encrypt(key.privatePem), key.publicB64, Date.now(),
    );
    const d = one<MailDomain>('SELECT * FROM mail_domains WHERE id = ?', Number(r.lastInsertRowid))!;
    return { ...domainView(d), warnings: verified ? await apply() : [] };
  });

  app.get('/mail/domains/:id/dns', { preHandler: requireAuth }, async (req, reply) => {
    const d = loadDomain(req, reply, idParam(req));
    if (!d) return;
    const check = (req.query as { check?: string }).check === '1';
    return { domain: domainView(d), hostname: mailHostname(), records: check ? await checkRecords(info(d)) : expectedRecords(info(d)) };
  });

  app.post('/mail/domains/:id/verify', { preHandler: requireAuth }, async (req, reply) => {
    const d = loadDomain(req, reply, idParam(req));
    if (!d) return;
    if (d.verified) return { verified: true, warnings: [] };
    if (!(await checkVerification(info(d)))) {
      return reply.code(400).send({ error: `Enregistrement TXT introuvable : créez _farboundpanel.${d.domain} = farboundpanel-verify=${d.verify_token} (la propagation DNS peut prendre quelques minutes)` });
    }
    run('UPDATE mail_domains SET verified = 1 WHERE id = ?', d.id);
    return { verified: true, warnings: await apply() };
  });

  app.patch('/mail/domains/:id', { preHandler: requireAuth }, async (req, reply) => {
    const d = loadDomain(req, reply, idParam(req));
    if (!d) return;
    const p = z.object({ enabled: z.boolean() }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Requête invalide' });
    run('UPDATE mail_domains SET enabled = ? WHERE id = ?', p.data.enabled ? 1 : 0, d.id);
    return { ok: true, warnings: await apply() };
  });

  app.post('/mail/domains/:id/dkim/rotate', { preHandler: requireAuth }, async (req, reply) => {
    const d = loadDomain(req, reply, idParam(req));
    if (!d) return;
    const key = generateDkim();
    let selector = newSelector();
    if (selector === d.dkim_selector) selector += 'b'; // deuxième rotation dans le même mois
    run('UPDATE mail_domains SET dkim_selector = ?, dkim_private_enc = ?, dkim_public = ? WHERE id = ?', selector, encrypt(key.privatePem), key.publicB64, d.id);
    const fresh = one<MailDomain>('SELECT * FROM mail_domains WHERE id = ?', d.id)!;
    return { selector, records: expectedRecords(info(fresh)).filter((r) => r.key === 'dkim'), warnings: await apply() };
  });

  app.delete('/mail/domains/:id', { preHandler: requireAuth }, async (req, reply) => {
    const d = loadDomain(req, reply, idParam(req));
    if (!d) return;
    run('DELETE FROM mail_domains WHERE id = ?', d.id);
    return { ok: true, warnings: await apply() };
  });

  // ---------- boîtes ----------
  app.get('/mail/mailboxes', { preHandler: requireAuth }, async (req, reply) => {
    const q = z.object({ domain_id: z.coerce.number().int() }).safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: 'domain_id requis' });
    const d = loadDomain(req, reply, q.data.domain_id);
    if (!d) return;
    return all<Mailbox>('SELECT * FROM mailboxes WHERE domain_id = ? ORDER BY local_part', d.id).map((m) => ({
      id: m.id, address: `${m.local_part}@${d.domain}`, local_part: m.local_part, quota_mb: m.quota_mb, enabled: !!m.enabled, created_at: m.created_at,
    }));
  });

  app.post('/mail/mailboxes', { preHandler: requireAuth }, async (req, reply) => {
    const p = z.object({
      domain_id: z.number().int(),
      local: z.string().toLowerCase().regex(LOCAL_RE, 'Partie locale invalide (a-z 0-9 . _ + -)'),
      password: passwordSchema.optional(),
      quota_mb: z.number().int().min(10).max(51200).default(1024),
    }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: p.error.issues[0]?.message ?? 'Requête invalide' });
    const d = loadDomain(req, reply, p.data.domain_id);
    if (!d) return;
    const user = req.user!;
    if (user.role !== 'admin') {
      const plan = user.plan_id ? one<Plan>('SELECT * FROM plans WHERE id = ?', user.plan_id) : undefined;
      if (!plan) return reply.code(403).send({ error: 'Aucun plan attribué à votre compte' });
      const n = one<{ c: number }>('SELECT COUNT(*) c FROM mailboxes m JOIN mail_domains d ON d.id = m.domain_id WHERE d.owner_id = ?', user.id)!.c;
      if (n >= plan.max_mailboxes) return reply.code(403).send({ error: `Limite atteinte (${plan.max_mailboxes} boîtes mail)` });
    }
    if (one('SELECT 1 FROM mailboxes WHERE domain_id = ? AND local_part = ?', d.id, p.data.local)) return reply.code(409).send({ error: 'Cette boîte existe déjà' });
    if (one('SELECT 1 FROM mail_aliases WHERE domain_id = ? AND source_local = ?', d.id, p.data.local)) return reply.code(409).send({ error: 'Un alias porte déjà cette adresse' });
    const password = p.data.password ?? newPassword();
    const r = run('INSERT INTO mailboxes (domain_id, local_part, password_hash, quota_mb, created_at) VALUES (?,?,?,?,?)',
      d.id, p.data.local, hashMailPassword(password), p.data.quota_mb, Date.now());
    return { id: Number(r.lastInsertRowid), address: `${p.data.local}@${d.domain}`, password, warnings: await apply() };
  });

  const loadBox = (req: FastifyRequest, reply: FastifyReply) => {
    const m = one<Mailbox>('SELECT * FROM mailboxes WHERE id = ?', idParam(req));
    const d = m ? loadDomain(req, reply, m.domain_id) : (reply.code(404).send({ error: 'Boîte introuvable' }), undefined);
    return m && d ? { m, d } : undefined;
  };

  app.patch('/mail/mailboxes/:id', { preHandler: requireAuth }, async (req, reply) => {
    const ctx = loadBox(req, reply);
    if (!ctx) return;
    const p = z.object({
      password: passwordSchema.optional(), regenerate: z.boolean().optional(),
      quota_mb: z.number().int().min(10).max(51200).optional(), enabled: z.boolean().optional(),
    }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: p.error.issues[0]?.message ?? 'Requête invalide' });
    let password: string | undefined;
    if (p.data.password || p.data.regenerate) {
      password = p.data.password ?? newPassword();
      run('UPDATE mailboxes SET password_hash = ? WHERE id = ?', hashMailPassword(password), ctx.m.id);
    }
    if (p.data.quota_mb !== undefined) run('UPDATE mailboxes SET quota_mb = ? WHERE id = ?', p.data.quota_mb, ctx.m.id);
    if (p.data.enabled !== undefined) run('UPDATE mailboxes SET enabled = ? WHERE id = ?', p.data.enabled ? 1 : 0, ctx.m.id);
    return { ok: true, password, warnings: await apply() };
  });

  app.delete('/mail/mailboxes/:id', { preHandler: requireAuth }, async (req, reply) => {
    const ctx = loadBox(req, reply);
    if (!ctx) return;
    run('DELETE FROM mailboxes WHERE id = ?', ctx.m.id);
    // Les messages restent sur le disque (propriété de « vmail ») : à supprimer manuellement si besoin.
    return { ok: true, warnings: await apply() };
  });

  // ---------- alias ----------
  app.get('/mail/aliases', { preHandler: requireAuth }, async (req, reply) => {
    const q = z.object({ domain_id: z.coerce.number().int() }).safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: 'domain_id requis' });
    const d = loadDomain(req, reply, q.data.domain_id);
    if (!d) return;
    return all<MailAlias>('SELECT * FROM mail_aliases WHERE domain_id = ? ORDER BY id', d.id).map((a) => ({
      id: a.id, source: a.source_local === '*' ? `*@${d.domain}` : `${a.source_local}@${d.domain}`, catch_all: a.source_local === '*', destinations: a.destinations.split(','),
    }));
  });

  app.post('/mail/aliases', { preHandler: requireAuth }, async (req, reply) => {
    const p = z.object({
      domain_id: z.number().int(),
      source: z.string().toLowerCase().refine((s) => s === '*' || LOCAL_RE.test(s), 'Source invalide (« * » pour tout le domaine)'),
      destinations: z.array(z.string().trim().toLowerCase().regex(EMAIL_RE, 'Adresse de destination invalide')).min(1).max(10),
    }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: p.error.issues[0]?.message ?? 'Requête invalide' });
    const d = loadDomain(req, reply, p.data.domain_id);
    if (!d) return;
    const dests = [...new Set(p.data.destinations)];
    const src = p.data.source === '*' ? null : `${p.data.source}@${d.domain}`;
    if (src && dests.includes(src)) return reply.code(400).send({ error: 'Un alias ne peut pas pointer vers lui-même' });
    if (src && one('SELECT 1 FROM mailboxes WHERE domain_id = ? AND local_part = ?', d.id, p.data.source)) return reply.code(409).send({ error: 'Une boîte existe déjà à cette adresse' });
    if (one('SELECT 1 FROM mail_aliases WHERE domain_id = ? AND source_local = ?', d.id, p.data.source)) return reply.code(409).send({ error: 'Cet alias existe déjà' });
    const r = run('INSERT INTO mail_aliases (domain_id, source_local, destinations, created_at) VALUES (?,?,?,?)', d.id, p.data.source, dests.join(','), Date.now());
    return { id: Number(r.lastInsertRowid), warnings: await apply() };
  });

  app.delete('/mail/aliases/:id', { preHandler: requireAuth }, async (req, reply) => {
    const a = one<MailAlias>('SELECT * FROM mail_aliases WHERE id = ?', idParam(req));
    const d = a ? loadDomain(req, reply, a.domain_id) : (reply.code(404).send({ error: 'Alias introuvable' }), undefined);
    if (!a || !d) return;
    run('DELETE FROM mail_aliases WHERE id = ?', a.id);
    return { ok: true, warnings: await apply() };
  });
}
