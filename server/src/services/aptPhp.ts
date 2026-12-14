import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { APT_PHP_ETC, APT_PHP_SOCK_DIR } from '../config.js';

/** Extensions proposées (même liste blanche que l'assistant root). */
export const PHP_EXTENSIONS = [
  'apcu', 'bcmath', 'bz2', 'curl', 'dba', 'enchant', 'gd', 'gmp', 'igbinary', 'imagick', 'imap', 'intl', 'ldap', 'mbstring',
  'memcached', 'mongodb', 'msgpack', 'mysql', 'odbc', 'opcache', 'pgsql', 'readline', 'redis', 'snmp', 'soap', 'sqlite3',
  'ssh2', 'tidy', 'xdebug', 'xml', 'xmlrpc', 'xsl', 'yaml', 'zip',
] as const;
/** Installées avec chaque version (extensions « de base » d'un site PHP courant). */
const DEFAULT_EXT = new Set(['cli', 'common', 'mysql', 'pgsql', 'sqlite3', 'curl', 'gd', 'mbstring', 'xml', 'zip', 'intl', 'bcmath', 'opcache', 'readline', 'soap', 'gmp']);

const CANDIDATE_VERSIONS = ['7.4', '8.0', '8.1', '8.2', '8.3', '8.4', '8.5', '8.6'];

const run = (cmd: string, args: string[]) =>
  new Promise<string>((resolve) => {
    execFile(cmd, args, { timeout: 30_000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } }, (_e, out) => resolve(String(out ?? '')));
  });

export const aptSocket = (minor: string) => path.join(APT_PHP_SOCK_DIR, `farboundpanel-${minor}.sock`);
export const aptPoolFile = (minor: string) => path.join(APT_PHP_ETC, minor, 'fpm', 'pool.d', 'farboundpanel.conf');

/** Branches installées par apt qui ont le pool du panel (fichier de pool lisible par tous : pas besoin d'être root). */
export function aptManagedMinors(): string[] {
  try {
    return fs.readdirSync(APT_PHP_ETC).filter((v) => /^\d+\.\d+$/.test(v) && fs.existsSync(aptPoolFile(v)));
  } catch {
    return [];
  }
}
export const isAptManaged = (minor: string) => fs.existsSync(aptPoolFile(minor));

interface Policy { installed: string | null; candidate: string | null }

/** Analyse la sortie de `apt-cache policy` (fonctionne sans root). */
export function parsePolicy(out: string): Map<string, Policy> {
  const res = new Map<string, Policy>();
  let cur: string | null = null;
  for (const line of out.split('\n')) {
    const head = /^(\S+):\s*$/.exec(line);
    if (head) { cur = head[1]!; res.set(cur, { installed: null, candidate: null }); continue; }
    if (!cur) continue;
    const inst = /^\s+Installed:\s+(\S+)/.exec(line);
    const cand = /^\s+Candidate:\s+(\S+)/.exec(line);
    if (inst) res.get(cur)!.installed = inst[1] === '(none)' ? null : inst[1]!;
    if (cand) res.get(cur)!.candidate = cand[1] === '(none)' ? null : cand[1]!;
  }
  return res;
}

export interface AptPhpVersion {
  minor: string;
  installed: boolean;
  version: string | null;
  candidate: string | null;
  upgradable: boolean;
  managed: boolean;
  extensions: { name: string; installed: boolean; available: boolean }[];
}

export async function overview(): Promise<{ versions: AptPhpVersion[]; os: { id: string; codename: string }; repo: { supported: boolean; added: boolean; url: string } }> {
  const os = readOs();
  const names = CANDIDATE_VERSIONS.map((v) => `php${v}-fpm`);
  const fpmPolicy = parsePolicy(await run('apt-cache', ['policy', ...names]));
  const versions: AptPhpVersion[] = [];
  for (const minor of CANDIDATE_VERSIONS) {
    const p = fpmPolicy.get(`php${minor}-fpm`);
    if (!p || (!p.installed && !p.candidate)) continue;
    const exts = PHP_EXTENSIONS.map((e) => `php${minor}-${e}`);
    const ext = parsePolicy(await run('apt-cache', ['policy', ...exts]));
    versions.push({
      minor,
      installed: !!p.installed,
      version: p.installed,
      candidate: p.candidate,
      upgradable: !!p.installed && !!p.candidate && p.installed !== p.candidate,
      managed: isAptManaged(minor),
      extensions: PHP_EXTENSIONS.map((name) => {
        const e = ext.get(`php${minor}-${name}`);
        return { name, installed: !!e?.installed, available: !!(e?.installed || e?.candidate) };
      }),
    });
  }
  return { versions, os, repo: repoState(os) };
}

function readOs(): { id: string; codename: string } {
  try {
    const t = fs.readFileSync('/etc/os-release', 'utf8');
    const get = (k: string) => new RegExp(`^${k}=("?)([^"\\n]*)\\1`, 'm').exec(t)?.[2] ?? '';
    return { id: get('ID'), codename: get('VERSION_CODENAME') };
  } catch {
    return { id: '', codename: '' };
  }
}

function repoState(os: { id: string; codename: string }) {
  const url = os.id === 'ubuntu' ? 'https://ppa.launchpadcontent.net/ondrej/php/ubuntu' : os.id === 'debian' ? 'https://packages.sury.org/php' : '';
  const added = fs.existsSync('/etc/apt/sources.list.d/farboundpanel-ondrej-php.sources');
  return { supported: !!url, added, url };
}

/** Le dépôt publie-t-il des paquets pour cette distribution ? (contrôle en lecture seule avant d'ajouter quoi que ce soit) */
export async function repoPublishes(): Promise<boolean> {
  const os = readOs();
  const { url } = repoState(os);
  if (!url || !/^[a-z]+$/.test(os.codename)) return false;
  try {
    const r = await fetch(`${url}/dists/${os.codename}/Release`, { method: 'HEAD', signal: AbortSignal.timeout(15_000) });
    return r.ok;
  } catch {
    return false;
  }
}

export const isDefaultExtension = (e: string) => DEFAULT_EXT.has(e);
