import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { all, db, run } from '../db.js';
import { SYSTEM_AVAILABLE } from '../config.js';
import type { Site } from '../types.js';
import { getUsage } from './processManager.js';
import { helper } from './systemOps.js';

/**
 * Surveillance complète — compléments de monitor.ts :
 *   serveur  : swap, débit réseau, nombre de processus, charge 5/15 min, services système, processus les plus gourmands
 *   panel    : mémoire, retard de la boucle d'événements, processeur du processus
 *   projets  : processeur + mémoire de chaque site Node, requêtes / erreurs 4xx / 5xx / octets servis (journaux nginx)
 */
db.exec(`
CREATE TABLE IF NOT EXISTS host_metrics (ts INTEGER PRIMARY KEY, swap REAL NOT NULL, net_rx REAL NOT NULL, net_tx REAL NOT NULL, procs INTEGER NOT NULL, load5 REAL NOT NULL, load15 REAL NOT NULL);
CREATE TABLE IF NOT EXISTS panel_metrics (ts INTEGER PRIMARY KEY, rss INTEGER NOT NULL, heap INTEGER NOT NULL, lag REAL NOT NULL, cpu REAL NOT NULL);
CREATE TABLE IF NOT EXISTS site_metrics (ts INTEGER NOT NULL, site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE, cpu REAL, mem INTEGER, req INTEGER, e4 INTEGER, e5 INTEGER, bytes INTEGER, PRIMARY KEY (ts, site_id));
`);

type Notify = (title: string, message: string, level: 'error' | 'warn' | 'ok', opts?: { key?: string; cooldownMs?: number; category?: 'siteDown' | 'resources' | 'certs' | 'backups' }) => Promise<string[]>;

const lag = monitorEventLoopDelay({ resolution: 20 });
lag.enable();
let prevCpu = process.cpuUsage(), prevCpuAt = Date.now();
let prevNet: { at: number; rx: number; tx: number } | null = null;

const readFile = (f: string) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
const sh = (cmd: string, args: string[]) => new Promise<string>((resolve) => {
  execFile(cmd, args, { timeout: 8000, maxBuffer: 1 << 20, windowsHide: true }, (_e, out) => resolve(String(out ?? '')));
});

function hostSample() {
  const mi = readFile('/proc/meminfo');
  const g = (k: string) => Number(new RegExp(`^${k}:\\s+(\\d+)`, 'm').exec(mi)?.[1] ?? 0);
  const swapTotal = g('SwapTotal');
  const swap = swapTotal > 0 ? Math.round((1 - g('SwapFree') / swapTotal) * 1000) / 10 : 0;
  let rx = 0, tx = 0;
  for (const l of readFile('/proc/net/dev').split('\n').slice(2)) {
    const m = /^\s*([^:\s]+):\s*(\d+)(?:\s+\d+){7}\s+(\d+)/.exec(l);
    if (m && m[1] !== 'lo' && !/^(docker|veth|br-)/.test(m[1]!)) { rx += Number(m[2]); tx += Number(m[3]); }
  }
  const now = Date.now();
  let rate = { rx: 0, tx: 0 };
  if (prevNet && now > prevNet.at && rx >= prevNet.rx && tx >= prevNet.tx) {
    const dt = (now - prevNet.at) / 1000;
    rate = { rx: Math.round((rx - prevNet.rx) / dt), tx: Math.round((tx - prevNet.tx) / dt) };
  }
  prevNet = { at: now, rx, tx };
  const la = readFile('/proc/loadavg').split(' ');
  const procs = Number(la[3]?.split('/')[1] ?? 0);
  run('INSERT OR REPLACE INTO host_metrics (ts, swap, net_rx, net_tx, procs, load5, load15) VALUES (?,?,?,?,?,?,?)',
    Math.floor(now / 60_000) * 60_000, swap, rate.rx, rate.tx, procs, Number(la[1] ?? 0), Number(la[2] ?? 0));
  run('DELETE FROM host_metrics WHERE ts < ?', now - 7 * 86400_000);
}

function panelSample() {
  const now = Date.now();
  const cu = process.cpuUsage(prevCpu);
  const cpu = Math.round(((cu.user + cu.system) / 1000 / Math.max(1, now - prevCpuAt)) * 1000) / 10;   // % d'un cœur
  prevCpu = process.cpuUsage(); prevCpuAt = now;
  const m = process.memoryUsage();
  run('INSERT OR REPLACE INTO panel_metrics (ts, rss, heap, lag, cpu) VALUES (?,?,?,?,?)', Math.floor(now / 60_000) * 60_000, m.rss, m.heapUsed, Math.round((lag.mean / 1e6) * 10) / 10, cpu);
  lag.reset();
  run('DELETE FROM panel_metrics WHERE ts < ?', now - 7 * 86400_000);
}

// ---------------------------------------------------------------------------- services --
const UNITS = ['nginx', 'mariadb', 'postgresql', 'postfix', 'dovecot', 'opendkim', 'ssh', 'cron', 'ufw', 'fail2ban', 'certbot.timer', 'farboundpanel', 'farboundpanel-autoupdate.timer'];
export interface ServiceState { unit: string; state: string; sub: string }
let svcCache: { at: number; list: ServiceState[] } = { at: 0, list: [] };
const wasActive = new Map<string, boolean>();

export async function services(notify?: Notify): Promise<ServiceState[]> {
  if (Date.now() - svcCache.at < 30_000 && !notify) return svcCache.list;
  const out = await sh('systemctl', ['show', ...UNITS.map((u) => (u.includes('.') ? u : `${u}.service`)), '-p', 'Id', '-p', 'LoadState', '-p', 'ActiveState', '-p', 'SubState']);
  const list: ServiceState[] = [];
  for (const block of out.split(/\n\s*\n/)) {
    const kv = Object.fromEntries(block.split('\n').map((l) => l.split(/=(.*)/s).slice(0, 2)).filter((p) => p.length === 2)) as Record<string, string>;
    if (!kv.Id || kv.LoadState !== 'loaded') continue;          // paquet non installé : on n'en parle pas
    const unit = kv.Id.replace(/\.service$/, '');
    list.push({ unit, state: kv.ActiveState ?? '?', sub: kv.SubState ?? '' });
  }
  svcCache = { at: Date.now(), list };
  if (notify) {
    for (const s of list) {
      const active = s.state === 'active';
      // Alerte uniquement pour un service qui TOURNAIT et qui s'est arrêté (les services installés mais désactivés ne comptent pas).
      if (wasActive.get(s.unit) === true && !active && !s.unit.endsWith('.timer')) {
        void notify(`Service « ${s.unit} » arrêté`, `Le service ${s.unit} est passé à l'état « ${s.state} / ${s.sub} ». Sur le serveur : systemctl status ${s.unit}`, 'error', { key: `svc:${s.unit}`, cooldownMs: 3 * 3600_000, category: 'resources' });
      }
      wasActive.set(s.unit, active);
    }
  }
  return list;
}

export async function topProcesses(): Promise<{ pid: number; user: string; cpu: number; mem: number; rss: number; name: string }[]> {
  const out = await sh('ps', ['-eo', 'pid=,user:20=,pcpu=,pmem=,rss=,comm=', '--sort=-pcpu']);
  return out.split('\n').filter(Boolean).slice(0, 8).map((l) => {
    const m = /^\s*(\d+)\s+(\S+)\s+([\d.]+)\s+([\d.]+)\s+(\d+)\s+(.*)$/.exec(l);
    return m ? { pid: +m[1]!, user: m[2]!, cpu: +m[3]!, mem: +m[4]!, rss: +m[5]! * 1024, name: m[6]!.trim() } : null;
  }).filter((x): x is NonNullable<typeof x> => !!x);
}

// ------------------------------------------------------------------------------ projets --
let tick = 0;
async function sitesSample() {
  const ts = Math.floor(Date.now() / 60_000) * 60_000;
  const sites = all<Site>('SELECT * FROM sites');
  for (const s of sites) {
    const u = s.type === 'node' ? await getUsage(s.id) : null;
    if (u) run('INSERT OR REPLACE INTO site_metrics (ts, site_id, cpu, mem) VALUES (?,?,?,?)', ts, s.id, u.cpuPercent, u.ramBytes);
  }
  run('DELETE FROM site_metrics WHERE ts < ?', Date.now() - 7 * 86400_000);
  // Journaux nginx (lisibles par root seulement) : un relevé toutes les 5 minutes via l'assistant.
  if (SYSTEM_AVAILABLE && tick++ % 5 === 0) {
    const r = await helper(['access-stats', '5'], 30_000).catch(() => null);
    if (r && r.code === 0) {
      let j: Record<string, [number, number, number, number]> = {};
      try { j = JSON.parse(r.stdout) as typeof j; } catch { /* sortie illisible */ }
      for (const s of sites) {
        const v = j[s.domain];
        if (v) run('INSERT INTO site_metrics (ts, site_id, req, e4, e5, bytes) VALUES (?,?,?,?,?,?) ON CONFLICT(ts, site_id) DO UPDATE SET req=excluded.req, e4=excluded.e4, e5=excluded.e5, bytes=excluded.bytes', ts, s.id, v[0], v[1], v[2], v[3]);
      }
    }
  }
}

/** Appelé chaque minute par la boucle de monitor.ts. */
export async function sampleExtra(notify: Notify): Promise<void> {
  try { hostSample(); } catch { /* hors Linux */ }
  try { panelSample(); } catch { /* ignoré */ }
  await services(notify).catch(() => undefined);
  await sitesSample().catch(() => undefined);
}

// ------------------------------------------------------------------------------ lecture --
const thin = <T,>(rows: T[]) => { const step = Math.max(1, Math.ceil(rows.length / 240)); return rows.filter((_, i) => i % step === 0); };

export async function extraOverview(hours: number) {
  const since = Date.now() - hours * 3600_000;
  const host = thin(all<{ ts: number; swap: number; net_rx: number; net_tx: number; procs: number; load5: number; load15: number }>('SELECT * FROM host_metrics WHERE ts >= ? ORDER BY ts', since));
  const panel = thin(all<{ ts: number; rss: number; heap: number; lag: number; cpu: number }>('SELECT * FROM panel_metrics WHERE ts >= ? ORDER BY ts', since));
  const siteAgg = all<{ site_id: number; domain: string; type: string; cpu_avg: number | null; cpu_max: number | null; mem_avg: number | null; mem_max: number | null; req: number | null; e4: number | null; e5: number | null; bytes: number | null }>(
    `SELECT s.id AS site_id, s.domain, s.type, AVG(m.cpu) cpu_avg, MAX(m.cpu) cpu_max, AVG(m.mem) mem_avg, MAX(m.mem) mem_max,
            SUM(m.req) req, SUM(m.e4) e4, SUM(m.e5) e5, SUM(m.bytes) bytes
     FROM sites s LEFT JOIN site_metrics m ON m.site_id = s.id AND m.ts >= ? GROUP BY s.id ORDER BY s.domain`, since);
  const pm = process.memoryUsage();
  return {
    host, panel, sites: siteAgg,
    services: await services(),
    top: await topProcesses(),
    panelNow: { rss: pm.rss, heap: pm.heapUsed, heapTotal: pm.heapTotal, uptime: Math.round(process.uptime()), node: process.version, lag: Math.round((lag.mean / 1e6) * 10) / 10, lagMax: Math.round((lag.max / 1e6) * 10) / 10 },
  };
}

export function siteSeries(siteId: number, hours: number) {
  return thin(all<{ ts: number; cpu: number | null; mem: number | null; req: number | null; e4: number | null; e5: number | null; bytes: number | null }>(
    'SELECT ts, cpu, mem, req, e4, e5, bytes FROM site_metrics WHERE site_id = ? AND ts >= ? ORDER BY ts', siteId, Date.now() - hours * 3600_000));
}
