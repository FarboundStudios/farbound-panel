import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import pidtree from 'pidtree';
import pidusage from 'pidusage';
import { IS_WINDOWS } from '../config.js';
import type { Site } from '../types.js';
import { nodeBinDir } from './runtimes.js';

const MAX_LOG_LINES = 800;

export interface LogLine {
  t: number;
  s: 'out' | 'err' | 'sys';
  m: string;
}

interface Managed {
  child: ChildProcess | null;
  startedAt: number | null;
  logs: LogLine[];
  bus: EventEmitter;
  partial: { out: string; err: string };
}

const managed = new Map<number, Managed>();

function entry(id: number): Managed {
  let m = managed.get(id);
  if (!m) {
    m = { child: null, startedAt: null, logs: [], bus: new EventEmitter(), partial: { out: '', err: '' } };
    m.bus.setMaxListeners(50);
    managed.set(id, m);
  }
  return m;
}

function pushLog(m: Managed, s: LogLine['s'], text: string) {
  const line: LogLine = { t: Date.now(), s, m: text };
  m.logs.push(line);
  if (m.logs.length > MAX_LOG_LINES) m.logs.shift();
  m.bus.emit('log', line);
}

function feed(m: Managed, stream: 'out' | 'err', chunk: Buffer) {
  const buf = m.partial[stream] + chunk.toString('utf8');
  const lines = buf.split(/\r?\n/);
  m.partial[stream] = lines.pop() ?? '';
  for (const l of lines) pushLog(m, stream, l);
}

export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i < 1) continue;
    const key = line.slice(0, i).trim();
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) out[key] = line.slice(i + 1).trim();
  }
  return out;
}

export function isRunning(id: number): boolean {
  const c = managed.get(id)?.child;
  return !!c && c.exitCode === null && c.signalCode === null;
}

export function getState(id: number) {
  const m = managed.get(id);
  const running = isRunning(id);
  return {
    status: running ? 'running' : 'stopped',
    pid: running ? (m!.child!.pid ?? null) : null,
    startedAt: running ? m!.startedAt : null,
  };
}

export function startSite(site: Site): void {
  if (site.type !== 'node') throw new Error('Seuls les sites Node.js ont un processus à lancer');
  if (!site.start_command) throw new Error('Aucune commande de démarrage définie');
  if (isRunning(site.id)) throw new Error('Déjà en cours d’exécution');

  const m = entry(site.id);
  // Environnement minimal : on ne transmet jamais les secrets du panel au site.
  const baseEnv: Record<string, string> = {};
  for (const k of ['PATH', 'Path', 'HOME', 'USERPROFILE', 'SystemRoot', 'TEMP', 'TMP', 'LANG']) {
    if (process.env[k]) baseEnv[k] = process.env[k]!;
  }
  const env = { ...baseEnv, NODE_ENV: 'production', ...parseEnv(site.env), PORT: String(site.port) };

  if (site.node_version) {
    const bin = nodeBinDir(site.node_version);
    if (!bin) throw new Error(`Node.js ${site.node_version} n’est plus installé`);
    const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
    (env as Record<string, string>)[key] = bin + path.delimiter + (env[key as keyof typeof env] ?? '');
    pushLog(m, 'sys', `Node.js ${site.node_version}`);
  }
  pushLog(m, 'sys', `$ ${site.start_command}`);
  const child = spawn(site.start_command, {
    cwd: site.root_dir,
    env,
    shell: true,
    detached: !IS_WINDOWS,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  m.child = child;
  m.startedAt = Date.now();
  m.partial = { out: '', err: '' };
  child.stdout!.on('data', (c: Buffer) => feed(m, 'out', c));
  child.stderr!.on('data', (c: Buffer) => feed(m, 'err', c));
  child.on('error', (e) => pushLog(m, 'sys', `Erreur de lancement : ${e.message}`));
  child.on('exit', (code, signal) => {
    for (const s of ['out', 'err'] as const) if (m.partial[s]) pushLog(m, s, m.partial[s]);
    m.partial = { out: '', err: '' };
    pushLog(m, 'sys', `Processus arrêté (code ${code ?? '-'}, signal ${signal ?? '-'})`);
    if (m.child === child) m.child = null;
    m.bus.emit('state');
  });
  m.bus.emit('state');
}

function killTree(child: ChildProcess, force: boolean) {
  if (!child.pid) return;
  if (IS_WINDOWS) {
    execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => {});
  } else {
    try {
      process.kill(-child.pid, force ? 'SIGKILL' : 'SIGTERM');
    } catch {
      /* déjà terminé */
    }
  }
}

export async function stopSite(id: number): Promise<void> {
  const child = managed.get(id)?.child;
  if (!child || !isRunning(id)) return;
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  killTree(child, false);
  const timeout = setTimeout(() => killTree(child, true), 8000);
  await exited;
  clearTimeout(timeout);
}

export async function restartSite(site: Site): Promise<void> {
  await stopSite(site.id);
  startSite(site);
}

/** Ajoute une ligne à la console du site (ex. sortie de « npm install » lancée depuis le panel). */
export function appendLog(id: number, s: LogLine['s'], text: string): void {
  pushLog(entry(id), s, text);
}

export function getLogs(id: number): LogLine[] {
  return managed.get(id)?.logs ?? [];
}

export function subscribe(id: number, onLog: (l: LogLine) => void, onState: () => void): () => void {
  const m = entry(id);
  m.bus.on('log', onLog);
  m.bus.on('state', onState);
  return () => {
    m.bus.off('log', onLog);
    m.bus.off('state', onState);
  };
}

export async function getUsage(id: number): Promise<{ ramBytes: number; cpuPercent: number } | null> {
  const child = managed.get(id)?.child;
  if (!child?.pid || !isRunning(id)) return null;
  try {
    const pids = await pidtree(child.pid, { root: true });
    const stats = await pidusage(pids);
    let ram = 0;
    let cpu = 0;
    for (const s of Object.values(stats)) {
      ram += s.memory;
      cpu += s.cpu;
    }
    return { ramBytes: ram, cpuPercent: Math.round(cpu * 10) / 10 };
  } catch {
    return null;
  }
}

export async function stopAll(): Promise<void> {
  await Promise.all([...managed.keys()].map((id) => stopSite(id)));
}
