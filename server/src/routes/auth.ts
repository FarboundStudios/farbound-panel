import type { FastifyInstance } from 'fastify';
import crypto from 'node:crypto';
import { z } from 'zod';
import {
  DUMMY_HASH, SESSION_COOKIE, isIpBanned, noteIpFailure, createSession, destroySession, destroyUserSessions, hashPassword, loginBlocked, loginFailed,
  loginSucceeded, requireAuth, verifyPassword,
} from '../auth.js';
import { one, run } from '../db.js';
import type { Plan, User } from '../types.js';
import { decrypt, encrypt } from '../secrets.js';
import { logActivity } from '../services/activity.js';
import { consumeRecovery, newRecoveryCodes, newSecret, otpauthUri, verifyTotp } from '../services/totp.js';

export function publicUser(u: User) {
  const plan = u.plan_id ? one<Plan>('SELECT * FROM plans WHERE id = ?', u.plan_id) : undefined;
  const usage = { sites: one<{ c: number }>('SELECT COUNT(*) c FROM sites WHERE owner_id = ?', u.id)!.c };
  return { id: u.id, username: u.username, role: u.role, plan: plan ?? null, usage, totp: !!u.totp_enabled };
}

/** Étape intermédiaire de la connexion avec 2FA : mot de passe validé, code en attente (5 minutes, 5 essais). */
const tickets = new Map<string, { userId: number; exp: number; tries: number }>();
const pending2fa = new Map<number, { secret: string; exp: number }>();

/** Vérifie un code TOTP ou un code de secours (consommé). Retourne true si valide. */
function checkSecondFactor(user: User, code: string): boolean {
  if (!user.totp_secret_enc) return false;
  const c = code.trim().replace(/\s+/g, '');
  if (/^\d{6}$/.test(c)) return verifyTotp(user.id, decrypt(user.totp_secret_enc), c);
  const left = consumeRecovery(JSON.parse(user.totp_recovery) as string[], c);
  if (!left) return false;
  run('UPDATE users SET totp_recovery = ? WHERE id = ?', JSON.stringify(left), user.id);
  return true;
}

const passwordSchema = z.string().min(10, 'Mot de passe : 10 caractères minimum').max(200);

export default async function authRoutes(app: FastifyInstance) {
  app.post('/auth/login', async (req, reply) => {
    const body = z.object({ username: z.string().max(64), password: z.string().max(200) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'Requête invalide' });
    const { username, password } = body.data;
    const key = `${req.ip}|${username.toLowerCase()}`;
    if (isIpBanned(req.ip)) return reply.code(429).send({ error: 'Adresse IP temporairement bannie' });
    if (loginBlocked(key)) return reply.code(429).send({ error: 'Trop de tentatives, réessayez dans 15 minutes' });

    const user = one<User>('SELECT * FROM users WHERE username = ? AND enabled = 1', username.toLowerCase());
    // verifyPassword est exécuté même si l'utilisateur n'existe pas pour limiter les fuites par timing.
    const ok = verifyPassword(password, user?.password_hash ?? DUMMY_HASH);
    if (!user || !ok) {
      loginFailed(key);
      noteIpFailure(req.ip, 'panel');
      logActivity({ username, action: 'Connexion refusée', ip: req.ip });
      return reply.code(401).send({ error: 'Identifiants incorrects' });
    }
    if (user.totp_enabled) {
      for (const [t, v] of tickets) if (v.exp < Date.now()) tickets.delete(t);
      const ticket = crypto.randomBytes(24).toString('hex');
      tickets.set(ticket, { userId: user.id, exp: Date.now() + 5 * 60_000, tries: 0 });
      return { needs_2fa: true, ticket };
    }
    loginSucceeded(key);
    logActivity({ userId: user.id, username: user.username, action: 'Connexion', ip: req.ip });
    const { token, expires } = createSession(user.id);
    reply.setCookie(SESSION_COOKIE, token, {
      httpOnly: true, sameSite: 'strict', secure: 'auto', path: '/', expires,
    });
    return publicUser(user);
  });

  // Deuxième étape : code de l'application d'authentification, ou code de secours.
  app.post('/auth/login/2fa', async (req, reply) => {
    const body = z.object({ ticket: z.string().max(100), code: z.string().max(40) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'Requête invalide' });
    const t = tickets.get(body.data.ticket);
    if (!t || t.exp < Date.now()) { tickets.delete(body.data.ticket); return reply.code(401).send({ error: 'Session de connexion expirée : recommencez' }); }
    const user = one<User>('SELECT * FROM users WHERE id = ? AND enabled = 1', t.userId);
    const key = `${req.ip}|2fa|${t.userId}`;
    if (!user || isIpBanned(req.ip) || loginBlocked(key)) return reply.code(429).send({ error: 'Trop de tentatives, réessayez dans 15 minutes' });
    if (!checkSecondFactor(user, body.data.code)) {
      loginFailed(key); noteIpFailure(req.ip, 'panel');
      logActivity({ userId: user.id, username: user.username, action: 'Code 2FA refusé', ip: req.ip });
      if (++t.tries >= 5) tickets.delete(body.data.ticket);
      return reply.code(401).send({ error: 'Code incorrect' });
    }
    tickets.delete(body.data.ticket);
    loginSucceeded(key); loginSucceeded(`${req.ip}|${user.username.toLowerCase()}`);
    logActivity({ userId: user.id, username: user.username, action: 'Connexion (2FA)', ip: req.ip });
    const { token, expires } = createSession(user.id);
    reply.setCookie(SESSION_COOKIE, token, { httpOnly: true, sameSite: 'strict', secure: 'auto', path: '/', expires });
    return publicUser(user);
  });

  // ---- Gestion de la double authentification (compte connecté) ----
  app.get('/auth/2fa', { preHandler: requireAuth }, async (req) => {
    const u = req.user!;
    return { enabled: !!u.totp_enabled, recoveryLeft: u.totp_enabled ? (JSON.parse(u.totp_recovery) as string[]).length : 0 };
  });
  app.post('/auth/2fa/setup', { preHandler: requireAuth }, async (req, reply) => {
    const u = req.user!;
    if (u.totp_enabled) return reply.code(409).send({ error: 'La double authentification est déjà active' });
    const secret = newSecret();
    pending2fa.set(u.id, { secret, exp: Date.now() + 10 * 60_000 });
    const uri = otpauthUri(secret, u.username);
    const QRCode = (await import('qrcode')).default;   // chargé seulement quand on active la 2FA
    return { secret, uri, qr: await QRCode.toString(uri, { type: 'svg', margin: 1, width: 200 }) };
  });
  app.post('/auth/2fa/enable', { preHandler: requireAuth }, async (req, reply) => {
    const body = z.object({ code: z.string().regex(/^\d{6}$/, 'Code à 6 chiffres') }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? 'Requête invalide' });
    const u = req.user!, p = pending2fa.get(u.id);
    if (!p || p.exp < Date.now()) return reply.code(400).send({ error: 'Configuration expirée : recommencez' });
    if (!verifyTotp(u.id, p.secret, body.data.code)) return reply.code(400).send({ error: 'Code incorrect (vérifiez l’heure de votre téléphone)' });
    const codes = newRecoveryCodes();
    run('UPDATE users SET totp_secret_enc = ?, totp_enabled = 1, totp_recovery = ? WHERE id = ?', encrypt(p.secret), JSON.stringify(codes.hashed), u.id);
    pending2fa.delete(u.id);
    return { recoveryCodes: codes.plain };   // affichés une seule fois
  });
  app.post('/auth/2fa/disable', { preHandler: requireAuth }, async (req, reply) => {
    const body = z.object({ password: z.string().max(200), code: z.string().max(40) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'Requête invalide' });
    const u = req.user!;
    if (!u.totp_enabled) return reply.code(409).send({ error: 'La double authentification n’est pas active' });
    if (!verifyPassword(body.data.password, u.password_hash)) return reply.code(403).send({ error: 'Mot de passe incorrect' });
    if (!checkSecondFactor(u, body.data.code)) return reply.code(403).send({ error: 'Code incorrect' });
    run("UPDATE users SET totp_secret_enc = NULL, totp_enabled = 0, totp_recovery = '[]' WHERE id = ?", u.id);
    return { ok: true };
  });

  app.post('/auth/logout', { preHandler: requireAuth }, async (req, reply) => {
    destroySession(req.cookies[SESSION_COOKIE]!);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  app.get('/auth/me', { preHandler: requireAuth }, async (req) => publicUser(req.user!));

  app.post('/auth/password', { preHandler: requireAuth }, async (req, reply) => {
    const body = z.object({ current: z.string(), next: passwordSchema }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? 'Requête invalide' });
    const user = req.user!;
    if (!verifyPassword(body.data.current, user.password_hash)) {
      return reply.code(403).send({ error: 'Mot de passe actuel incorrect' });
    }
    run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(body.data.next), user.id);
    destroyUserSessions(user.id);
    const { token, expires } = createSession(user.id);
    reply.setCookie(SESSION_COOKIE, token, { httpOnly: true, sameSite: 'strict', secure: 'auto', path: '/', expires });
    return { ok: true };
  });
}
