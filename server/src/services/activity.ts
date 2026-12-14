import type { FastifyInstance, FastifyRequest } from 'fastify';
import { all, db, one, run } from '../db.js';

/** Journal d'activité : qui a fait quoi, quand, depuis quelle adresse. Aucun corps de requête n'est enregistré (pas de mot de passe ni de jeton). */
db.exec(`
CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  user_id INTEGER,
  username TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_activity_ts ON activity(id DESC);
CREATE INDEX IF NOT EXISTS idx_activity_user ON activity(user_id, id DESC);
`);

export interface ActivityRow { id: number; ts: number; user_id: number | null; username: string; action: string; target: string; detail: string; ip: string }

export function logActivity(e: { userId?: number | null; username: string; action: string; target?: string; detail?: string; ip?: string }): void {
  try {
    run('INSERT INTO activity (ts, user_id, username, action, target, detail, ip) VALUES (?,?,?,?,?,?,?)',
      Date.now(), e.userId ?? null, e.username.slice(0, 64), e.action.slice(0, 120), (e.target ?? '').slice(0, 200), (e.detail ?? '').slice(0, 500), (e.ip ?? '').slice(0, 64));
  } catch { /* le journal ne doit jamais faire échouer une action */ }
}

export function purgeActivity(days = 90, maxRows = 50_000): void {
  run('DELETE FROM activity WHERE ts < ?', Date.now() - days * 86400_000);
  run('DELETE FROM activity WHERE id <= (SELECT MAX(id) FROM activity) - ?', maxRows);
}

/** [méthode, route (forme Fastify), libellé]. Les routes absentes sont journalisées sous leur forme brute. */
const LABELS: [string, RegExp, string][] = [
  ['POST', /^\/auth\/password$/, 'Changement de mot de passe'],
  ['POST', /^\/auth\/2fa\/enable$/, 'Double authentification activée'],
  ['POST', /^\/auth\/2fa\/disable$/, 'Double authentification désactivée'],
  ['POST', /^\/sites$/, 'Création de site'], ['PATCH', /^\/sites\/:id$/, 'Modification de site'], ['DELETE', /^\/sites\/:id$/, 'Suppression de site'],
  ['POST', /^\/sites\/:id\/(start|stop|restart)$/, 'Site : démarrer / arrêter / redémarrer'],
  ['PUT', /^\/sites\/:id\/https$/, 'HTTPS du site'], ['POST', /^\/sites\/:id\/dns$/, 'DNS Cloudflare du site'], ['POST', /^\/sites\/:id\/deps$/, 'Installation des dépendances'],
  ['PUT', /^\/sites\/:id\/files\/content$/, 'Fichier modifié'], ['POST', /^\/sites\/:id\/files\/(mkdir|rename|extract|upload)$/, 'Fichiers : création / déplacement / envoi'], ['DELETE', /^\/sites\/:id\/files$/, 'Fichier supprimé'],
  ['PUT', /^\/sites\/:id\/git$/, 'Déploiement Git configuré'], ['POST', /^\/sites\/:id\/git\/deploy$/, 'Déploiement Git lancé'],
  ['POST', /^\/databases$/, 'Création de base'], ['DELETE', /^\/databases\/:id$/, 'Suppression de base'], ['POST', /^\/databases\/:id\/import$/, 'Import SQL'],
  ['PATCH', /^\/databases\/:id\/row$/, 'Base : ligne modifiée'], ['POST', /^\/databases\/:id\/row$/, 'Base : ligne ajoutée'], ['DELETE', /^\/databases\/:id\/row$/, 'Base : ligne supprimée'],
  ['POST', /^\/databases\/:id\/reset-password$/, 'Mot de passe de base régénéré'],
  ['POST', /^\/users$/, 'Création de compte'], ['PATCH', /^\/users\/:id$/, 'Modification de compte'], ['DELETE', /^\/users\/:id$/, 'Suppression de compte'], ['POST', /^\/users\/:id\/2fa-reset$/, '2FA d\'un compte réinitialisée'],
  ['POST', /^\/ftp\/accounts$/, 'Compte FTP créé'], ['DELETE', /^\/ftp\/accounts\/:id$/, 'Compte FTP supprimé'], ['PUT', /^\/ftp\/server$/, 'Réglages FTP'],
  ['POST', /^\/mail\/(domains|mailboxes|aliases)$/, 'Mail : création'], ['DELETE', /^\/mail\/(domains|mailboxes|aliases)\/:id$/, 'Mail : suppression'],
  ['POST', /^\/sys\/install$/, 'Système : installation'], ['POST', /^\/sys\/firewall\/(enable|disable|confirm)$/, 'Pare-feu'], ['POST', /^\/sys\/firewall\/rules$/, 'Pare-feu : règle ajoutée'], ['DELETE', /^\/sys\/firewall\/rules$/, 'Pare-feu : règle supprimée'],
  ['POST', /^\/sys\/ssh\/(port|confirm|revert)$/, 'Port SSH'], ['PUT', /^\/sys\/cloudflare$/, 'Jeton Cloudflare enregistré'], ['DELETE', /^\/sys\/cloudflare$/, 'Jeton Cloudflare supprimé'],
  ['POST', /^\/sys\/php\/.+$/, 'PHP (apt)'], ['POST', /^\/runtimes\/:kind\/(install|upgrade)$/, 'Runtime installé / mis à jour'], ['DELETE', /^\/runtimes\/:kind\/:version$/, 'Runtime supprimé'],
  ['PUT', /^\/runtimes\/php\/:minor\/config$/, 'Configuration PHP'], ['POST', /^\/runtimes\/php\/:version\/flavor$/, 'Paquet PHP changé'],
  ['POST', /^\/cron\/tasks$/, 'Tâche planifiée créée'], ['PUT', /^\/cron\/tasks\/:id$/, 'Tâche planifiée modifiée'], ['DELETE', /^\/cron\/tasks\/:id$/, 'Tâche planifiée supprimée'], ['POST', /^\/cron\/tasks\/:id\/run$/, 'Tâche planifiée lancée'],
  ['POST', /^\/backups$/, 'Sauvegarde lancée'], ['DELETE', /^\/backups\/:name$/, 'Sauvegarde supprimée'], ['POST', /^\/backups\/:name\/restore$/, 'Restauration lancée'], ['PUT', /^\/backups\/settings$/, 'Réglages des sauvegardes'],
  ['PUT', /^\/monitor\/config$/, 'Réglages de surveillance'], ['PUT', /^\/monitor\/sites\/:id$/, 'Surveillance d\'un site'],
  ['POST', /^\/security\/ip-rules$/, 'Règle IP ajoutée'], ['DELETE', /^\/security\/ip-rules\/:id$/, 'Règle IP supprimée'], ['PUT', /^\/security\/waf$/, 'Réglages WAF'], ['DELETE', /^\/security\/bans\/:ip$/, 'IP débannie'],
  ['POST', /^\/plans$/, 'Plan créé'], ['PATCH', /^\/plans\/:id$/, 'Plan modifié'], ['DELETE', /^\/plans\/:id$/, 'Plan supprimé'],
];
const SKIP = [/^\/cron\/preview$/, /^\/auth\/logout$/, /^\/sites\/:id\/files\/content$/ /* gardé via PUT ci-dessus */];

type Ctx = { target: string };
const ctxOf = new WeakMap<FastifyRequest, Ctx>();

/** Nom lisible de la cible, relevé AVANT l'exécution (après une suppression, la ligne n'existe plus). */
function targetOf(url: string, params: Record<string, string>): string {
  const id = Number(params.id);
  if (!Number.isInteger(id)) return Object.values(params).join(' ');
  if (url.startsWith('/sites/')) return one<{ domain: string }>('SELECT domain FROM sites WHERE id = ?', id)?.domain ?? `site #${id}`;
  if (url.startsWith('/databases/')) return one<{ name: string }>('SELECT name FROM user_databases WHERE id = ?', id)?.name ?? `base #${id}`;
  if (url.startsWith('/users/')) return one<{ username: string }>('SELECT username FROM users WHERE id = ?', id)?.username ?? `compte #${id}`;
  if (url.startsWith('/cron/tasks/')) return one<{ name: string }>('SELECT name FROM cron_tasks WHERE id = ?', id)?.name ?? `tâche #${id}`;
  if (url.startsWith('/ftp/accounts/')) return one<{ username: string }>('SELECT username FROM ftp_accounts WHERE id = ?', id)?.username ?? `FTP #${id}`;
  return `#${id}`;
}

export function registerActivityHooks(api: FastifyInstance): void {
  api.addHook('onRequest', async (req) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
    const url = (req.routeOptions?.url ?? '').replace(/^\/api/, '');
    try { ctxOf.set(req, { target: targetOf(url, (req.params ?? {}) as Record<string, string>) }); } catch { /* cible inconnue */ }
  });
  api.addHook('onResponse', async (req, reply) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || reply.statusCode >= 400 || !req.user) return;
    const url = (req.routeOptions?.url ?? '').replace(/^\/api/, '');
    if (SKIP.some((r) => r.test(url) && req.method === 'POST')) return;
    const label = LABELS.find(([m, re]) => m === req.method && re.test(url))?.[2];
    if (!label && url.startsWith('/auth/')) return;
    const q = Object.keys((req.query ?? {}) as object).filter((k) => k !== 'force');
    logActivity({ userId: req.user.id, username: req.user.username, action: label ?? `${req.method} ${url}`, target: ctxOf.get(req)?.target ?? '', detail: q.length ? `?${q.join('&')}` : '', ip: req.ip });
  });
}

export function listActivity(opts: { userId?: number; q?: string; before?: number; limit: number }): ActivityRow[] {
  const where: string[] = [], p: (string | number)[] = [];
  if (opts.userId !== undefined) { where.push('user_id = ?'); p.push(opts.userId); }
  if (opts.before) { where.push('id < ?'); p.push(opts.before); }
  if (opts.q) { where.push('(action LIKE ? OR target LIKE ? OR username LIKE ? OR ip LIKE ?)'); const l = `%${opts.q.replace(/[%_]/g, '')}%`; p.push(l, l, l, l); }
  return all<ActivityRow>(`SELECT * FROM activity ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`, ...p, opts.limit);
}
