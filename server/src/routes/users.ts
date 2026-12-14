import type { FastifyInstance } from 'fastify';
import fs from 'node:fs/promises';
import { z } from 'zod';
import { destroyUserSessions, hashPassword, requireAdmin, requireAuth } from '../auth.js';
import { all, one, run } from '../db.js';
import type { Plan, Site, User } from '../types.js';
import { removeSite as removeNginx } from '../services/nginx.js';
import { stopSite } from '../services/processManager.js';
import * as fpm from '../services/fpm.js';
import * as ftp from '../services/ftp.js';
import { applyMail } from '../services/mail.js';
import { destroyUserDatabase, type UserDb } from './databases.js';

const planSchema = z.object({
  name: z.string().trim().min(1).max(40),
  max_sites: z.number().int().min(0).max(1000),
  max_databases: z.number().int().min(0).max(1000),
  max_mailboxes: z.number().int().min(0).max(10000),
  max_ftp: z.number().int().min(0).max(1000),
  max_ram_mb: z.number().int().min(64).max(1_000_000),
  allowed_types: z.array(z.enum(['node', 'php', 'static'])).min(1),
});

const usernameSchema = z.string().min(3).max(32).regex(/^[a-z0-9_-]+$/, 'Nom : a-z, 0-9, _ et - uniquement');
const passwordSchema = z.string().min(10, 'Mot de passe : 10 caractères minimum').max(200);

const err = (e: z.ZodError) => ({ error: e.issues[0]?.message ?? 'Requête invalide' });

export default async function userRoutes(app: FastifyInstance) {
  // ---- Plans (services types) ----
  app.get('/plans', { preHandler: requireAuth }, async () => all<Plan>('SELECT * FROM plans ORDER BY id'));

  app.post('/plans', { preHandler: requireAdmin }, async (req, reply) => {
    const p = planSchema.safeParse(req.body);
    if (!p.success) return reply.code(400).send(err(p.error));
    const d = p.data;
    if (one('SELECT 1 FROM plans WHERE name = ?', d.name)) return reply.code(409).send({ error: 'Ce plan existe déjà' });
    const r = run(
      'INSERT INTO plans (name, max_sites, max_databases, max_mailboxes, max_ftp, max_ram_mb, allowed_types) VALUES (?,?,?,?,?,?,?)',
      d.name, d.max_sites, d.max_databases, d.max_mailboxes, d.max_ftp, d.max_ram_mb, d.allowed_types.join(','),
    );
    return one<Plan>('SELECT * FROM plans WHERE id = ?', Number(r.lastInsertRowid));
  });

  app.patch('/plans/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    if (!one('SELECT 1 FROM plans WHERE id = ?', id)) return reply.code(404).send({ error: 'Plan introuvable' });
    const p = planSchema.safeParse(req.body);
    if (!p.success) return reply.code(400).send(err(p.error));
    const d = p.data;
    const clash = one<{ id: number }>('SELECT id FROM plans WHERE name = ? AND id != ?', d.name, id);
    if (clash) return reply.code(409).send({ error: 'Ce nom est déjà utilisé' });
    run(
      'UPDATE plans SET name=?, max_sites=?, max_databases=?, max_mailboxes=?, max_ftp=?, max_ram_mb=?, allowed_types=? WHERE id=?',
      d.name, d.max_sites, d.max_databases, d.max_mailboxes, d.max_ftp, d.max_ram_mb, d.allowed_types.join(','), id,
    );
    return one<Plan>('SELECT * FROM plans WHERE id = ?', id);
  });

  app.delete('/plans/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const used = one<{ c: number }>('SELECT COUNT(*) c FROM users WHERE plan_id = ?', id)!.c;
    if (used > 0) return reply.code(409).send({ error: `Plan utilisé par ${used} compte(s)` });
    run('DELETE FROM plans WHERE id = ?', id);
    return { ok: true };
  });

  // ---- Comptes ----
  app.get('/users', { preHandler: requireAdmin }, async () =>
    all(`SELECT u.id, u.username, u.role, u.plan_id, u.enabled, u.created_at, u.totp_enabled AS totp, p.name AS plan_name,
                (SELECT COUNT(*) FROM sites s WHERE s.owner_id = u.id) AS sites
         FROM users u LEFT JOIN plans p ON p.id = u.plan_id ORDER BY u.id`),
  );

  app.post('/users', { preHandler: requireAdmin }, async (req, reply) => {
    const p = z
      .object({
        username: usernameSchema,
        password: passwordSchema,
        role: z.enum(['admin', 'user']).default('user'),
        plan_id: z.number().int().nullable().default(null),
      })
      .safeParse(req.body);
    if (!p.success) return reply.code(400).send(err(p.error));
    const d = p.data;
    if (one('SELECT 1 FROM users WHERE username = ?', d.username)) return reply.code(409).send({ error: 'Nom déjà pris' });
    if (d.plan_id && !one('SELECT 1 FROM plans WHERE id = ?', d.plan_id)) return reply.code(400).send({ error: 'Plan inconnu' });
    const r = run(
      'INSERT INTO users (username, password_hash, role, plan_id, created_at) VALUES (?,?,?,?,?)',
      d.username, hashPassword(d.password), d.role, d.plan_id, Date.now(),
    );
    return { id: Number(r.lastInsertRowid) };
  });

  app.patch('/users/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const target = one<User>('SELECT * FROM users WHERE id = ?', id);
    if (!target) return reply.code(404).send({ error: 'Compte introuvable' });
    const p = z
      .object({
        password: passwordSchema.optional(),
        role: z.enum(['admin', 'user']).optional(),
        plan_id: z.number().int().nullable().optional(),
        enabled: z.boolean().optional(),
      })
      .safeParse(req.body);
    if (!p.success) return reply.code(400).send(err(p.error));
    const d = p.data;
    if (id === req.user!.id && (d.role === 'user' || d.enabled === false)) {
      return reply.code(400).send({ error: 'Vous ne pouvez pas vous rétrograder ou vous désactiver' });
    }
    if (d.plan_id && !one('SELECT 1 FROM plans WHERE id = ?', d.plan_id)) return reply.code(400).send({ error: 'Plan inconnu' });
    if (d.password) {
      run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(d.password), id);
      destroyUserSessions(id);
    }
    if (d.role) run('UPDATE users SET role = ? WHERE id = ?', d.role, id);
    if (d.plan_id !== undefined) run('UPDATE users SET plan_id = ? WHERE id = ?', d.plan_id, id);
    if (d.enabled !== undefined) {
      run('UPDATE users SET enabled = ? WHERE id = ?', d.enabled ? 1 : 0, id);
      if (!d.enabled) destroyUserSessions(id);
    }
    return { ok: true };
  });

  app.post('/users/:id/2fa-reset', { preHandler: requireAdmin }, async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    if (!one('SELECT 1 FROM users WHERE id = ?', id)) return reply.code(404).send({ error: 'Compte introuvable' });
    run("UPDATE users SET totp_secret_enc = NULL, totp_enabled = 0, totp_recovery = '[]' WHERE id = ?", id);
    destroyUserSessions(id);
    return { ok: true };
  });

  app.delete('/users/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    if (id === req.user!.id) return reply.code(400).send({ error: 'Impossible de supprimer votre propre compte' });
    if (!one('SELECT 1 FROM users WHERE id = ?', id)) return reply.code(404).send({ error: 'Compte introuvable' });
    for (const s of all<Site>('SELECT * FROM sites WHERE owner_id = ?', id)) {
      ftp.closeSite(s.id);
      await stopSite(s.id);
      await removeNginx(s.domain);
      await fs.rm(s.root_dir, { recursive: true, force: true }).catch(() => {});
    }
    for (const d of all<UserDb>('SELECT * FROM user_databases WHERE owner_id = ?', id)) {
      await destroyUserDatabase(d).catch(() => {});
    }
    run('DELETE FROM users WHERE id = ?', id);
    void fpm.reconcile();
    await applyMail().catch(() => {}); // les domaines mail du compte disparaissent en cascade
    return { ok: true };
  });
}
