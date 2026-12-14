import { spawn, execFile, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import pidtree from 'pidtree';
import pidusage from 'pidusage';
import { z } from 'zod';
import { DATA_DIR, IS_WINDOWS } from '../config.js';
import { all, db, one, run } from '../db.js';

/**
 * Modules (édition communautaire) : un module est un dossier contenant un fichier `module.json` qui décrit comment installer et lancer
 * un logiciel (serveur Minecraft, Garry's Mod, bot…). Le panel fournit le reste : instances, console, fichiers, ports, ressources.
 * Un module s'exécute avec les droits de l'utilisateur du panel, comme un site : on n'installe que des modules de confiance.
 */
db.exec(`
CREATE TABLE IF NOT EXISTS modules (id TEXT PRIMARY KEY, name TEXT NOT NULL, version TEXT NOT NULL, manifest TEXT NOT NULL, source TEXT NOT NULL DEFAULT '', installed_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS module_instances (
  id INTEGER PRIMARY KEY AUTOINCREMENT, module_id TEXT NOT NULL, name TEXT NOT NULL, dir TEXT NOT NULL, values_json TEXT NOT NULL DEFAULT '{}',
  autostart INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT 'installing', error TEXT NOT NULL DEFAULT '', ports TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL
);
`);

export const MODULES_DIR = path.join(DATA_DIR, 'modules');
export const INSTANCES_DIR = path.join(DATA_DIR, 'module-instances');
fs.mkdirSync(MODULES_DIR, { recursive: true });
fs.mkdirSync(INSTANCES_DIR, { recursive: true });

// ------------------------------------------------------------------------------ manifeste --
const key = z.string().regex(/^[a-z][a-z0-9_]{0,30}$/, 'clé de champ invalide');
const relPath = z.string().min(1).max(300).refine((p) => !p.startsWith('/') && !p.includes('\\') && !p.split('/').includes('..') && !p.includes('\0'), 'chemin relatif sans « .. »');

const fieldSchema = z.discriminatedUnion('type', [
  z.object({ key, type: z.literal('select'), label: z.string().max(80), default: z.string().max(100).optional(), options: z.array(z.object({ value: z.string().max(100).regex(/^[A-Za-z0-9._+-]+$/), label: z.string().max(100).optional(), vars: z.record(z.string().max(500)).optional() })).min(1).max(100) }),
  z.object({ key, type: z.literal('number'), label: z.string().max(80), default: z.number(), min: z.number().optional(), max: z.number().optional() }),
  z.object({ key, type: z.literal('port'), label: z.string().max(80), default: z.number().int().min(1024).max(65535), protocol: z.enum(['tcp', 'udp', 'both']).default('tcp') }),
  z.object({ key, type: z.literal('string'), label: z.string().max(80), default: z.string().max(200).default(''), pattern: z.string().max(200).optional() }),
  z.object({ key, type: z.literal('boolean'), label: z.string().max(80), default: z.boolean().default(false) }),
]);

const stepSchema = z.union([
  z.object({ mkdir: relPath }),
  // sha256 : 64 caractères hexadécimaux, ou une variable ${...} issue d'une étape « resolve » (vérifiée à l'exécution)
  z.object({ download: z.string().max(1000), to: relPath, sha256: z.string().max(80).regex(/^([0-9a-f]{64}|\$\{[a-z][a-z0-9_]*\})$/).optional() }),
  z.object({ resolve: z.object({ url: z.string().max(1000), json: z.string().max(100), as: key }) }),
  z.object({ write: relPath, content: z.string().max(100_000) }),
  z.object({ copy: relPath, to: relPath }),
  z.object({ extract: relPath, to: relPath.optional() }),
  z.object({ run: z.string().min(1).max(2000), timeoutSec: z.number().int().min(1).max(7200).optional() }),
]);

export const manifestSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,40}$/, 'id : minuscules, chiffres et tirets (2 à 41 caractères)'),
  name: z.string().min(1).max(60),
  version: z.string().regex(/^[0-9A-Za-z.+-]{1,20}$/),
  author: z.string().max(80).default(''),
  description: z.string().max(500).default(''),
  icon: z.string().max(8).default('📦'),
  homepage: z.string().max(300).default(''),
  /** Programmes qui doivent exister sur le serveur (ex. java). `hint` s'affiche à l'utilisateur ; `installer` désigne un composant du panel (java). */
  requires: z.array(z.object({ bin: z.string().regex(/^[A-Za-z0-9._+-]{1,40}$/), hint: z.string().max(200).default(''), installer: z.enum(['java']).optional() })).max(10).default([]),
  fields: z.array(fieldSchema).max(30).default([]),
  install: z.array(stepSchema).max(60).default([]),
  start: z.string().min(1).max(2000),
  stop: z.object({ command: z.string().max(200).optional(), timeoutSec: z.number().int().min(1).max(300).default(30) }).default({}),
  /** Ports à ouvrir dans le pare-feu : clés de champs de type « port ». */
  ports: z.array(z.string()).max(10).default([]),
  env: z.record(z.string().max(500)).default({}),
});
export type Manifest = z.infer<typeof manifestSchema>;
export type Field = z.infer<typeof fieldSchema>;

export function parseManifest(raw: unknown): Manifest {
  const m = manifestSchema.safeParse(raw);
  if (!m.success) throw new Error(`module.json invalide : ${m.error.issues[0]?.path.join('.') || 'racine'} — ${m.error.issues[0]?.message}`);
  const keys = new Set(m.data.fields.map((f) => f.key));
  if (keys.size !== m.data.fields.length) throw new Error('module.json invalide : clés de champs en double');
  for (const p of m.data.ports) if (m.data.fields.find((f) => f.key === p)?.type !== 'port') throw new Error(`module.json invalide : « ports » référence « ${p} », qui n’est pas un champ de type port`);
  // Chaque ${variable} utilisée doit exister (champ, variable d'une option, ou résultat d'une étape « resolve »).
  const known = new Set<string>([...keys, 'dir', 'instance']);
  for (const f of m.data.fields) if (f.type === 'select') for (const o of f.options) for (const k of Object.keys(o.vars ?? {})) known.add(k);
  for (const s of m.data.install) if ('resolve' in s) known.add(s.resolve.as);
  const texts = [m.data.start, m.data.stop.command ?? '', ...Object.values(m.data.env), ...m.data.install.flatMap((s) => Object.values(s).filter((v): v is string => typeof v === 'string'))];
  for (const t of texts) for (const v of t.matchAll(/\$\{([a-z][a-z0-9_]*)\}/g)) if (!known.has(v[1]!)) throw new Error(`module.json invalide : variable inconnue \${${v[1]}}`);
  return m.data;
}

/** Valide les valeurs saisies pour une instance et ajoute les valeurs par défaut. */
export function resolveValues(m: Manifest, input: Record<string, unknown>, selfId?: number): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of m.fields) {
    const v = input[f.key];
    const label = f.label;
    if (f.type === 'select') {
      const val = String(v ?? f.default ?? f.options[0]!.value);
      const opt = f.options.find((o) => o.value === val);
      if (!opt) throw new Error(`${label} : valeur non proposée`);
      out[f.key] = val;
      for (const [k, x] of Object.entries(opt.vars ?? {})) out[k] = x;
    } else if (f.type === 'number' || f.type === 'port') {
      const n = Number(v ?? f.default);
      if (!Number.isFinite(n) || !Number.isInteger(n)) throw new Error(`${label} : nombre entier attendu`);
      const [lo, hi] = f.type === 'port' ? [1024, 65535] : [f.min ?? -1e9, f.max ?? 1e9];
      if (n < lo || n > hi) throw new Error(`${label} : entre ${lo} et ${hi}`);
      if (f.type === 'port') {
        if (one('SELECT 1 FROM sites WHERE port = ?', n)) throw new Error(`${label} : le port ${n} est déjà utilisé par un site`);
        for (const i of all<{ id: number; values_json: string; module_id: string }>('SELECT id, values_json, module_id FROM module_instances')) {
          if (i.id === selfId) continue;
          const other = one<{ manifest: string }>('SELECT manifest FROM modules WHERE id = ?', i.module_id);
          const vals = JSON.parse(i.values_json) as Record<string, string>;
          const pk = other ? (JSON.parse(other.manifest) as Manifest).ports : [];
          if (pk.some((k) => Number(vals[k]) === n)) throw new Error(`${label} : le port ${n} est déjà utilisé par une autre instance`);
        }
      }
      out[f.key] = String(n);
    } else if (f.type === 'boolean') {
      out[f.key] = String(v === undefined ? f.default : v === true || v === 'true');
    } else {
      const s = String(v ?? f.default ?? '');
      // Jamais de caractère interprété par un shell : ces valeurs sont substituées dans des commandes.
      const re = f.pattern ? new RegExp(f.pattern) : /^[A-Za-z0-9._:/@ -]*$/;
      if (s.length > 200 || !/^[A-Za-z0-9._:/@ -]*$/.test(s) || !re.test(s)) throw new Error(`${label} : valeur non autorisée (lettres, chiffres, . _ : / @ - et espace)`);
      out[f.key] = s;
    }
  }
  return out;
}

const subst = (t: string, vars: Record<string, string>) => t.replace(/\$\{([a-z][a-z0-9_]*)\}/g, (_m, k: string) => vars[k] ?? '');

// ----------------------------------------------------------------------------- installation --
const PRIVATE = /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.|::1$|fc|fd|fe80)/i;
async function assertPublicHttps(raw: string): Promise<URL> {
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error(`adresse invalide : ${raw.slice(0, 80)}`); }
  if (u.protocol !== 'https:') throw new Error('seules les adresses https:// sont acceptées');
  const addrs = net.isIP(u.hostname) ? [{ address: u.hostname }] : await dns.lookup(u.hostname, { all: true }).catch(() => []);
  if (addrs.length === 0) throw new Error(`nom introuvable : ${u.hostname}`);
  if (addrs.some((a) => PRIVATE.test(a.address))) throw new Error('adresse interne refusée');
  return u;
}

async function fetchChecked(raw: string, accept?: string): Promise<Response> {
  let url = raw;
  for (let i = 0; i < 6; i++) {
    const u = await assertPublicHttps(url);
    const res = await fetch(u, { redirect: 'manual', signal: AbortSignal.timeout(30 * 60_000), headers: { 'User-Agent': 'FarboundPanel-Modules/1', ...(accept ? { Accept: accept } : {}) } });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) { url = new URL(res.headers.get('location')!, u).toString(); continue; }
    if (!res.ok) throw new Error(`téléchargement refusé (HTTP ${res.status})`);
    return res;
  }
  throw new Error('trop de redirections');
}

function inside(base: string, rel: string): string {
  const full = path.resolve(base, rel);
  if (full !== base && !full.startsWith(base + path.sep)) throw new Error(`chemin hors de l’instance : ${rel}`);
  return full;
}

const MAX_DOWNLOAD = 4 * 1024 ** 3;

function dig(obj: unknown, expr: string): unknown {
  let cur: unknown = obj;
  for (const part of expr.split('.').filter(Boolean)) {
    const m = /^([A-Za-z0-9_:-]*)(?:\[(-?\d+)\])?$/.exec(part);
    if (!m) throw new Error(`expression JSON invalide : ${expr}`);
    if (m[1]) cur = (cur as Record<string, unknown> | undefined)?.[m[1]];
    if (m[2] !== undefined) { const a = cur as unknown[]; const i = Number(m[2]); cur = Array.isArray(a) ? a[i < 0 ? a.length + i : i] : undefined; }
  }
  return cur;
}

export interface LogLine { t: number; s: 'out' | 'err' | 'sys'; m: string }
const MAX_LOG = 1000;

class Instance {
  child: ChildProcess | null = null;
  startedAt: number | null = null;
  logs: LogLine[] = [];
  bus = new EventEmitter();
  partial = { out: '', err: '' };
  stopping = false;
  constructor() { this.bus.setMaxListeners(50); }
  push(s: LogLine['s'], m: string) {
    const l = { t: Date.now(), s, m: m.slice(0, 2000) };
    this.logs.push(l); if (this.logs.length > MAX_LOG) this.logs.shift();
    this.bus.emit('log', l);
  }
  feed(stream: 'out' | 'err', chunk: Buffer) {
    const lines = (this.partial[stream] + chunk.toString('utf8')).split(/\r?\n/);
    this.partial[stream] = lines.pop() ?? '';
    for (const l of lines) this.push(stream, l);
  }
}
const live = new Map<number, Instance>();
const inst = (id: number) => { let i = live.get(id); if (!i) { i = new Instance(); live.set(id, i); } return i; };

export interface InstanceRow { id: number; module_id: string; name: string; dir: string; values_json: string; autostart: number; state: string; error: string; ports: string; created_at: number }

export const getManifest = (moduleId: string): Manifest | null => {
  const r = one<{ manifest: string }>('SELECT manifest FROM modules WHERE id = ?', moduleId);
  return r ? (JSON.parse(r.manifest) as Manifest) : null;
};

const baseEnv = (): Record<string, string> => {
  const e: Record<string, string> = {};
  for (const k of ['PATH', 'Path', 'HOME', 'LANG', 'TEMP', 'TMP', 'SystemRoot']) if (process.env[k]) e[k] = process.env[k]!;
  return e;
};

/** Étapes d'installation, exécutées l'une après l'autre dans le dossier de l'instance. Les erreurs remontent dans la console de l'instance. */
export async function installInstance(instanceId: number): Promise<void> {
  const row = one<InstanceRow>('SELECT * FROM module_instances WHERE id = ?', instanceId);
  if (!row) return;
  const i = inst(instanceId);
  const m = getManifest(row.module_id);
  try {
    if (!m) throw new Error('module introuvable');
    const vars: Record<string, string> = { ...(JSON.parse(row.values_json) as Record<string, string>), dir: row.dir, instance: String(row.id) };
    const modDir = path.join(MODULES_DIR, m.id);
    let n = 0;
    for (const step of m.install) {
      n++;
      const tag = `[${n}/${m.install.length}]`;
      if ('mkdir' in step) {
        await fsp.mkdir(inside(row.dir, subst(step.mkdir, vars)), { recursive: true }); i.push('sys', `${tag} dossier ${step.mkdir}`);
      } else if ('write' in step) {
        const f = inside(row.dir, subst(step.write, vars)); await fsp.mkdir(path.dirname(f), { recursive: true });
        await fsp.writeFile(f, subst(step.content, vars)); i.push('sys', `${tag} fichier ${step.write}`);
      } else if ('copy' in step) {
        const from = inside(modDir, step.copy), to = inside(row.dir, subst(step.to, vars));
        await fsp.mkdir(path.dirname(to), { recursive: true }); await fsp.copyFile(from, to); i.push('sys', `${tag} copie ${step.copy}`);
      } else if ('resolve' in step) {
        const url = subst(step.resolve.url, vars);
        i.push('sys', `${tag} lecture de ${new URL(url).host}…`);
        const res = await fetchChecked(url, 'application/json');
        const body = await res.json().catch(() => { throw new Error('réponse JSON illisible'); });
        const v = dig(body, step.resolve.json);
        if (v === undefined || v === null || !/^[A-Za-z0-9._+:/@-]{1,300}$/.test(String(v))) throw new Error(`valeur introuvable ou non valide : ${step.resolve.json}`);
        vars[step.resolve.as] = String(v); i.push('sys', `  ${step.resolve.as} = ${String(v)}`);
      } else if ('download' in step) {
        const url = subst(step.download, vars), to = inside(row.dir, subst(step.to, vars));
        i.push('sys', `${tag} téléchargement ${new URL(url).host}${new URL(url).pathname.slice(0, 60)}…`);
        const res = await fetchChecked(url);
        const len = Number(res.headers.get('content-length') ?? 0);
        if (len > MAX_DOWNLOAD) throw new Error('fichier trop volumineux (4 Go maximum)');
        await fsp.mkdir(path.dirname(to), { recursive: true });
        const hash = crypto.createHash('sha256');
        let size = 0;
        const src = Readable.fromWeb(res.body as never);
        src.on('data', (c: Buffer) => { size += c.length; hash.update(c); if (size > MAX_DOWNLOAD) src.destroy(new Error('fichier trop volumineux (4 Go maximum)')); });
        await pipeline(src, fs.createWriteStream(to, { mode: 0o644 }));
        const sum = hash.digest('hex');
        const want = step.sha256 ? subst(step.sha256, vars).toLowerCase() : '';
        if (step.sha256 && !/^[0-9a-f]{64}$/.test(want)) { await fsp.rm(to, { force: true }); throw new Error('somme SHA-256 attendue illisible : fichier rejeté'); }
        if (want && want !== sum) { await fsp.rm(to, { force: true }); throw new Error(`somme SHA-256 incorrecte (reçu ${sum.slice(0, 16)}…) : fichier rejeté`); }
        i.push('sys', `  ${(size / 1048576).toFixed(1)} Mo — sha256 ${sum.slice(0, 16)}…${want ? ' ✔ vérifié' : ''}`);
      } else if ('extract' in step) {
        const from = inside(row.dir, subst(step.extract, vars)), to = inside(row.dir, subst(step.to ?? '.', vars));
        i.push('sys', `${tag} extraction ${step.extract}`);
        await extractArchive(from, to);
      } else if ('run' in step) {
        const cmd = subst(step.run, vars);
        i.push('sys', `${tag} $ ${cmd}`);
        await runShell(i, cmd, row.dir, { ...baseEnv(), ...vars }, (step.timeoutSec ?? 1800) * 1000);
      }
    }
    run("UPDATE module_instances SET state = 'ready', error = '' WHERE id = ?", instanceId);
    i.push('sys', '✔ installation terminée');
  } catch (e) {
    const msg = (e as Error).message;
    run("UPDATE module_instances SET state = 'failed', error = ? WHERE id = ?", msg.slice(0, 500), instanceId);
    i.push('sys', `✘ installation échouée : ${msg}`);
  }
}

function runShell(i: Instance, cmd: string, cwd: string, env: Record<string, string>, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const c = spawn(cmd, { cwd, env, shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => { c.kill('SIGKILL'); reject(new Error('commande trop longue (délai dépassé)')); }, timeoutMs);
    c.stdout.on('data', (d: Buffer) => i.feed('out', d));
    c.stderr.on('data', (d: Buffer) => i.feed('err', d));
    c.on('error', (e) => { clearTimeout(timer); reject(e); });
    c.on('exit', (code) => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`la commande a échoué (code ${code})`)); });
  });
}

/** Archive .tar.gz / .tgz / .tar.xz (tar) ou .zip (python3 zipfile) : GNU tar refuse les chemins absolus et « .. ». */
export function extractArchive(file: string, dest: string): Promise<void> {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(dest, { recursive: true });
    const [cmd, args] = /\.zip$/i.test(file)
      ? ['python3', ['-I', '-c', 'import sys,zipfile,os\nz=zipfile.ZipFile(sys.argv[1])\nd=os.path.realpath(sys.argv[2])\nfor n in z.namelist():\n    t=os.path.realpath(os.path.join(d,n))\n    if t!=d and not t.startswith(d+os.sep): sys.exit("chemin dangereux : "+n)\nz.extractall(d)', file, dest]] as const
      : ['tar', ['-xf', file, '-C', dest, '--no-same-owner']] as const;
    execFile(cmd, [...args], { timeout: 30 * 60_000, windowsHide: true }, (err, _o, stderr) => (err ? reject(new Error(`extraction impossible : ${String(stderr || err.message).slice(0, 200)}`)) : resolve()));
  });
}

// ------------------------------------------------------------------------------ exécution --
export function isRunning(id: number): boolean {
  const c = live.get(id)?.child;
  return !!c && c.exitCode === null && c.signalCode === null;
}

export function startInstance(row: InstanceRow): void {
  const m = getManifest(row.module_id);
  if (!m) throw new Error('module introuvable');
  if (row.state !== 'ready') throw new Error('instance non installée');
  if (isRunning(row.id)) throw new Error('déjà en cours d’exécution');
  const i = inst(row.id);
  const vars: Record<string, string> = { ...(JSON.parse(row.values_json) as Record<string, string>), dir: row.dir, instance: String(row.id) };
  for (const r of m.requires) {
    if (!whichSync(r.bin)) throw new Error(`« ${r.bin} » est introuvable sur le serveur${r.hint ? ` — ${r.hint}` : ''}`);
  }
  const env: Record<string, string> = { ...baseEnv(), ...Object.fromEntries(Object.entries(vars).map(([k, v]) => [k.toUpperCase(), v])), ...Object.fromEntries(Object.entries(m.env).map(([k, v]) => [k, subst(v, vars)])) };
  const cmd = subst(m.start, vars);
  i.push('sys', `$ ${cmd}`);
  i.stopping = false;
  const child = spawn(cmd, { cwd: row.dir, env, shell: true, detached: !IS_WINDOWS, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  i.child = child; i.startedAt = Date.now(); i.partial = { out: '', err: '' };
  child.stdout!.on('data', (c: Buffer) => i.feed('out', c));
  child.stderr!.on('data', (c: Buffer) => i.feed('err', c));
  child.stdin!.on('error', () => { /* le processus a fermé son entrée */ });
  child.on('error', (e) => i.push('sys', `Erreur de lancement : ${e.message}`));
  child.on('exit', (code, signal) => {
    for (const s of ['out', 'err'] as const) if (i.partial[s]) i.push(s, i.partial[s]);
    i.partial = { out: '', err: '' };
    i.push('sys', `Processus arrêté (code ${code ?? '-'}, signal ${signal ?? '-'})`);
    if (i.child === child) i.child = null;
    i.bus.emit('state');
  });
  i.bus.emit('state');
}

function whichSync(bin: string): boolean {
  for (const d of (process.env.PATH ?? '').split(path.delimiter)) {
    try { fs.accessSync(path.join(d, bin), fs.constants.X_OK); return true; } catch { /* suivant */ }
  }
  return false;
}
export const binExists = whichSync;

function killTree(child: ChildProcess, force: boolean) {
  if (!child.pid) return;
  if (IS_WINDOWS) { execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => undefined); return; }
  try { process.kill(-child.pid, force ? 'SIGKILL' : 'SIGTERM'); } catch { /* déjà terminé */ }
}

export async function stopInstance(id: number): Promise<void> {
  const i = live.get(id);
  const child = i?.child;
  if (!i || !child || !isRunning(id)) return;
  const row = one<InstanceRow>('SELECT * FROM module_instances WHERE id = ?', id);
  const m = row && getManifest(row.module_id);
  const exited = new Promise<void>((r) => child.once('exit', () => r()));
  i.stopping = true;
  const wait = (m?.stop.timeoutSec ?? 30) * 1000;
  if (m?.stop.command) { i.push('sys', `> ${m.stop.command}`); try { child.stdin!.write(`${m.stop.command}\n`); } catch { /* ignoré */ } }
  else killTree(child, false);
  const t1 = setTimeout(() => { i.push('sys', 'Arrêt propre trop long : SIGTERM'); killTree(child, false); }, m?.stop.command ? wait : 8000);
  const t2 = setTimeout(() => killTree(child, true), wait + 10_000);
  await exited;
  clearTimeout(t1); clearTimeout(t2);
}

export function sendInput(id: number, line: string): void {
  const c = live.get(id)?.child;
  if (!c || !isRunning(id)) throw new Error('l’instance n’est pas démarrée');
  c.stdin!.write(`${line.replace(/[\r\n]+/g, ' ')}\n`);
  inst(id).push('sys', `> ${line.slice(0, 500)}`);
}

export const state = (id: number) => {
  const i = live.get(id);
  const running = isRunning(id);
  return { running, pid: running ? i!.child!.pid ?? null : null, startedAt: running ? i!.startedAt : null };
};
export const getLogs = (id: number) => live.get(id)?.logs ?? [];
export function subscribe(id: number, onLog: (l: LogLine) => void, onState: () => void): () => void {
  const i = inst(id);
  i.bus.on('log', onLog); i.bus.on('state', onState);
  return () => { i.bus.off('log', onLog); i.bus.off('state', onState); };
}

export async function usage(id: number): Promise<{ ramBytes: number; cpuPercent: number } | null> {
  const child = live.get(id)?.child;
  if (!child?.pid || !isRunning(id)) return null;
  try {
    const stats = await pidusage(await pidtree(child.pid, { root: true }));
    let ram = 0, cpu = 0;
    for (const s of Object.values(stats)) { ram += s.memory; cpu += s.cpu; }
    return { ramBytes: ram, cpuPercent: Math.round(cpu * 10) / 10 };
  } catch { return null; }
}

export async function stopAllInstances(): Promise<void> {
  await Promise.all([...live.keys()].map((id) => stopInstance(id)));
}

/** Démarre les instances « démarrage automatique » et reprend les installations interrompues par un redémarrage du panel. */
export function bootInstances(): void {
  for (const r of all<InstanceRow>("SELECT * FROM module_instances WHERE state = 'installing'")) run("UPDATE module_instances SET state = 'failed', error = 'Installation interrompue par un redémarrage du panel : supprimez l’instance et recommencez' WHERE id = ?", r.id);
  for (const r of all<InstanceRow>("SELECT * FROM module_instances WHERE autostart = 1 AND state = 'ready'")) {
    try { startInstance(r); } catch (e) { inst(r.id).push('sys', `Démarrage automatique impossible : ${(e as Error).message}`); }
  }
}

// ---------------------------------------------------------------------------- modules installés --
/** Enregistre un module à partir d'un dossier contenant module.json (copie dans le dossier des modules). */
export async function registerModuleFromDir(dir: string, source: string): Promise<Manifest> {
  const raw = await fsp.readFile(path.join(dir, 'module.json'), 'utf8').catch(() => { throw new Error('module.json introuvable à la racine du module'); });
  let json: unknown;
  try { json = JSON.parse(raw); } catch { throw new Error('module.json n’est pas du JSON valide'); }
  const m = parseManifest(json);
  const dest = path.join(MODULES_DIR, m.id);
  await fsp.rm(dest, { recursive: true, force: true });
  // Copie sélective : pas de liens symboliques, taille plafonnée.
  let total = 0, count = 0;
  const copyDir = async (from: string, to: string) => {
    await fsp.mkdir(to, { recursive: true });
    for (const e of await fsp.readdir(from, { withFileTypes: true })) {
      if (e.isSymbolicLink() || e.name === '.git') continue;
      const a = path.join(from, e.name), b = path.join(to, e.name);
      if (e.isDirectory()) await copyDir(a, b);
      else if (e.isFile()) { const st = await fsp.stat(a); total += st.size; if (++count > 2000 || total > 100 * 1048576) throw new Error('module trop volumineux (2000 fichiers / 100 Mo maximum)'); await fsp.copyFile(a, b); }
    }
  };
  await copyDir(dir, dest);
  run('INSERT INTO modules (id, name, version, manifest, source, installed_at) VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, version=excluded.version, manifest=excluded.manifest, source=excluded.source, installed_at=excluded.installed_at',
    m.id, m.name, m.version, JSON.stringify(m), source.slice(0, 300), Date.now());
  return m;
}

/** Télécharge une archive (.zip / .tar.gz) depuis une adresse https, y cherche module.json (racine ou un sous-dossier) et installe le module. */
export async function installModuleFromUrl(url: string, sha256?: string): Promise<Manifest> {
  const tmp = await fsp.mkdtemp(path.join(DATA_DIR, 'module-dl-'));
  try {
    const res = await fetchChecked(url);
    const file = path.join(tmp, /\.zip(\?|$)/i.test(url) ? 'm.zip' : 'm.tar.gz');
    const hash = crypto.createHash('sha256');
    let size = 0;
    const src = Readable.fromWeb(res.body as never);
    src.on('data', (c: Buffer) => { size += c.length; hash.update(c); if (size > 100 * 1048576) src.destroy(new Error('archive trop volumineuse (100 Mo maximum)')); });
    await pipeline(src, fs.createWriteStream(file));
    if (sha256 && hash.digest('hex') !== sha256.toLowerCase()) throw new Error('somme SHA-256 incorrecte : archive rejetée');
    const out = path.join(tmp, 'x');
    await extractArchive(file, out);
    let root = out;
    if (!fs.existsSync(path.join(root, 'module.json'))) {
      const subs = (await fsp.readdir(out, { withFileTypes: true })).filter((e) => e.isDirectory());
      const hit = subs.find((e) => fs.existsSync(path.join(out, e.name, 'module.json')));
      if (!hit) throw new Error('module.json introuvable dans l’archive');
      root = path.join(out, hit.name);
    }
    return await registerModuleFromDir(root, url);
  } finally { await fsp.rm(tmp, { recursive: true, force: true }); }
}

export const safeInstanceDir = (name: string, id: number) => path.join(INSTANCES_DIR, `${id}-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'instance'}`);
