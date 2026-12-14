import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DATA_DIR, IS_WINDOWS } from '../config.js';
import { diskFree } from './system.js';
import { installCompiled } from './runtimes.js';

/**
 * Compilation de PHP depuis les sources avec static-php-cli (spc) : n'importe quelle version publiée sur php.net, avec les extensions choisies.
 * L'archive des sources est téléchargée puis vérifiée contre la somme SHA-256 publiée par php.net AVANT toute compilation.
 * Les outils (paquets système, spc, toolchain musl) sont préparés une fois par l'assistant root (« Système → Serveurs → Outils de compilation ») ;
 * la compilation elle-même tourne sous l'utilisateur du panel, sans privilège.
 */
export const BUILD_DIR = path.join(DATA_DIR, 'build');
export const SPC_BIN = process.env.SPC_BIN ?? '/usr/local/lib/farboundpanel/spc';
export const buildReady = () => !IS_WINDOWS && fs.existsSync(path.join(BUILD_DIR, '.buildtools-ok')) && fs.existsSync(SPC_BIN);

/** Extensions proposées (noms static-php-cli). Les paquets minimal / standard / complet servent de préréglages. */
export const EXT_CATALOG: Record<string, string> = {
  apcu: 'Cache mémoire', bcmath: 'Calcul décimal', bz2: 'Compression bzip2', calendar: 'Calendriers', ctype: 'Tests de caractères', curl: 'Requêtes HTTP',
  dba: 'Bases clé/valeur', dom: 'XML / HTML (DOM)', exif: 'Métadonnées des photos', fileinfo: 'Type des fichiers', filter: 'Validation de données', ftp: 'Client FTP',
  gd: 'Images (GD)', gmp: 'Grands nombres', iconv: 'Jeux de caractères', igbinary: 'Sérialisation binaire', imagick: 'ImageMagick', imap: 'Boîtes IMAP', intl: 'Internationalisation',
  ldap: 'Annuaires LDAP', mbregex: 'Regex multi-octets', mbstring: 'Texte multi-octets', mongodb: 'Client MongoDB', mysqli: 'MySQL (mysqli — WordPress)', mysqlnd: 'Pilote MySQL natif',
  opcache: 'Accélérateur de code', openssl: 'Chiffrement / HTTPS', pcntl: 'Processus', pdo: 'PDO', pdo_mysql: 'PDO MySQL', pdo_pgsql: 'PDO PostgreSQL', pdo_sqlite: 'PDO SQLite',
  pgsql: 'PostgreSQL', phar: 'Archives PHP (Composer)', posix: 'POSIX', readline: 'Ligne de commande', redis: 'Client Redis', session: 'Sessions', shmop: 'Mémoire partagée',
  simplexml: 'XML simplifié', soap: 'SOAP', sockets: 'Sockets', sodium: 'Cryptographie moderne', sqlite3: 'SQLite', sysvmsg: 'IPC System V', sysvsem: 'IPC System V', sysvshm: 'IPC System V',
  tokenizer: 'Analyse du code PHP', xml: 'XML', xmlreader: 'Lecture XML', xmlwriter: 'Écriture XML', xsl: 'XSLT', yaml: 'YAML', zip: 'Archives zip', zlib: 'Compression gzip',
  memcached: 'Client Memcached', gettext: 'Traductions', libxml: 'libxml', ffi: 'Appels de fonctions C',
};
const EXT_OK = /^[a-z0-9_]{2,30}$/;

export interface BuildState { running: boolean; version: string | null; extensions: string[]; startedAt: number | null; step: string; ok: boolean | null; lines: string[] }
let state: BuildState = { running: false, version: null, extensions: [], startedAt: null, step: '', ok: null, lines: [] };
export const getBuildState = (): BuildState => state;

/** Somme SHA-256 de l'archive .tar.xz d'une version, telle que publiée par php.net (null si la version n'existe pas). */
export async function phpNetSha256(version: string): Promise<string | null> {
  const res = await fetch(`https://www.php.net/releases/index.php?json&version=${encodeURIComponent(version)}`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) return null;
  const j = (await res.json()) as { source?: { filename: string; sha256?: string }[]; version?: string };
  if (j.version && j.version !== version) return null;
  return j.source?.find((s) => s.filename === `php-${version}.tar.xz`)?.sha256 ?? null;
}

function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

/** Swap total (octets), lu dans /proc/meminfo. */
function swapBytes(): number {
  try { const m = /^SwapTotal:\s+(\d+) kB/m.exec(fs.readFileSync('/proc/meminfo', 'utf8')); return m ? Number(m[1]) * 1024 : 0; } catch { return 0; }
}

/** Extensions sorties du cœur de PHP (passées en PECL) : leur source n'existe plus dans php-src à partir de cette version. */
const REMOVED_FROM_CORE: Record<string, [number, number]> = { imap: [8, 4], pspell: [8, 4], oci8: [8, 4], interbase: [8, 0] };
export function droppedForVersion(version: string, exts: string[]): string[] {
  const [maj = 0, min = 0] = version.split('.').map(Number);
  return exts.filter((e) => { const r = REMOVED_FROM_CORE[e]; return r && (maj > r[0] || (maj === r[0] && min >= r[1])); });
}

export const validVersion = (v: string) => /^\d+\.\d+\.\d+$/.test(v);

/** Valide les extensions demandées ; retourne la liste nettoyée ou lève une erreur lisible. */
export function cleanExtensions(list: string[]): string[] {
  const out = [...new Set(list.map((e) => e.trim().toLowerCase()).filter(Boolean))];
  if (out.length === 0) throw new Error('Choisissez au moins une extension');
  if (out.length > 80) throw new Error('Trop d’extensions');
  for (const e of out) if (!EXT_OK.test(e)) throw new Error(`Nom d’extension invalide : ${e.slice(0, 30)}`);
  return out;
}

export async function startBuild(version: string, extensions: string[], onDone?: (ok: boolean) => Promise<void>): Promise<void> {
  if (IS_WINDOWS) throw new Error('La compilation de PHP n’est disponible que sous Linux');
  if (state.running) throw new Error('Une compilation est déjà en cours');
  if (!buildReady()) throw new Error('Les outils de compilation ne sont pas installés : Système → Serveurs → Outils de compilation');
  if (!validVersion(version)) throw new Error('Version invalide (exemple : 8.5.12)');
  const requested = cleanExtensions(extensions);
  const dropped = droppedForVersion(version, requested);
  const exts = requested.filter((e) => !dropped.includes(e));
  if (exts.length === 0) throw new Error('Choisissez au moins une extension disponible pour cette version de PHP');
  // Compiler PHP demande de la mémoire : en dessous de ~1,5 Go (RAM + swap), le noyau risque de tuer la compilation, voire d'autres services.
  const memSwap = os.totalmem() + swapBytes();
  if (memSwap < 1.5 * 1024 ** 3) throw new Error(`Mémoire insuffisante pour compiler (${(memSwap / 1024 ** 3).toFixed(1)} Go de RAM + swap, 1,5 Go nécessaires) : ajoutez du swap (fallocate -l 1G /swapfile && mkswap /swapfile && swapon /swapfile) puis réessayez`);
  const free = (await diskFree(BUILD_DIR)).free;
  if (free < 6 * 1024 ** 3) throw new Error(`Espace disque insuffisant : ${(free / 1024 ** 3).toFixed(1)} Go libres, 6 Go nécessaires pour compiler`);
  const expected = await phpNetSha256(version).catch(() => null);
  if (!expected) throw new Error(`La version ${version} est introuvable sur php.net (ou php.net est injoignable)`);

  // Verrou entre processus : deux compilations dans le même dossier se détruiraient mutuellement (nettoyage de `source/`).
  const lock = path.join(BUILD_DIR, '.build.lock');
  let other = 0;
  try { other = Number(fs.readFileSync(lock, 'utf8')); } catch { /* pas de verrou */ }
  if (other && other !== process.pid) {
    let alive = true;
    try { process.kill(other, 0); } catch (e) { alive = (e as NodeJS.ErrnoException).code === 'EPERM'; }   // ESRCH : le processus n'existe plus (verrou périmé)
    if (alive) throw new Error(`Une compilation est déjà en cours (processus ${other})`);
  }
  fs.writeFileSync(lock, String(process.pid));

  const st: BuildState = { running: true, version, extensions: exts, startedAt: Date.now(), step: 'Préparation', ok: null, lines: [] };
  state = st;
  const log = (l: string) => { const t = l.replace(/\x1b\[[0-9;]*m/g, '').trimEnd(); if (t) { st.lines.push(t.slice(0, 500)); if (st.lines.length > 400) st.lines.shift(); } };
  const env: NodeJS.ProcessEnv = { PATH: `/usr/local/musl/bin:${process.env.PATH ?? ''}`, HOME: BUILD_DIR, LANG: 'C.UTF-8' };

  const spc = (args: string[], label: string) => new Promise<void>((resolve, reject) => {
    st.step = label;
    log(`$ spc ${args.join(' ')}`);
    const child = spawn('nice', ['-n', '15', SPC_BIN, ...args, '-n', '--no-ansi'], { cwd: BUILD_DIR, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '';
    const feed = (d: Buffer) => { buf += d.toString(); const p = buf.split(/\r?\n/); buf = p.pop() ?? ''; p.forEach(log); };
    child.stdout.on('data', feed); child.stderr.on('data', feed);
    const t = setTimeout(() => { log('Délai de 3 heures dépassé : arrêt.'); try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { /* déjà arrêté */ } }, 3 * 3600_000);
    child.on('error', (e) => { clearTimeout(t); reject(e); });
    child.on('close', (code) => { clearTimeout(t); if (buf) log(buf); code === 0 ? resolve() : reject(new Error(`${label} : échec (code ${code}) — voir le journal ci-dessus`)); });
  });

  void (async () => {
    let ok = false;
    try {
      const minor = version.split('.').slice(0, 2).join('.');
      if (dropped.length) log(`Extensions retirées automatiquement (absentes du cœur de PHP ${version}) : ${dropped.join(', ')}`);
      log(`Compilation de PHP ${version} avec : ${exts.join(', ')}`);
      // 0. Départ propre : les restes d'une compilation interrompue (sources partiellement extraites) font échouer spc (« main.c introuvable »).
      for (const d of ['source', 'buildroot']) await fsp.rm(path.join(BUILD_DIR, d), { recursive: true, force: true });
      // 1. Sources : adresse fixe de php.net pour la version exacte demandée (spc sait aussi télécharger les bibliothèques nécessaires).
      await spc(['download', `--for-extensions=${exts.join(',')}`, `--with-php=${minor}`, '-U', `php-src:https://www.php.net/distributions/php-${version}.tar.xz`, '--prefer-pre-built', '-R', '3'], 'Téléchargement des sources');
      // 1b. SQLite : la bibliothèque précompilée de spc est parfois livrée sans SQLITE_ENABLE_COLUMN_METADATA (le contrôle final de spc échoue) :
      // on la remplace par les sources, que spc compile avec les bons réglages.
      if (exts.some((e) => e === 'sqlite3' || e === 'pdo_sqlite')) {
        const lockFile = path.join(BUILD_DIR, 'downloads', '.lock.json');
        try {
          const lock = JSON.parse(await fsp.readFile(lockFile, 'utf8')) as Record<string, { filename?: string }>;
          for (const [k, v] of Object.entries(lock)) {
            if (!k.startsWith('sqlite')) continue;
            if (v.filename) await fsp.rm(path.join(BUILD_DIR, 'downloads', v.filename), { force: true });
            delete lock[k];
          }
          await fsp.writeFile(lockFile, JSON.stringify(lock));
          await spc(['download', '--for-libs=sqlite'], 'Téléchargement de SQLite (sources)');
        } catch (e) { log(`SQLite : remplacement impossible (${(e as Error).message}), on continue avec la version précompilée`); }
      }
      // 2. Vérification d'intégrité : la somme calculée doit être celle que php.net publie. Sinon, rien n'est compilé.
      st.step = 'Vérification SHA-256';
      const tar = path.join(BUILD_DIR, 'downloads', `php-${version}.tar.xz`);
      if (!fs.existsSync(tar)) throw new Error('Archive des sources introuvable après le téléchargement');
      const actual = await sha256File(tar);
      if (actual !== expected) { await fsp.rm(tar, { force: true }); throw new Error(`SOMME SHA-256 INCORRECTE : attendu ${expected}, obtenu ${actual}. Sources rejetées, rien n'a été compilé.`); }
      log(`✔ SHA-256 des sources conforme à php.net (${actual})`);
      // 3. Compilation (cli + fpm) — la partie longue.
      // Pas d'option --with-clean : spc gère lui-même l'extraction ; le dossier de travail est nettoyé à la fin (réussite ou échec).
      await spc(['build', exts.join(','), '--build-cli', '--build-fpm'], 'Compilation (plusieurs minutes)');
      // 4. Installation dans les versions du panel.
      st.step = 'Installation';
      const bin = path.join(BUILD_DIR, 'buildroot', 'bin');
      await installCompiled(version, path.join(bin, 'php'), path.join(bin, 'php-fpm'), { extensions: exts, sourceSha256: actual });
      log(`✔ PHP ${version} installé (paquet « compilé »)`);
      ok = true;
    } catch (e) {
      log(`✘ ${(e as Error).message}`);
      // La vraie cause est dans le journal de spc : on en montre la fin.
      try {
        const raw = await fsp.readFile(path.join(BUILD_DIR, 'log', 'spc.output.log'), 'utf8');
        const tail = raw.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g'), '').trim().split('\n').slice(-12);
        log('— fin du journal de spc —'); tail.forEach(log);
      } catch { /* pas de journal */ }
    } finally {
      // Nettoyage : on garde le cache de téléchargement et la toolchain, on libère les sources compilées (plusieurs Go).
      await fsp.rm(path.join(BUILD_DIR, 'source'), { recursive: true, force: true }).catch(() => undefined);
      await fsp.rm(path.join(BUILD_DIR, 'buildroot'), { recursive: true, force: true }).catch(() => undefined);
      await fsp.rm(lock, { force: true }).catch(() => undefined);
      st.ok = ok; st.step = ok ? 'Terminé' : 'Échec'; st.running = false;
      try { await onDone?.(ok); } catch (e) { log(`Après installation : ${(e as Error).message}`); }
    }
  })();
}
