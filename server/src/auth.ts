import crypto from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { one, run } from './db.js';
import type { User } from './types.js';

export const SESSION_COOKIE = 'hp_session';
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [scheme, salt, hash] = stored.split('$');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const actual = crypto.scryptSync(password, Buffer.from(salt, 'base64'), expected.length);
  return crypto.timingSafeEqual(expected, actual);
}

/** Hash factice pour égaliser le temps de réponse quand l'utilisateur n'existe pas. */
export const DUMMY_HASH = 'scrypt$AAAAAAAAAAAAAAAAAAAAAA==$' + 'A'.repeat(86) + '==';

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

export function createSession(userId: number): { token: string; expires: Date } {
  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = Date.now() + SESSION_TTL_MS;
  run('DELETE FROM sessions WHERE expires_at < ?', Date.now());
  run('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)', sha(token), userId, expiresAt);
  return { token, expires: new Date(expiresAt) };
}

export function destroySession(token: string) {
  run('DELETE FROM sessions WHERE token_hash = ?', sha(token));
}

export function destroyUserSessions(userId: number) {
  run('DELETE FROM sessions WHERE user_id = ?', userId);
}

function userFromToken(token: string | undefined): User | undefined {
  if (!token) return undefined;
  return one<User>(
    `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ? AND u.enabled = 1`,
    sha(token),
    Date.now(),
  );
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: User;
  }
}

export async function requireAuth(req: FastifyRequest, reply: FastifyReply) {
  const user = userFromToken(req.cookies[SESSION_COOKIE]);
  if (!user) return reply.code(401).send({ error: 'Non authentifié' });
  req.user = user;
}

export async function requireAdmin(req: FastifyRequest, reply: FastifyReply) {
  await requireAuth(req, reply);
  if (reply.sent) return;
  if (req.user!.role !== 'admin') return reply.code(403).send({ error: 'Réservé aux administrateurs' });
}

/** Limite de tentatives de connexion (en mémoire) : 5 échecs / 15 min par IP+utilisateur. */
const attempts = new Map<string, { count: number; resetAt: number }>();
export function loginBlocked(key: string): boolean {
  const a = attempts.get(key);
  return !!a && a.resetAt > Date.now() && a.count >= 5;
}
export function loginFailed(key: string) {
  const a = attempts.get(key);
  if (!a || a.resetAt <= Date.now()) attempts.set(key, { count: 1, resetAt: Date.now() + 15 * 60_000 });
  else a.count++;
}
export function loginSucceeded(key: string) {
  attempts.delete(key);
}

/**
 * Bannissement automatique (en mémoire) : 20 échecs de connexion en 15 min depuis une même IP
 * (panel ou FTP, tous identifiants confondus) = 1 h de blocage. Réinitialisé au redémarrage du panel.
 */
const ipFailures = new Map<string, { count: number; resetAt: number }>();
const bans = new Map<string, { until: number; reason: string }>();
const BAN_THRESHOLD = 20;
const BAN_MS = 3600_000;

export function noteIpFailure(ip: string, source: 'panel' | 'ftp') {
  // Derrière un proxy sans TRUST_PROXY, tous les visiteurs apparaissent en 127.0.0.1 : on ne bannit jamais le local.
  if (ip === '::1' || ip.startsWith('127.') || ip.startsWith('::ffff:127.')) return;
  const now = Date.now();
  const f = ipFailures.get(ip);
  if (!f || f.resetAt <= now) ipFailures.set(ip, { count: 1, resetAt: now + 15 * 60_000 });
  else if (++f.count >= BAN_THRESHOLD) {
    bans.set(ip, { until: now + BAN_MS, reason: `${f.count} échecs de connexion (${source})` });
    ipFailures.delete(ip);
  }
}
export function isIpBanned(ip: string): boolean {
  const b = bans.get(ip);
  if (!b) return false;
  if (b.until <= Date.now()) { bans.delete(ip); return false; }
  return true;
}
export function listBans() {
  const now = Date.now();
  return [...bans.entries()].filter(([, b]) => b.until > now).map(([ip, b]) => ({ ip, until: b.until, reason: b.reason }));
}
export const unban = (ip: string) => bans.delete(ip);
