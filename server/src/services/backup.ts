import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { DATA_DIR, IS_WINDOWS } from '../config.js';
import { all, db, getSetting, one, setSetting } from '../db.js';
import { decrypt } from '../secrets.js';
import type { Site } from '../types.js';
import { nextRun, parseCron } from './cronExpr.js';
import { startImport, which } from './dbImport.js';
import { edition } from './edition.js';

/**
 * Sauvegardes : une archive .tar par sauvegarde (non compressée : ses éléments le sont déjà), contenant
 *   manifest.json · panel/panel.db + secret.key · sites/<domaine>.tar.gz · dumps/<serveur>__<base>.sql.gz
 * Les archives contiennent des secrets (clé de chiffrement, hachages) : dossier 0700, fichiers 0600.
 */
/** GNU tar sous Windows (Git Bash) prend « C: » pour un hôte distant : --force-local (inutile et inexistant ailleurs). */
const TAR_OPTS = IS_WINDOWS ? ['--force-local'] : [];
const tp = (p: string) => (IS_WINDOWS ? p.split(path.sep).join('/') : p);

export const BACKUP_DIR = path.join(DATA_DIR, 'backups');
export const NAME_RE = /^farboundpanel-\d{8}-\d{6}\.tar$/;

export interface BackupConfig { enabled: boolean; schedule: string; keep: number; panel: boolean; sites: 'all' | number[]; databases: 'all' | number[] }
export const DEFAULT_CONFIG: BackupConfig = { enabled: false, schedule: '0 3 * * *', keep: 7, panel: true, sites: 'all', databases: 'all' };

export interface BackupState { running: boolean; startedAt: number | null; step: string; ok: boolean | null; name: string | null; lines: string[] }
let state: BackupState = { running: false, startedAt: null, step: '', ok: null, name: null, lines: [] };
export const getState = (): BackupState => state;

export interface Manifest {
  version: 1; createdAt: number; panelVersion: string; panel: boolean;
  sites: { id: number; domain: string; type: string }[];
  databases: { id: number; server: string; engine: string; name: string; file: string }[];
  trigger: 'manual' | 'schedule';
}
export interface BackupInfo { name: string; size: number; createdAt: number; manifest: Manifest | null }

export function readConfig(): BackupConfig {
  try { return { ...DEFAULT_CONFIG, ...(JSON.parse(getSetting('backup.config', '{}')) as Partial<BackupConfig>) }; } catch { return { ...DEFAULT_CONFIG }; }
}
export function saveConfig(c: BackupConfig) {
  setSetting('backup.config', JSON.stringify(c));
  let next = '';
  try { if (c.enabled) next = String(nextRun(parseCron(c.schedule), Date.now()) ?? ''); } catch { /* cron invalide : refusé en amont */ }
  setSetting('backup.next', next);
}

/** `softCodes` : codes de sortie qui ne sont qu'un avertissement (tar : 1 = « fichier modifié pendant la lecture », l'archive est complète). */
function run(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; softCodes?: number[]; onWarn?: (msg: string) => void } = {}): Promise<string> {
  const { softCodes, onWarn, ...spawnOpts } = opts;
  return new Promise((resolve, reject) => {
    const c = spawn(cmd, args, { ...spawnOpts, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '', err = '';
    c.stdout.on('data', (d: Buffer) => { if (out.length < 1_000_000) out += d.toString(); });
    c.stderr.on('data', (d: Buffer) => { if (err.length < 20_000) err += d.toString(); });
    c.on('error', reject);
    c.on('close', (code) => (code === 0 ? resolve(out) : softCodes?.includes(code ?? -1) ? (onWarn?.(err.trim().split('\n').slice(-2).join(' | ')), resolve(out)) : reject(new Error(`${cmd} a échoué (code ${code}) : ${err.trim().split('\n').slice(-3).join(' | ')}`))));
  });
}

const stamp = () => { const d = new Date(), p = (n: number) => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`; };

async function dumpDatabase(d: { engine: string; host: string; port: number; admin_user: string; admin_password_enc: string; db: string }, file: string) {
  const pw = decrypt(d.admin_password_enc);
  let bin: string | null, args: string[];
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '', HOME: DATA_DIR };
  if (d.engine === 'postgres') {
    bin = await which(['pg_dump']); env.PGPASSWORD = pw;
    args = ['-h', d.host, '-p', String(d.port), '-U', d.admin_user, '--clean', '--if-exists', '--no-owner', '--no-privileges', d.db];
  } else {
    bin = await which(['mariadb-dump', 'mysqldump']); env.MYSQL_PWD = pw;
    args = ['--host', d.host, '--port', String(d.port), '--user', d.admin_user, '--single-transaction', '--routines', '--triggers', '--events', '--default-character-set=utf8mb4', d.db];
  }
  if (!bin) throw new Error(`Outil de sauvegarde introuvable (${d.engine === 'postgres' ? 'pg_dump' : 'mariadb-dump'}) : installez le client depuis Système → Serveurs`);
  const child = spawn(bin, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let err = '';
  child.stderr.on('data', (c: Buffer) => { if (err.length < 10_000) err += c.toString(); });
  const exit = new Promise<number>((r) => { child.on('error', () => r(127)); child.on('close', (c) => r(c ?? 1)); });
  await pipeline(child.stdout, createGzip(), fs.createWriteStream(file, { mode: 0o600 }));
  const code = await exit;
  if (code !== 0) throw new Error(`Dump de ${d.db} refusé (code ${code}) : ${err.trim().split('\n').slice(-2).join(' | ')}`);
}

export interface BackupOptions { panel: boolean; sites: 'all' | number[]; databases: 'all' | number[]; trigger: 'manual' | 'schedule' }

/** Lance une sauvegarde en arrière-plan. Une seule à la fois. */
export function startBackup(opts: BackupOptions, onDone?: (ok: boolean, summary: string) => void): void {
  if (state.running) throw new Error('Une sauvegarde est déjà en cours');
  const name = `farboundpanel-${stamp()}.tar`;
  state = { running: true, startedAt: Date.now(), step: 'Préparation', ok: null, name, lines: [] };
  const st = state;
  const log = (l: string) => { st.lines.push(l.slice(0, 400)); if (st.lines.length > 200) st.lines.shift(); };
  const tmp = path.join(BACKUP_DIR, `.tmp-${crypto.randomBytes(4).toString('hex')}`);

  void (async () => {
    try {
      await fsp.mkdir(BACKUP_DIR, { recursive: true, mode: 0o700 });
      await fsp.chmod(BACKUP_DIR, 0o700).catch(() => undefined);
      await fsp.mkdir(path.join(tmp, 'panel'), { recursive: true }); await fsp.mkdir(path.join(tmp, 'sites'), { recursive: true }); await fsp.mkdir(path.join(tmp, 'dumps'), { recursive: true });
      const manifest: Manifest = { version: 1, createdAt: Date.now(), panelVersion: edition().version, panel: opts.panel, sites: [], databases: [], trigger: opts.trigger };

      if (opts.panel) {
        st.step = 'Données du panel';
        // VACUUM INTO produit une copie cohérente de la base, même pendant que le panel écrit.
        db.exec(`VACUUM INTO '${path.join(tmp, 'panel', 'panel.db').replace(/'/g, "''")}'`);
        await fsp.copyFile(path.join(DATA_DIR, 'secret.key'), path.join(tmp, 'panel', 'secret.key')).catch(() => log('secret.key absent (clé fournie par PANEL_SECRET_KEY ?)'));
        log('✔ panel.db + clé secrète');
      }

      const sites = all<Site>('SELECT * FROM sites ORDER BY domain').filter((s) => opts.sites === 'all' || opts.sites.includes(s.id));
      for (const s of sites) {
        st.step = `Site ${s.domain}`;
        if (!fs.existsSync(s.root_dir)) { log(`⚠ ${s.domain} : dossier absent, ignoré`); continue; }
        await run('tar', [...TAR_OPTS, '-czf', tp(path.join(tmp, 'sites', `${s.domain}.tar.gz`)), '-C', tp(path.dirname(s.root_dir)), path.basename(s.root_dir)],
          { softCodes: [1], onWarn: (m) => log(`⚠ ${s.domain} : fichiers modifiés pendant la sauvegarde (site en cours d’utilisation) — ${m}`) });
        manifest.sites.push({ id: s.id, domain: s.domain, type: s.type });
        log(`✔ site ${s.domain}`);
      }

      const dbs = all<{ id: number; name: string; server: string; engine: string; host: string; port: number; admin_user: string; admin_password_enc: string }>(
        `SELECT d.id, d.name, s.name AS server, s.engine, s.host, s.port, s.admin_user, s.admin_password_enc
         FROM user_databases d JOIN db_servers s ON s.id = d.server_id ORDER BY d.id`).filter((d) => opts.databases === 'all' || opts.databases.includes(d.id));
      for (const d of dbs) {
        st.step = `Base ${d.name}`;
        const file = `${d.server}__${d.name}.sql.gz`.replace(/[^A-Za-z0-9_.-]/g, '_');
        try {
          await dumpDatabase({ engine: d.engine, host: d.host, port: d.port, admin_user: d.admin_user, admin_password_enc: d.admin_password_enc, db: d.name }, path.join(tmp, 'dumps', file));
          manifest.databases.push({ id: d.id, server: d.server, engine: d.engine, name: d.name, file });
          log(`✔ base ${d.name}`);
        } catch (e) { log(`✘ base ${d.name} : ${(e as Error).message}`); throw e; }
      }

      st.step = 'Assemblage de l’archive';
      await fsp.writeFile(path.join(tmp, 'manifest.json'), JSON.stringify(manifest, null, 2));
      const out = path.join(BACKUP_DIR, name);
      await run('tar', [...TAR_OPTS, '-cf', tp(out), '-C', tp(tmp), '.']);
      await fsp.chmod(out, 0o600);
      const size = (await fsp.stat(out)).size;
      await fsp.writeFile(`${out}.json`, JSON.stringify({ ...manifest, size }), { mode: 0o600 });
      log(`✔ ${name} (${(size / 1048576).toFixed(1)} Mo)`);

      st.step = 'Nettoyage des anciennes sauvegardes';
      const keep = readConfig().keep;
      const removed = await prune(keep);
      if (removed) log(`${removed} ancienne(s) sauvegarde(s) supprimée(s) (on garde les ${keep} dernières)`);
      st.ok = true;
      onDone?.(true, `${name} : ${manifest.sites.length} site(s), ${manifest.databases.length} base(s)${opts.panel ? ', panel' : ''}`);
    } catch (e) {
      st.ok = false; log(`✘ ${(e as Error).message}`);
      await fsp.rm(path.join(BACKUP_DIR, name), { force: true }).catch(() => undefined);
      onDone?.(false, (e as Error).message);
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
      st.step = 'Terminé'; st.running = false;
    }
  })();
}

export async function listBackups(): Promise<BackupInfo[]> {
  const files = (await fsp.readdir(BACKUP_DIR).catch(() => [] as string[])).filter((f) => NAME_RE.test(f));
  const out: BackupInfo[] = [];
  for (const name of files) {
    const st = await fsp.stat(path.join(BACKUP_DIR, name)).catch(() => null);
    if (!st) continue;
    let manifest: Manifest | null = null;
    try { manifest = JSON.parse(await fsp.readFile(path.join(BACKUP_DIR, `${name}.json`), 'utf8')) as Manifest; } catch { /* manifeste absent */ }
    out.push({ name, size: st.size, createdAt: manifest?.createdAt ?? st.mtimeMs, manifest });
  }
  return out.sort((a, b) => b.createdAt - a.createdAt);
}

async function prune(keep: number): Promise<number> {
  const list = await listBackups();
  let n = 0;
  for (const b of list.slice(Math.max(1, keep))) { await fsp.rm(path.join(BACKUP_DIR, b.name), { force: true }); await fsp.rm(path.join(BACKUP_DIR, `${b.name}.json`), { force: true }); n++; }
  return n;
}

export async function deleteBackup(name: string) {
  if (!NAME_RE.test(name)) throw new Error('Nom invalide');
  await fsp.rm(path.join(BACKUP_DIR, name), { force: true }); await fsp.rm(path.join(BACKUP_DIR, `${name}.json`), { force: true });
}

/** Restaure les fichiers d'un site (écrase les fichiers présents dans l'archive, n'efface pas les autres). */
export async function restoreSite(name: string, domain: string): Promise<void> {
  if (!NAME_RE.test(name) || !/^[a-z0-9.-]+$/.test(domain)) throw new Error('Paramètres invalides');
  const site = one<Site>('SELECT * FROM sites WHERE domain = ?', domain);
  if (!site) throw new Error(`Le site ${domain} n’existe plus dans le panel : recréez-le d’abord (même domaine), puis restaurez`);
  const archive = path.join(BACKUP_DIR, name);
  const a = spawn('tar', [...TAR_OPTS, '-xOf', tp(archive), `./sites/${domain}.tar.gz`], { stdio: ['ignore', 'pipe', 'pipe'] });
  const b = spawn('tar', [...TAR_OPTS, '-xzf', '-', '-C', tp(path.dirname(site.root_dir)), '--no-same-owner'], { stdio: ['pipe', 'ignore', 'pipe'] });
  let err = '';
  a.stderr.on('data', (c: Buffer) => { err += c.toString(); });
  b.stderr.on('data', (c: Buffer) => { err += c.toString(); });
  const exit = (c: import("node:child_process").ChildProcess) => new Promise<number>((r) => { c.on('error', () => r(127)); c.on('close', (code) => r(code ?? 1)); });
  const ea = exit(a), eb = exit(b);
  b.stdin.on('error', () => undefined);
  await pipeline(a.stdout, b.stdin).catch(() => undefined);
  if ((await ea) !== 0 || (await eb) !== 0) throw new Error(`Extraction échouée : ${err.trim().split('\n').slice(-2).join(' | ') || 'archive illisible'}`);
}

/** Restaure une base : le dump traverse le même circuit que l'import SQL (compte temporaire limité à la base). */
export async function restoreDatabase(name: string, databaseId: number, adminConn: (serverId: number) => import('./dbEngines.js').Conn): Promise<void> {
  if (!NAME_RE.test(name)) throw new Error('Nom invalide');
  const row = one<{ id: number; name: string; db_user: string; server_id: number; sname: string; engine: string; host: string; port: number; client_host: string }>(
    `SELECT d.id, d.name, d.db_user, d.server_id, s.name AS sname, s.engine, s.host, s.port, s.client_host FROM user_databases d JOIN db_servers s ON s.id = d.server_id WHERE d.id = ?`, databaseId);
  if (!row) throw new Error('Base introuvable dans le panel : recréez-la d’abord');
  const manifest = JSON.parse(await fsp.readFile(path.join(BACKUP_DIR, `${name}.json`), 'utf8')) as Manifest;
  const entry = manifest.databases.find((d) => d.name === row.name && d.server === row.sname);
  if (!entry) throw new Error('Cette sauvegarde ne contient pas cette base');
  const tmp = path.join(BACKUP_DIR, `.restore-${crypto.randomBytes(4).toString('hex')}.sql.gz`);
  const a = spawn('tar', [...TAR_OPTS, '-xOf', tp(path.join(BACKUP_DIR, name)), `./dumps/${entry.file}`], { stdio: ['ignore', 'pipe', 'pipe'] });
  const exit = new Promise<number>((r) => { a.on('error', () => r(127)); a.on('close', (c) => r(c ?? 1)); });
  await pipeline(a.stdout, fs.createWriteStream(tmp, { mode: 0o600 }));
  if ((await exit) !== 0) { await fsp.rm(tmp, { force: true }); throw new Error('Dump introuvable dans l’archive'); }
  startImport({ dbId: row.id, engine: row.engine as 'mariadb' | 'mysql' | 'postgres', host: row.host, port: row.port, db: row.name, owner: row.db_user, clientHost: row.client_host, admin: adminConn(row.server_id), file: tmp, continueOnError: false });
}

// ---------------------------------------------------------------- planification --

let timer: NodeJS.Timeout | null = null;
export function startBackupScheduler(onResult?: (ok: boolean, summary: string) => void) {
  if (timer) return;
  const tick = () => {
    const c = readConfig();
    if (!c.enabled || state.running) return;
    try {
      const spec = parseCron(c.schedule);
      let next = Number(getSetting('backup.next', '')) || 0;
      if (!next) { next = nextRun(spec, Date.now()) ?? 0; setSetting('backup.next', String(next)); return; }
      if (next > Date.now()) return;
      setSetting('backup.next', String(nextRun(spec, Date.now()) ?? 0));
      startBackup({ panel: c.panel, sites: c.sites, databases: c.databases, trigger: 'schedule' }, onResult);
    } catch { /* planification invalide : ignorée */ }
  };
  timer = setInterval(tick, 30_000); timer.unref();
}
export const nextScheduled = () => Number(getSetting('backup.next', '')) || null;
