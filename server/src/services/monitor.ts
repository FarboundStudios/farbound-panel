import { getBrand } from './brand.js';
import { spawn } from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import { all, db, getSetting, one, run, setSetting } from '../db.js';
import type { Site } from '../types.js';
import { getState as siteState } from './processManager.js';
import { systemInfo } from './system.js';
import { sampleExtra } from './monitorExtra.js';

/** Surveillance : métriques du serveur, disponibilité des sites, alertes (webhook Discord / Slack / JSON, e-mail). */
db.exec(`
CREATE TABLE IF NOT EXISTS metrics (ts INTEGER PRIMARY KEY, cpu REAL NOT NULL, mem REAL NOT NULL, disk REAL NOT NULL, load1 REAL NOT NULL);
CREATE TABLE IF NOT EXISTS monitor_sites (
  site_id INTEGER PRIMARY KEY REFERENCES sites(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 1, path TEXT NOT NULL DEFAULT '/', expect TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'unknown', since INTEGER, last_check INTEGER, latency INTEGER, status INTEGER, fails INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS monitor_events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, domain TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '');
`);

export interface AlertConfig {
  webhook: string; email: string;
  disk: number; mem: number; certDays: number;
  notify: { siteDown: boolean; resources: boolean; certs: boolean; backups: boolean };
}
export const DEFAULT_ALERTS: AlertConfig = { webhook: '', email: '', disk: 90, mem: 95, certDays: 14, notify: { siteDown: true, resources: true, certs: true, backups: true } };

export function readAlerts(): AlertConfig {
  try {
    const j = JSON.parse(getSetting('alerts.config', '{}')) as Partial<AlertConfig>;
    return { ...DEFAULT_ALERTS, ...j, notify: { ...DEFAULT_ALERTS.notify, ...(j.notify ?? {}) } };
  } catch { return { ...DEFAULT_ALERTS }; }
}
export const saveAlerts = (c: AlertConfig) => setSetting('alerts.config', JSON.stringify(c));

// ---------------------------------------------------------------------- notifications --

const hostname = os.hostname();

async function sendWebhook(url: string, title: string, message: string, level: 'error' | 'warn' | 'ok'): Promise<void> {
  const icon = level === 'error' ? '🔴' : level === 'warn' ? '🟠' : '🟢';
  let body: unknown;
  if (/discord(app)?\.com\/api\/webhooks\//.test(url)) body = { username: getBrand()?.name ?? 'Farbound Panel', content: `${icon} **${title}**\n${message}\n_${hostname}_` };
  else if (/hooks\.slack\.com\//.test(url)) body = { text: `${icon} *${title}*\n${message}\n_${hostname}_` };
  else body = { title, message, level, host: hostname, ts: new Date().toISOString() };
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`le webhook a répondu ${res.status}`);
}

function sendEmail(to: string, title: string, message: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const c = spawn('sendmail', ['-t', '-i'], { stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    c.stderr.on('data', (d: Buffer) => { err += d.toString(); });
    c.on('error', () => reject(new Error('sendmail introuvable : installez le serveur mail (Système → Serveurs) ou utilisez un webhook')));
    c.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`sendmail : ${err.trim().slice(0, 150) || `code ${code}`}`))));
    const safe = (s: string) => s.replace(/[\r\n]+/g, ' ');
    c.stdin.end(`To: ${safe(to)}\nFrom: ${(getBrand()?.name ?? 'Farbound Panel').replace(/[^\w .-]/g, '')} <farboundpanel@${hostname}>\nSubject: [${hostname}] ${safe(title)}\nContent-Type: text/plain; charset=utf-8\n\n${message}\n`);
  });
}

const cooldown = new Map<string, number>();
/** Envoie une alerte sur les canaux configurés. `key` + `cooldownMs` évitent de répéter la même alerte. */
export async function notify(title: string, message: string, level: 'error' | 'warn' | 'ok', opts: { key?: string; cooldownMs?: number; category?: keyof AlertConfig['notify'] } = {}): Promise<string[]> {
  const c = readAlerts();
  if (opts.category && !c.notify[opts.category]) return [];
  if (opts.key) {
    if ((cooldown.get(opts.key) ?? 0) > Date.now()) return [];
    cooldown.set(opts.key, Date.now() + (opts.cooldownMs ?? 3600_000));
  }
  const errors: string[] = [];
  if (c.webhook) await sendWebhook(c.webhook, title, message, level).catch((e: Error) => errors.push(`webhook : ${e.message}`));
  if (c.email) await sendEmail(c.email, title, message).catch((e: Error) => errors.push(`e-mail : ${e.message}`));
  return errors;
}

// -------------------------------------------------------------------------- métriques --

let memHigh = 0;
async function sample() {
  const s = await systemInfo();
  const mem = Math.round((1 - s.ram.free / s.ram.total) * 1000) / 10;
  const disk = Math.round((1 - s.disk.free / s.disk.total) * 1000) / 10;
  run('INSERT OR REPLACE INTO metrics (ts, cpu, mem, disk, load1) VALUES (?,?,?,?,?)', Math.floor(Date.now() / 60_000) * 60_000, s.cpuPercent, mem, disk, Math.round(s.load[0]! * 100) / 100);
  run('DELETE FROM metrics WHERE ts < ?', Date.now() - 7 * 86400_000);
  const c = readAlerts();
  if (disk >= c.disk) void notify('Disque presque plein', `Le disque est utilisé à ${disk} % (seuil ${c.disk} %). Libérez de l'espace ou supprimez d'anciennes sauvegardes.`, 'error', { key: 'disk', cooldownMs: 6 * 3600_000, category: 'resources' });
  memHigh = mem >= c.mem ? memHigh + 1 : 0;
  if (memHigh >= 5) void notify('Mémoire presque saturée', `La mémoire est utilisée à ${mem} % depuis plus de 5 minutes (seuil ${c.mem} %).`, 'warn', { key: 'mem', cooldownMs: 3600_000, category: 'resources' });
}

// ---------------------------------------------------------------- disponibilité des sites --

/** Requête locale : 127.0.0.1:80 avec l'en-tête Host du site — teste nginx + l'application, sans dépendre du DNS ni de Cloudflare. */
function probe(domain: string, pathName: string): Promise<{ status: number; ms: number } | { error: string }> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const req = http.request({ host: '127.0.0.1', port: 80, path: pathName, method: 'GET', headers: { Host: domain, 'User-Agent': 'FarboundPanel-Monitor/1' }, timeout: 10_000 }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode ?? 0, ms: Date.now() - t0 }));
    });
    req.on('timeout', () => { req.destroy(); resolve({ error: 'délai de 10 s dépassé' }); });
    req.on('error', (e) => resolve({ error: e.message }));
    req.end();
  });
}

const okStatus = (spec: string, s: number) => (spec ? spec.split(',').some((p) => { p = p.trim(); const r = /^(\d{3})-(\d{3})$/.exec(p); return /^\dxx$/i.test(p) ? Math.floor(s / 100) === Number(p[0]) : r ? s >= +r[1]! && s <= +r[2]! : +p === s; }) : s >= 200 && s < 400);

function event(domain: string, kind: string, detail: string) {
  run('INSERT INTO monitor_events (ts, domain, kind, detail) VALUES (?,?,?,?)', Date.now(), domain, kind, detail.slice(0, 300));
  run('DELETE FROM monitor_events WHERE id <= (SELECT MAX(id) FROM monitor_events) - 500');
}

async function checkSites() {
  const sites = all<Site>('SELECT * FROM sites');
  for (const s of sites) {
    run('INSERT OR IGNORE INTO monitor_sites (site_id) VALUES (?)', s.id);
    const m = one<{ enabled: number; path: string; expect: string; state: string; since: number | null; fails: number }>('SELECT * FROM monitor_sites WHERE site_id = ?', s.id)!;
    if (!m.enabled) continue;
    // Un site Node arrêté volontairement (pas de démarrage automatique) n'est pas une panne.
    if (s.type === 'node' && siteState(s.id).status !== 'running' && !s.autostart) {
      if (m.state !== 'stopped') run("UPDATE monitor_sites SET state='stopped', since=?, fails=0, last_check=? WHERE site_id=?", Date.now(), Date.now(), s.id);
      continue;
    }
    const r = await probe(s.domain, m.path);
    const up = 'status' in r && okStatus(m.expect, r.status);
    const detail = 'status' in r ? `HTTP ${r.status}` : r.error;
    if (up) {
      run("UPDATE monitor_sites SET state='up', fails=0, last_check=?, latency=?, status=?, since=CASE WHEN state='up' THEN since ELSE ? END WHERE site_id=?", Date.now(), (r as { ms: number }).ms, (r as { status: number }).status, Date.now(), s.id);
      if (m.state === 'down') {
        event(s.domain, 'up', `rétabli (${detail})`);
        void notify(`${s.domain} est de retour`, `Le site répond de nouveau (${detail}).`, 'ok', { category: 'siteDown' });
      }
    } else {
      const fails = m.fails + 1;
      run("UPDATE monitor_sites SET fails=?, last_check=?, latency=NULL, status=? WHERE site_id=?", fails, Date.now(), 'status' in r ? r.status : null, s.id);
      if (fails >= 2 && m.state !== 'down') {   // deux échecs consécutifs : évite les fausses alertes
        run("UPDATE monitor_sites SET state='down', since=? WHERE site_id=?", Date.now(), s.id);
        event(s.domain, 'down', detail);
        void notify(`${s.domain} ne répond plus`, `Le site est injoignable (${detail}). Vérifiez qu'il est démarré : onglet Console du site.`, 'error', { category: 'siteDown' });
      }
    }
    // Certificat qui approche de l'expiration (renouvellement automatique en échec ?)
    if (s.https && s.cert_expires) {
      const days = Math.floor((s.cert_expires - Date.now()) / 86400_000);
      if (days <= readAlerts().certDays) void notify(`Certificat de ${s.domain} : ${days < 0 ? 'expiré' : `expire dans ${days} j`}`, 'Le renouvellement automatique n\'a pas abouti. Vérifiez le jeton Cloudflare (Système → Cloudflare) ou relancez l\'émission.', days < 0 ? 'error' : 'warn', { key: `cert:${s.id}`, cooldownMs: 24 * 3600_000, category: 'certs' });
    }
  }
  run('DELETE FROM monitor_sites WHERE site_id NOT IN (SELECT id FROM sites)');
}

let started = false;
export function startMonitor() {
  if (started) return;
  started = true;
  const loop = async () => { try { await sample(); await checkSites(); await sampleExtra(notify); } catch { /* prochaine minute */ } };
  setTimeout(() => void loop(), 15_000).unref();
  setInterval(() => void loop(), 60_000).unref();
}

// ------------------------------------------------------------------------- lecture --

export function series(hours: number) {
  const since = Date.now() - hours * 3600_000;
  const rows = all<{ ts: number; cpu: number; mem: number; disk: number; load1: number }>('SELECT * FROM metrics WHERE ts >= ? ORDER BY ts', since);
  const step = Math.max(1, Math.ceil(rows.length / 240));   // au plus ~240 points par courbe
  return rows.filter((_, i) => i % step === 0);
}
export const monitorSites = () => all<{ site_id: number; domain: string; type: string; enabled: number; path: string; expect: string; state: string; since: number | null; last_check: number | null; latency: number | null; status: number | null }>(
  `SELECT m.site_id, s.domain, s.type, m.enabled, m.path, m.expect, m.state, m.since, m.last_check, m.latency, m.status FROM monitor_sites m JOIN sites s ON s.id = m.site_id ORDER BY s.domain`);
export const recentEvents = () => all<{ id: number; ts: number; domain: string; kind: string; detail: string }>('SELECT * FROM monitor_events ORDER BY id DESC LIMIT 50');
