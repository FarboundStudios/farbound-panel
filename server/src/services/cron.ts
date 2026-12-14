import { spawn } from 'node:child_process';
import dns from 'node:dns/promises';
import net from 'node:net';
import path from 'node:path';
import { DATA_DIR, IS_WINDOWS } from '../config.js';
import { all, db, one, run } from '../db.js';
import type { Site } from '../types.js';
import { nextRun, parseCron } from './cronExpr.js';
import { nodeBinDir, phpForMinor } from './runtimes.js';

db.exec(`
CREATE TABLE IF NOT EXISTS cron_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  site_id INTEGER REFERENCES sites(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  schedule TEXT NOT NULL,
  config TEXT NOT NULL,
  timeout_s INTEGER NOT NULL DEFAULT 60,
  enabled INTEGER NOT NULL DEFAULT 1,
  next_run INTEGER,
  last_run INTEGER,
  last_status TEXT,
  last_duration INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS cron_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES cron_tasks(id) ON DELETE CASCADE,
  started INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  status TEXT NOT NULL,
  trigger TEXT NOT NULL,
  output TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_cron_runs_task ON cron_runs(task_id, id DESC);
`);

export type CronKind = 'url' | 'command' | 'php';
export interface UrlConfig {
  url: string; method: string; headers: Record<string, string>; body: string;
  expect: string; follow_redirects: boolean; verify_tls: boolean;
}
export interface CommandConfig { command: string }
export interface PhpConfigTask { script: string; args: string }

export interface CronTask {
  id: number; owner_id: number; site_id: number | null; name: string; kind: CronKind; schedule: string; config: string;
  timeout_s: number; enabled: number; next_run: number | null; last_run: number | null; last_status: string | null;
  last_duration: number | null; created_at: number;
}

const MAX_OUTPUT = 8 * 1024;
const KEEP_RUNS = 50;
const running = new Set<number>();
export const isTaskRunning = (id: number) => running.has(id);

export function computeNext(schedule: string, from = Date.now()): number | null {
  return nextRun(parseCron(schedule), from);
}

// ---------------------------------------------------------------------------- URL --

const privateV4 = (ip: string) => {
  const [a, b] = ip.split('.').map(Number) as [number, number];
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
};
export function isPrivateIp(ip: string): boolean {
  if (net.isIPv4(ip)) return privateV4(ip);
  const l = ip.toLowerCase();
  if (l === '::1' || l === '::' || l.startsWith('fe80') || l.startsWith('fc') || l.startsWith('fd')) return true;
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(l);
  return m ? privateV4(m[1]!) : false;
}

/** Les comptes non administrateurs ne peuvent pas viser le réseau interne du serveur (SSRF). */
export async function assertPublicTarget(rawUrl: string): Promise<void> {
  const u = new URL(rawUrl);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addrs = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true })).map((a) => a.address);
  if (addrs.length === 0 || addrs.some(isPrivateIp)) throw new Error('Cette adresse pointe vers le réseau interne du serveur : réservé aux administrateurs');
}

async function runUrl(cfg: UrlConfig, timeoutMs: number, restricted: boolean): Promise<{ ok: boolean; output: string }> {
  if (restricted) await assertPublicTarget(cfg.url);
  const t0 = Date.now();
  const init: RequestInit = {
    method: cfg.method, headers: cfg.headers, redirect: cfg.follow_redirects ? 'follow' : 'manual', signal: AbortSignal.timeout(timeoutMs),
  };
  if (cfg.body && !['GET', 'HEAD'].includes(cfg.method)) init.body = cfg.body;
  // La vérification TLS ne peut être désactivée que pour cette requête (jamais globalement).
  const prev = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  if (!cfg.verify_tls) process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  let res: Response;
  try {
    res = await fetch(cfg.url, init);
  } finally {
    if (!cfg.verify_tls) { if (prev === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED; else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prev; }
  }
  const text = (await res.text().catch(() => '')).slice(0, 4000);
  const allowed = expectedStatuses(cfg.expect);
  const ok = allowed(res.status);
  return { ok, output: `HTTP ${res.status} ${res.statusText} — ${Date.now() - t0} ms${ok ? '' : ` (attendu : ${cfg.expect || '2xx'})`}\n${text}` };
}

/** « 200,204 », « 2xx », « 200-299 » ; vide = 2xx. */
export function expectedStatuses(spec: string): (s: number) => boolean {
  const parts = (spec || '2xx').split(',').map((p) => p.trim()).filter(Boolean);
  return (s) => parts.some((p) => {
    if (/^\dxx$/i.test(p)) return Math.floor(s / 100) === Number(p[0]);
    const r = /^(\d{3})-(\d{3})$/.exec(p);
    if (r) return s >= Number(r[1]) && s <= Number(r[2]);
    return Number(p) === s;
  });
}

// ------------------------------------------------------------------------ commandes --

function runProcess(file: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; shell: boolean }, timeoutMs: number): Promise<{ ok: boolean; output: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    let out = '';
    let timedOut = false;
    const child = spawn(file, args, { cwd: opts.cwd, env: opts.env, shell: opts.shell, stdio: ['ignore', 'pipe', 'pipe'], detached: !IS_WINDOWS });
    const add = (d: Buffer) => { if (out.length < MAX_OUTPUT * 4) out += d.toString(); };
    child.stdout.on('data', add); child.stderr.on('data', add);
    const killTree = (sig: NodeJS.Signals) => { try { if (!IS_WINDOWS && child.pid) process.kill(-child.pid, sig); else child.kill(sig); } catch { /* déjà terminé */ } };
    let settled = false;
    const finish = (r: { ok: boolean; output: string; timedOut: boolean }) => { if (!settled) { settled = true; resolve(r); } };
    const timer = setTimeout(() => {
      timedOut = true; killTree('SIGTERM');
      // Si un processus petit-fils garde les flux ouverts, on rend la main après SIGKILL sans attendre leur fermeture.
      setTimeout(() => { killTree('SIGKILL'); finish({ ok: false, output: `${out}
[arrêté : délai de ${Math.round(timeoutMs / 1000)} s dépassé]`, timedOut: true }); }, 3000).unref();
    }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); finish({ ok: false, output: `${out}\nImpossible de lancer le processus : ${e.message}`, timedOut }); });
    child.on('close', (code, sig) => {
      clearTimeout(timer);
      const tail = timedOut ? `\n[arrêté : délai de ${Math.round(timeoutMs / 1000)} s dépassé]` : `\n[code de sortie ${code ?? '-'}${sig ? `, signal ${sig}` : ''}]`;
      finish({ ok: !timedOut && code === 0, output: out + tail, timedOut });
    });
  });
}

function siteEnv(site: Site | undefined): NodeJS.ProcessEnv {
  const nodeBin = site?.node_version ? nodeBinDir(site.node_version) : null;
  return { PATH: `${nodeBin ? nodeBin + path.delimiter : ''}${process.env.PATH ?? ''}`, HOME: DATA_DIR, LANG: process.env.LANG ?? 'C.UTF-8', SITE_DOMAIN: site?.domain ?? '', SITE_DIR: site?.root_dir ?? '' };
}

// ----------------------------------------------------------------------------- exécution --

export interface RunResult { status: 'ok' | 'error' | 'timeout'; output: string; duration: number }

export async function executeTask(task: CronTask, trigger: 'schedule' | 'manual'): Promise<RunResult | null> {
  if (running.has(task.id)) return null; // pas de chevauchement
  running.add(task.id);
  const started = Date.now();
  let status: RunResult['status'] = 'error';
  let output = '';
  try {
    const cfg = JSON.parse(task.config) as UrlConfig & CommandConfig & PhpConfigTask;
    const owner = one<{ role: string }>('SELECT role FROM users WHERE id = ?', task.owner_id);
    const site = task.site_id ? one<Site>('SELECT * FROM sites WHERE id = ?', task.site_id) : undefined;
    const timeoutMs = Math.max(1, task.timeout_s) * 1000;
    if (task.kind === 'url') {
      const r = await runUrl(cfg, timeoutMs, owner?.role !== 'admin');
      status = r.ok ? 'ok' : 'error'; output = r.output;
    } else {
      if (!site) throw new Error('Le site associé n’existe plus');
      if (task.kind === 'command') {
        const r = await runProcess(cfg.command, [], { cwd: site.root_dir, env: siteEnv(site), shell: true }, timeoutMs);
        status = r.timedOut ? 'timeout' : r.ok ? 'ok' : 'error'; output = r.output;
      } else {
        const inst = site.php_version ? phpForMinor(site.php_version) : undefined;
        if (!inst) throw new Error(`PHP ${site.php_version ?? '?'} du panel n’est pas installé (les PHP apt ne sont pas utilisables ici : utilisez une commande)`);
        const script = path.resolve(site.root_dir, cfg.script);
        if (path.relative(site.root_dir, script).startsWith('..')) throw new Error('Le script doit être dans le dossier du site');
        const args = cfg.args.trim() ? cfg.args.trim().split(/\s+/) : [];
        const r = await runProcess(path.join(inst.dir, 'bin', 'php'), [script, ...args], { cwd: site.root_dir, env: siteEnv(site), shell: false }, timeoutMs);
        status = r.timedOut ? 'timeout' : r.ok ? 'ok' : 'error'; output = r.output;
      }
    }
  } catch (e) {
    const err = e as Error & { name: string };
    status = err.name === 'TimeoutError' || err.name === 'AbortError' ? 'timeout' : 'error';
    output = status === 'timeout' ? `Délai dépassé (${task.timeout_s} s)` : err.message;
  } finally {
    running.delete(task.id);
  }
  const duration = Date.now() - started;
  output = output.length > MAX_OUTPUT ? `${output.slice(0, MAX_OUTPUT)}\n…(tronqué)` : output;
  run('INSERT INTO cron_runs (task_id, started, duration_ms, status, trigger, output) VALUES (?,?,?,?,?,?)', task.id, started, duration, status, trigger, output);
  run('DELETE FROM cron_runs WHERE task_id = ? AND id NOT IN (SELECT id FROM cron_runs WHERE task_id = ? ORDER BY id DESC LIMIT ?)', task.id, task.id, KEEP_RUNS);
  run('UPDATE cron_tasks SET last_run = ?, last_status = ?, last_duration = ? WHERE id = ?', started, status, duration, task.id);
  return { status, output, duration };
}

// ----------------------------------------------------------------------------- planification --

function tick() {
  const now = Date.now();
  for (const t of all<CronTask>('SELECT * FROM cron_tasks WHERE enabled = 1')) {
    if (t.next_run === null) { try { run('UPDATE cron_tasks SET next_run = ? WHERE id = ?', computeNext(t.schedule, now), t.id); } catch { /* planification invalide */ } continue; }
    if (t.next_run > now) continue;
    // Planifier la suivante AVANT de lancer : une tâche longue ne bloque pas le calendrier (pas de rattrapage après une panne).
    let next: number | null = null;
    try { next = computeNext(t.schedule, now); } catch { /* ignorée */ }
    run('UPDATE cron_tasks SET next_run = ? WHERE id = ?', next, t.id);
    void executeTask(t, 'schedule');
  }
}

let timer: NodeJS.Timeout | null = null;
export function startScheduler() {
  if (timer) return;
  timer = setInterval(tick, 15_000);
  timer.unref();
  tick();
}
