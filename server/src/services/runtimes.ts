import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { NODE_DIST_URL, PHP_DIST_BASE, PHP_RELEASES_URL, RUNTIMES_DIR } from '../config.js';
import { aptManagedMinors } from './aptPhp.js';

const exec = promisify(execFile);
export type Kind = 'node' | 'php';

const MAX_DOWNLOAD = 400 * 1024 * 1024;
const UA = 'farbound-panel/0.1';

// ---------- versions ----------

export const isVersion = (v: string) => /^\d+\.\d+\.\d+$/.test(v);
const parts = (v: string) => v.replace(/^v/, '').split('.').map(Number);
export function cmpVersion(a: string, b: string): number {
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}
export const majorOf = (v: string) => parts(v)[0]!;
export const minorOf = (v: string) => parts(v).slice(0, 2).join('.');

// ---------- réseau ----------

async function fetchOk(url: string): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20_000) });
  } catch (e) {
    throw new Error(`Impossible de joindre ${new URL(url).host} : ${(e as Error).message}`);
  }
  if (!res.ok) throw new Error(`${new URL(url).host} a répondu ${res.status}`);
  return res;
}

const cache = new Map<string, { at: number; data: unknown }>();
async function cachedJson<T>(key: string, url: string, force: boolean): Promise<T> {
  const hit = cache.get(key);
  if (hit && !force && Date.now() - hit.at < 3600_000) return hit.data as T;
  const data = (await (await fetchOk(url)).json()) as T;
  cache.set(key, { at: Date.now(), data });
  return data;
}
export const lastCheck = () => Math.max(0, ...[...cache.values()].map((c) => c.at));

// ---------- plateforme ----------

function nodePlatform(): { key: string; file: string; ext: string } | null {
  const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x64' : null;
  if (!arch) return null;
  if (process.platform === 'linux') return { key: `linux-${arch}`, file: `linux-${arch}`, ext: 'tar.xz' };
  if (process.platform === 'darwin') return { key: `osx-${arch}-tar`, file: `darwin-${arch}`, ext: 'tar.gz' };
  if (process.platform === 'win32' && arch === 'x64') return { key: 'win-x64-zip', file: 'win-x64', ext: 'zip' };
  return null;
}
export const phpSupported = () => process.platform === 'linux' && (process.arch === 'x64' || process.arch === 'arm64');
const phpArch = () => (process.arch === 'arm64' ? 'aarch64' : 'x86_64');

// ---------- inventaire local ----------

/** « compiled » : PHP compilé sur ce serveur par le panel (extensions au choix), en plus des trois paquets téléchargeables. */
export type Flavor = 'minimal' | 'common' | 'bulk' | 'compiled';
export const FLAVORS: Flavor[] = ['minimal', 'common', 'bulk', 'compiled'];
export const isFlavor = (f: unknown): f is Flavor => FLAVORS.includes(f as Flavor);
const flavorUrl = (f: Flavor) => `${PHP_DIST_BASE}/${f}`;

export interface Installed {
  kind: Kind;
  version: string;
  dir: string;
  installedAt: number;
  flavor: Flavor;
}

const kindDir = (k: Kind) => path.join(RUNTIMES_DIR, k);

export function listInstalled(kind: Kind): Installed[] {
  const out: Installed[] = [];
  let names: string[] = [];
  try {
    names = fs.readdirSync(kindDir(kind));
  } catch {
    return out;
  }
  for (const v of names) {
    if (!isVersion(v)) continue;
    const dir = path.join(kindDir(kind), v);
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')) as { installedAt: number; flavor?: string };
      out.push({ kind, version: v, dir, installedAt: meta.installedAt, flavor: isFlavor(meta.flavor) ? meta.flavor : 'common' });
    } catch {
      /* installation incomplète : ignorée */
    }
  }
  return out.sort((a, b) => cmpVersion(b.version, a.version));
}

export const isInstalled = (kind: Kind, version: string) => listInstalled(kind).some((i) => i.version === version);

/** Dossier à ajouter au PATH d'un site Node.js pour utiliser cette version. */
export function nodeBinDir(version: string): string | null {
  const i = listInstalled('node').find((x) => x.version === version);
  if (!i) return null;
  return process.platform === 'win32' ? i.dir : path.join(i.dir, 'bin');
}

/** Version PHP installée la plus récente pour une branche (ex. « 8.3 »). */
export function phpForMinor(minor: string): Installed | undefined {
  return listInstalled('php').find((i) => minorOf(i.version) === minor);
}
/** Branches utilisables par un site : builds statiques du panel + PHP installé par apt (module Système). */
export const phpInstalledMinors = () =>
  [...new Set([...listInstalled('php').map((i) => minorOf(i.version)), ...aptManagedMinors()])].sort((a, b) => cmpVersion(b, a));

// ---------- index amont ----------

interface NodeRelease {
  version: string;
  date: string;
  files: string[];
  lts: string | false;
  security: boolean;
}

async function nodeIndex(force = false): Promise<NodeRelease[]> {
  const raw = await cachedJson<NodeRelease[]>('node', `${NODE_DIST_URL}/index.json`, force);
  return raw.map((r) => ({ ...r, version: r.version.replace(/^v/, '') }));
}

interface PhpUpstream { minor: string; version: string; security: boolean }

export async function phpUpstream(force = false): Promise<PhpUpstream[]> {
  const raw = await cachedJson<Record<string, Record<string, { version: string; tags?: string[] }>>>('phpup', PHP_RELEASES_URL, force);
  const out: PhpUpstream[] = [];
  for (const branches of Object.values(raw)) {
    for (const [minor, r] of Object.entries(branches)) out.push({ minor, version: r.version, security: !!r.tags?.includes('security') });
  }
  return out;
}

/** Versions PHP dont un build statique (cli + fpm) existe pour cette machine. */
export async function phpBuilds(force = false, flavor: Flavor = 'common'): Promise<string[]> {
  const listing = await cachedJson<{ name: string; is_dir: boolean }[]>(`phpbuilds-${flavor}`, `${flavorUrl(flavor)}/?format=json`, force);
  const arch = phpArch();
  const cli = new Set<string>();
  const fpm = new Set<string>();
  for (const f of listing) {
    const m = /^php-(\d+\.\d+\.\d+)-(cli|fpm)-linux-([a-z0-9_]+)\.tar\.gz$/.exec(f.name);
    if (!m || m[3] !== arch) continue;
    (m[2] === 'cli' ? cli : fpm).add(m[1]!);
  }
  return [...cli].filter((v) => fpm.has(v)).sort((a, b) => cmpVersion(b, a));
}

// ---------- vue d'ensemble + détection des mises à jour ----------

export interface Usage {
  nodeSites: Map<string, number>;
  phpSites: Map<string, number>;
}

export async function overview(usage: Usage, force = false) {
  const nodeErr: string[] = [];
  const phpErr: string[] = [];

  // Node.js
  let nodeData: unknown = null;
  try {
    const idx = await nodeIndex(force);
    const plat = nodePlatform();
    const usable = idx.filter((r) => plat && r.files.includes(plat.key));
    const byMajor = new Map<number, NodeRelease[]>();
    for (const r of usable) (byMajor.get(majorOf(r.version)) ?? byMajor.set(majorOf(r.version), []).get(majorOf(r.version))!).push(r);
    const installed = listInstalled('node');
    const available = [...byMajor.entries()]
      .sort((a, b) => b[0] - a[0])
      .slice(0, 8)
      .map(([major, rels]) => {
        const latest = rels.reduce((a, b) => (cmpVersion(b.version, a.version) > 0 ? b : a));
        return { major, version: latest.version, date: latest.date, lts: rels.find((r) => r.lts)?.lts || false, installed: installed.some((i) => i.version === latest.version) };
      });
    const latestLts = usable.filter((r) => r.lts).reduce<NodeRelease | null>((a, b) => (!a || cmpVersion(b.version, a.version) > 0 ? b : a), null);
    nodeData = {
      supported: !!plat,
      installed: installed.map((i) => {
        const newer = (byMajor.get(majorOf(i.version)) ?? []).filter((r) => cmpVersion(r.version, i.version) > 0);
        const top = newer.reduce<NodeRelease | null>((a, b) => (!a || cmpVersion(b.version, a.version) > 0 ? b : a), null);
        const lts = (byMajor.get(majorOf(i.version)) ?? []).find((r) => r.lts)?.lts || false;
        return {
          version: i.version, major: majorOf(i.version), lts, installedAt: i.installedAt,
          sites: usage.nodeSites.get(i.version) ?? 0,
          update: top ? { version: top.version, security: newer.some((r) => r.security) } : null,
        };
      }),
      available,
      latestLts: latestLts?.version ?? null,
      latestCurrent: usable[0]?.version ?? null,
    };
  } catch (e) {
    nodeErr.push((e as Error).message);
  }

  // PHP
  let phpData: unknown = null;
  if (!phpSupported()) {
    phpData = { supported: false, installed: [], available: [], branches: [] };
  } else {
    try {
      const [builds, upstream] = await Promise.all([phpBuilds(force), phpUpstream(force).catch(() => [] as PhpUpstream[])]);
      const installed = listInstalled('php');
      const latestByMinor = new Map<string, string>();
      for (const v of builds) if (!latestByMinor.has(minorOf(v))) latestByMinor.set(minorOf(v), v);
      const up = new Map(upstream.map((u) => [u.minor, u]));
      phpData = {
        supported: true,
        installed: installed.map((i) => {
          const minor = minorOf(i.version);
          const best = latestByMinor.get(minor);
          const u = up.get(minor);
          return {
            version: i.version, minor, flavor: i.flavor, installedAt: i.installedAt, sites: usage.phpSites.get(minor) ?? 0,
            update: best && cmpVersion(best, i.version) > 0 ? { version: best, security: !!u?.security } : null,
            // Branche absente de php.net/releases/active : plus supportée.
            eol: upstream.length > 0 && !u,
            upstream: u?.version ?? null,
          };
        }),
        available: [...latestByMinor.entries()]
          .sort((a, b) => cmpVersion(b[1], a[1]))
          .slice(0, 8)
          .map(([minor, version]) => ({ minor, version, installed: installed.some((i) => i.version === version), upstream: up.get(minor)?.version ?? null, eol: upstream.length > 0 && !up.has(minor) })),
      };
    } catch (e) {
      phpErr.push((e as Error).message);
    }
  }

  return { checkedAt: lastCheck(), node: nodeData, php: phpData, errors: { node: nodeErr[0] ?? null, php: phpErr[0] ?? null } };
}

// ---------- installation ----------

export interface Job {
  id: string;
  kind: Kind;
  version: string;
  state: 'running' | 'done' | 'error';
  step: string;
  pct: number;
  error?: string;
  note?: string;
  startedAt: number;
  flavor?: Flavor;
  replace?: boolean;
}
const jobs = new Map<string, Job>();
export const listJobs = () => [...jobs.values()].sort((a, b) => b.startedAt - a.startedAt).slice(0, 20);

async function download(url: string, dest: string, onPct: (p: number) => void): Promise<string> {
  const res = await fetchOk(url);
  if (!res.body) throw new Error('Réponse vide');
  const total = Number(res.headers.get('content-length') ?? 0);
  if (total > MAX_DOWNLOAD) throw new Error('Fichier trop volumineux');
  const hash = crypto.createHash('sha256');
  let seen = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      seen += chunk.length;
      if (seen > MAX_DOWNLOAD) return cb(new Error('Fichier trop volumineux'));
      hash.update(chunk);
      if (total) onPct(seen / total);
      cb(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(res.body as never), counter, fs.createWriteStream(dest));
  return hash.digest('hex');
}

function tarBin(): string {
  // Sous Windows, « tar » du PATH peut être GNU tar (Git) qui ne lit pas les .zip : on force bsdtar.
  return process.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
}

async function extract(file: string, outDir: string, strip: boolean) {
  await fsp.mkdir(outDir, { recursive: true });
  const args = ['-xf', file, '-C', outDir];
  if (strip) args.push('--strip-components=1');
  await exec(tarBin(), args, { maxBuffer: 10 * 1024 * 1024 });
}

async function findFile(dir: string, name: string): Promise<string | null> {
  for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isFile() && e.name === name) return p;
    if (e.isDirectory()) {
      const r = await findFile(p, name);
      if (r) return r;
    }
  }
  return null;
}

async function installNode(job: Job, tmp: string, dest: string) {
  const plat = nodePlatform();
  if (!plat) throw new Error('Plateforme non supportée pour Node.js');
  const idx = await nodeIndex();
  const rel = idx.find((r) => r.version === job.version);
  if (!rel || !rel.files.includes(plat.key)) throw new Error(`Node.js ${job.version} introuvable pour cette plateforme`);
  const name = `node-v${job.version}-${plat.file}.${plat.ext}`;
  const base = `${NODE_DIST_URL}/v${job.version}`;

  job.step = 'Récupération de la somme de contrôle';
  const sums = await (await fetchOk(`${base}/SHASUMS256.txt`)).text();
  const expected = sums.split('\n').map((l) => l.trim().split(/\s+/)).find((p) => p[1] === name)?.[0];
  if (!expected) throw new Error('Somme de contrôle introuvable');

  job.step = 'Téléchargement';
  const file = path.join(tmp, name);
  const actual = await download(`${base}/${name}`, file, (p) => (job.pct = Math.round(p * 80)));
  if (actual !== expected) throw new Error('Somme de contrôle SHA-256 invalide : fichier rejeté');

  job.step = 'Extraction';
  job.pct = 85;
  await extract(file, path.join(tmp, 'out'), true);
  const nodeFile = process.platform === 'win32' ? 'node.exe' : path.join('bin', 'node');
  await fsp.access(path.join(tmp, 'out', nodeFile));
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  await fsp.rename(path.join(tmp, 'out'), dest);
  await fsp.writeFile(path.join(dest, 'meta.json'), JSON.stringify({ installedAt: Date.now(), sha256: actual, source: `${base}/${name}` }));
}

async function installPhp(job: Job, tmp: string, dest: string) {
  if (!phpSupported()) throw new Error('PHP géré par le panel : Linux x86_64 / aarch64 uniquement');
  const flavor = job.flavor ?? 'common';
  if (!(await phpBuilds(false, flavor)).includes(job.version)) throw new Error(`Aucun build PHP ${job.version} (paquet « ${flavor} ») disponible`);
  const hashes: Record<string, string> = {};
  const bin = path.join(tmp, 'out', 'bin');
  await fsp.mkdir(bin, { recursive: true });
  let i = 0;
  for (const part of ['cli', 'fpm'] as const) {
    const name = `php-${job.version}-${part}-linux-${phpArch()}.tar.gz`;
    job.step = `Téléchargement (${part})`;
    const file = path.join(tmp, name);
    // Le dépôt ne publie pas de somme de contrôle : on enregistre le SHA-256 reçu (HTTPS uniquement).
    hashes[part] = await download(`${flavorUrl(flavor)}/${name}`, file, (p) => (job.pct = Math.round((i + p) * 40)));
    i++;
    job.step = `Extraction (${part})`;
    const x = path.join(tmp, `x-${part}`);
    await extract(file, x, false);
    const wanted = part === 'cli' ? 'php' : 'php-fpm';
    const found = await findFile(x, wanted);
    if (!found) throw new Error(`Binaire ${wanted} absent de l’archive`);
    await fsp.copyFile(found, path.join(bin, wanted));
    await fsp.chmod(path.join(bin, wanted), 0o755);
  }
  job.pct = 90;
  await exec(path.join(bin, 'php'), ['-v']).catch(() => {
    throw new Error('Le binaire PHP téléchargé ne s’exécute pas sur cette machine');
  });
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  // Changement de paquet d'une version déjà installée : l'ancien dossier n'est retiré qu'une fois le nouveau prêt.
  if (job.replace) await fsp.rm(dest, { recursive: true, force: true });
  await fsp.rename(path.join(tmp, 'out'), dest);
  await fsp.writeFile(path.join(dest, 'meta.json'), JSON.stringify({ installedAt: Date.now(), sha256: hashes, source: flavorUrl(flavor), flavor }));
}

/** Lance une installation en arrière-plan ; `onDone` est appelé après un succès. */
export function startInstall(kind: Kind, version: string, onDone?: () => Promise<void>, opts: { flavor?: Flavor; replace?: boolean } = {}): Job {
  if (!isVersion(version)) throw new Error('Version invalide');
  const running = [...jobs.values()].find((j) => j.kind === kind && j.version === version && j.state === 'running');
  if (running) return running;
  if (isInstalled(kind, version) && !opts.replace) throw new Error('Déjà installée');
  if (opts.replace && !isInstalled(kind, version)) throw new Error('Version non installée');

  const job: Job = { id: crypto.randomUUID(), kind, version, state: 'running', step: 'Préparation', pct: 0, startedAt: Date.now(), flavor: kind === 'php' ? (opts.flavor ?? 'common') : undefined, replace: !!opts.replace };
  jobs.set(job.id, job);
  for (const old of [...jobs.values()].sort((a, b) => b.startedAt - a.startedAt).slice(20)) jobs.delete(old.id);

  const tmp = path.join(RUNTIMES_DIR, '.tmp', job.id);
  const dest = path.join(kindDir(kind), version);
  void (async () => {
    try {
      await fsp.mkdir(tmp, { recursive: true });
      if (kind === 'node') await installNode(job, tmp, dest);
      else await installPhp(job, tmp, dest);
      job.pct = 100;
      job.step = 'Terminé';
      job.state = 'done';
      try {
        await onDone?.();
      } catch (e) {
        job.note = `Installée, mais l’étape suivante a échoué : ${(e as Error).message}`;
      }
    } catch (e) {
      job.state = 'error';
      job.error = (e as Error).message;
      if (!opts.replace) await fsp.rm(dest, { recursive: true, force: true }).catch(() => {});
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  })();
  return job;
}

export async function uninstall(kind: Kind, version: string): Promise<void> {
  if (!isVersion(version)) throw new Error('Version invalide');
  const dir = path.join(kindDir(kind), version);
  if (path.dirname(dir) !== kindDir(kind) || !fs.existsSync(dir)) throw new Error('Version non installée');
  await fsp.rm(dir, { recursive: true, force: true });
}

/** Installe un PHP compilé par le panel (static-php-cli) comme n'importe quelle autre version ; remplace la même version si elle existe. */
export async function installCompiled(version: string, phpBin: string, fpmBin: string, info: { extensions: string[]; sourceSha256: string }): Promise<void> {
  if (!isVersion(version)) throw new Error('Version invalide');
  const tmp = path.join(RUNTIMES_DIR, '.tmp', `compile-${crypto.randomUUID()}`);
  const bin = path.join(tmp, 'bin');
  await fsp.mkdir(bin, { recursive: true });
  try {
    for (const [src, name] of [[phpBin, 'php'], [fpmBin, 'php-fpm']] as const) {
      if (!fs.existsSync(src)) throw new Error(`Binaire compilé introuvable : ${name}`);
      await fsp.copyFile(src, path.join(bin, name));
      await fsp.chmod(path.join(bin, name), 0o755);
    }
    const out = await exec(path.join(bin, 'php'), ['-v']).catch(() => { throw new Error('Le PHP compilé ne s’exécute pas sur cette machine'); });
    if (!out.stdout.includes(version)) throw new Error(`Le binaire compilé annonce une autre version que ${version}`);
    const dest = path.join(kindDir('php'), version);
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.rm(dest, { recursive: true, force: true });
    await fsp.rename(tmp, dest);
    await fsp.writeFile(path.join(dest, 'meta.json'), JSON.stringify({ installedAt: Date.now(), flavor: 'compiled', extensions: info.extensions, source: 'compilé depuis php.net', sourceSha256: info.sourceSha256 }));
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Attend la fin d'un job (utile pour les mises à jour enchaînées). */
export async function waitJob(job: Job): Promise<void> {
  while (job.state === 'running') await new Promise((r) => setTimeout(r, 300));
  if (job.state === 'error') throw new Error(job.error);
}

export function refreshAll(): Promise<unknown> {
  cache.clear();
  return Promise.allSettled([nodeIndex(true), phpUpstream(true), phpSupported() ? phpBuilds(true) : null]);
}
