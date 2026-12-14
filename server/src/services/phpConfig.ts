import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import fs from 'node:fs';
import { PHP_DIST_BASE } from '../config.js';
import { getSetting, setSetting } from '../db.js';

const exec = promisify(execFile);

// ---------------------------------------------------------------- fonctions --

export interface FnInfo { name: string; why: string }
export interface FnGroup { id: string; label: string; risk: 'high' | 'medium' | 'low'; hint: string; functions: FnInfo[] }

/** Fonctions que l'on peut vouloir interdire, regroupées par usage. « Autorisée » = absente de disable_functions. */
export const FUNCTION_GROUPS: FnGroup[] = [
  {
    id: 'exec', label: 'Exécution de commandes', risk: 'high',
    hint: 'Permettent de lancer des programmes sur le serveur. Une faille dans un site devient alors une prise de contrôle du serveur.',
    functions: [
      { name: 'exec', why: 'Lance une commande système' },
      { name: 'shell_exec', why: 'Idem, via un shell (opérateur `…`)' },
      { name: 'system', why: 'Lance une commande et affiche son résultat' },
      { name: 'passthru', why: 'Lance une commande, sortie brute' },
      { name: 'popen', why: 'Ouvre un processus en lecture/écriture' },
      { name: 'proc_open', why: 'Processus avancé (Composer, Symfony, Laravel en ont besoin)' },
      { name: 'pcntl_exec', why: 'Remplace le processus PHP par un programme' },
    ],
  },
  {
    id: 'process', label: 'Processus et signaux', risk: 'high',
    hint: 'Contrôle des processus du système.',
    functions: [
      { name: 'posix_kill', why: 'Envoie un signal à un processus' },
      { name: 'posix_setuid', why: 'Change d’utilisateur' },
      { name: 'posix_setgid', why: 'Change de groupe' },
      { name: 'pcntl_fork', why: 'Duplique le processus PHP' },
      { name: 'pcntl_signal', why: 'Gère les signaux système' },
      { name: 'pcntl_alarm', why: 'Programme un signal' },
      { name: 'proc_terminate', why: 'Arrête un processus lancé par PHP' },
      { name: 'proc_nice', why: 'Change la priorité du processus' },
    ],
  },
  {
    id: 'info', label: 'Informations sur le serveur', risk: 'medium',
    hint: 'Révèlent la configuration du serveur, utile à un attaquant pour préparer son attaque.',
    functions: [
      { name: 'phpinfo', why: 'Affiche toute la configuration PHP' },
      { name: 'php_uname', why: 'Système et version du noyau' },
      { name: 'getmyuid', why: 'Identifiant de l’utilisateur du script' },
      { name: 'getmygid', why: 'Identifiant du groupe du script' },
      { name: 'get_current_user', why: 'Nom du propriétaire du script' },
      { name: 'posix_getpwuid', why: 'Informations sur un compte système' },
      { name: 'posix_uname', why: 'Informations système (POSIX)' },
      { name: 'php_ini_loaded_file', why: 'Chemin du php.ini' },
      { name: 'ini_get_all', why: 'Tous les réglages PHP' },
    ],
  },
  {
    id: 'network', label: 'Connexions réseau brutes', risk: 'medium',
    hint: 'Ouvrent des connexions sortantes arbitraires (envoi de spam, rebond d’attaque). cURL et file_get_contents restent possibles.',
    functions: [
      { name: 'fsockopen', why: 'Connexion TCP/UDP' },
      { name: 'pfsockopen', why: 'Connexion TCP/UDP persistante' },
      { name: 'stream_socket_client', why: 'Client socket' },
      { name: 'stream_socket_server', why: 'Serveur socket (écoute sur un port)' },
      { name: 'socket_create', why: 'Socket de bas niveau' },
    ],
  },
  {
    id: 'files', label: 'Fichiers sensibles', risk: 'medium',
    hint: 'Liens symboliques et droits : utilisés pour sortir du dossier d’un site.',
    functions: [
      { name: 'symlink', why: 'Crée un lien symbolique' },
      { name: 'link', why: 'Crée un lien physique' },
      { name: 'chown', why: 'Change le propriétaire' },
      { name: 'chgrp', why: 'Change le groupe' },
    ],
  },
  {
    id: 'misc', label: 'Divers', risk: 'low',
    hint: 'Rarement nécessaires.',
    functions: [
      { name: 'dl', why: 'Charge une extension à chaud' },
      { name: 'putenv', why: 'Modifie les variables d’environnement' },
      { name: 'mail', why: 'Envoie un e-mail via sendmail' },
    ],
  },
];

export const PRESETS: { id: string; label: string; description: string; disabled: string[] }[] = [
  { id: 'open', label: 'Permissif', description: 'Aucune fonction interdite (comportement PHP par défaut).', disabled: [] },
  {
    id: 'balanced', label: 'Équilibré (recommandé)', description: 'Interdit l’exécution de commandes et le contrôle des processus. Garde proc_open (Composer, frameworks).',
    disabled: ['exec', 'shell_exec', 'system', 'passthru', 'popen', 'pcntl_exec', 'posix_kill', 'posix_setuid', 'posix_setgid', 'pcntl_fork', 'pcntl_signal', 'pcntl_alarm', 'dl'],
  },
  {
    id: 'strict', label: 'Strict', description: 'Interdit aussi proc_open, les infos serveur, les sockets bruts et les liens. Certains CMS et outils peuvent cesser de fonctionner.',
    disabled: FUNCTION_GROUPS.flatMap((g) => g.functions.map((f) => f.name)).filter((n) => n !== 'mail' && n !== 'putenv'),
  },
];

// ------------------------------------------------------------------- réglages --

export interface PhpConfig {
  disabled: string[];
  memory_limit: string;
  upload_max_filesize: string;
  max_execution_time: number;
  max_input_vars: number;
  display_errors: boolean;
  timezone: string;
}

export const DEFAULT_CONFIG: PhpConfig = {
  disabled: [], memory_limit: '256M', upload_max_filesize: '64M', max_execution_time: 30, max_input_vars: 1000, display_errors: false, timezone: 'UTC',
};

const SIZE = /^\d{1,5}[KMG]$/;
const FN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const TZ = /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){0,2}$/;

/** Valide une configuration reçue du navigateur ; lève une erreur lisible sinon. */
export function sanitize(input: unknown): PhpConfig {
  const o = (input ?? {}) as Record<string, unknown>;
  const fns = Array.isArray(o.disabled) ? o.disabled : [];
  if (fns.length > 300) throw new Error('Trop de fonctions (300 maximum)');
  const disabled = [...new Set(fns.map((f) => String(f).trim()).filter(Boolean))];
  for (const f of disabled) if (!FN.test(f)) throw new Error(`Nom de fonction invalide : ${f.slice(0, 40)}`);
  const size = (k: 'memory_limit' | 'upload_max_filesize') => {
    const v = String(o[k] ?? DEFAULT_CONFIG[k]).trim().toUpperCase();
    if (!SIZE.test(v)) throw new Error(`${k} invalide (exemple : 256M)`);
    return v;
  };
  const num = (k: 'max_execution_time' | 'max_input_vars', min: number, max: number) => {
    const v = Number(o[k] ?? DEFAULT_CONFIG[k]);
    if (!Number.isInteger(v) || v < min || v > max) throw new Error(`${k} doit être un entier entre ${min} et ${max}`);
    return v;
  };
  const timezone = String(o.timezone ?? DEFAULT_CONFIG.timezone).trim();
  if (!TZ.test(timezone)) throw new Error('Fuseau horaire invalide (exemple : Europe/Paris)');
  return {
    disabled: disabled.sort(),
    memory_limit: size('memory_limit'),
    upload_max_filesize: size('upload_max_filesize'),
    max_execution_time: num('max_execution_time', 0, 3600),
    max_input_vars: num('max_input_vars', 100, 100000),
    display_errors: o.display_errors === true,
    timezone,
  };
}

const key = (minor: string) => `php.conf.${minor}`;
export function readConfig(minor: string): PhpConfig {
  try {
    return sanitize({ ...DEFAULT_CONFIG, ...(JSON.parse(getSetting(key(minor), '{}')) as object) });
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}
export function saveConfig(minor: string, c: PhpConfig): void {
  setSetting(key(minor), JSON.stringify(c));
}

/** Socket du serveur MySQL / MariaDB local : les PHP compilés (statiques) ne connaissent pas le chemin de Debian / Ubuntu, d'où « No such file or directory » avec l'hôte « localhost ». */
function mysqlSocket(): string {
  for (const p of ['/run/mysqld/mysqld.sock', '/var/run/mysqld/mysqld.sock', '/tmp/mysql.sock', '/var/lib/mysql/mysql.sock']) { try { if (fs.existsSync(p)) return p; } catch { /* inaccessible */ } }
  return '/run/mysqld/mysqld.sock';
}

/** Contenu du php.ini d'une branche (utilisé avec `php-fpm -c`). */
export function renderIni(c: PhpConfig): string {
  return `; Géré par Farbound Panel — ne pas modifier à la main (réglages : page Versions PHP / Node)
expose_php = Off
memory_limit = ${c.memory_limit}
upload_max_filesize = ${c.upload_max_filesize}
post_max_size = ${c.upload_max_filesize}
max_execution_time = ${c.max_execution_time}
max_input_vars = ${c.max_input_vars}
display_errors = ${c.display_errors ? 'On' : 'Off'}
log_errors = On
date.timezone = ${c.timezone}
disable_functions = ${c.disabled.join(',')}
mysqli.default_socket = ${mysqlSocket()}
pdo_mysql.default_socket = ${mysqlSocket()}
`;
}

/** Vérifie qu'un php.ini est accepté par le binaire avant de relancer php-fpm. */
export async function checkIni(phpBin: string, c: PhpConfig): Promise<void> {
  const tmp = path.join(os.tmpdir(), `hp-ini-${process.pid}-${Date.now()}.ini`);
  await fsp.writeFile(tmp, renderIni(c));
  try {
    const { stderr, stdout } = await exec(phpBin, ['-c', tmp, '-r', 'echo "ok";'], { timeout: 15_000 });
    if (!stdout.includes('ok') || /PHP (Warning|Fatal)/.test(stderr)) throw new Error(stderr || 'sortie inattendue');
  } catch (e) {
    throw new Error(`php refuse cette configuration : ${(e as Error).message.slice(0, 300)}`);
  } finally {
    await fsp.rm(tmp, { force: true });
  }
}

// ----------------------------------------------------------------- extensions --

/** Extensions réellement chargées par le binaire installé (source de vérité). */
export async function loadedExtensions(phpBin: string): Promise<string[]> {
  try {
    const { stdout } = await exec(phpBin, ['-m'], { timeout: 15_000 });
    return stdout.split('\n').map((l) => l.trim().toLowerCase()).filter((l) => l && !l.startsWith('[')).sort();
  } catch {
    return [];
  }
}

const HIDDEN = new Set(['libxml', 'swoole-hook-pgsql', 'swoole-hook-mysql', 'swoole-hook-sqlite']);

// Listes de secours si static-php.dev est injoignable.
const FALLBACK: Record<string, string[]> = {
  minimal: ['iconv', 'pcntl', 'posix', 'mbstring', 'filter', 'tokenizer', 'zlib', 'phar'],
  common: ['bcmath', 'bz2', 'calendar', 'ctype', 'curl', 'dom', 'exif', 'fileinfo', 'filter', 'ftp', 'zlib', 'gd', 'gmp', 'iconv', 'xml', 'mbstring', 'mbregex', 'mysqlnd', 'openssl', 'pcntl', 'pdo', 'pdo_mysql', 'sqlite3', 'pdo_sqlite', 'pgsql', 'pdo_pgsql', 'phar', 'posix', 'session', 'redis', 'simplexml', 'soap', 'sockets', 'tokenizer', 'xmlwriter', 'xmlreader', 'zip'],
  bulk: ['apcu', 'bcmath', 'bz2', 'calendar', 'ctype', 'curl', 'dba', 'dom', 'zlib', 'openssl', 'sockets', 'exif', 'fileinfo', 'filter', 'ftp', 'gd', 'gmp', 'iconv', 'imagick', 'imap', 'intl', 'mbstring', 'mbregex', 'mysqlnd', 'mysqli', 'opcache', 'pcntl', 'pdo', 'pdo_mysql', 'pgsql', 'phar', 'posix', 'readline', 'session', 'redis', 'shmop', 'simplexml', 'xml', 'soap', 'sodium', 'sqlite3', 'tokenizer', 'xmlwriter', 'xmlreader', 'zip'],
};

const FLAVOR_TEXT: Record<string, { label: string; description: string }> = {
  minimal: { label: 'Minimal', description: 'Le strict nécessaire : scripts simples, aucune base de données.' },
  common: { label: 'Standard', description: 'Sites courants : MySQL (PDO), PostgreSQL, SQLite, GD, cURL, Redis, zip, SOAP… Attention : pas de mysqli ni d’opcache.' },
  bulk: { label: 'Complet', description: 'Tout le standard + mysqli (WordPress), opcache, intl, imagick, apcu, sodium, readline…' },
};

let flavorCache: { at: number; data: { id: string; label: string; description: string; extensions: string[] }[] } | null = null;

export async function flavorCatalog(force = false) {
  if (!force && flavorCache && Date.now() - flavorCache.at < 6 * 3600_000) return flavorCache.data;
  const data = await Promise.all((['minimal', 'common', 'bulk'] as const).map(async (id) => {
    let ext = FALLBACK[id]!;
    try {
      const res = await fetch(`${PHP_DIST_BASE}/${id}/build-extensions.json`, { signal: AbortSignal.timeout(10_000) });
      if (res.ok) {
        const j = (await res.json()) as unknown;
        if (Array.isArray(j) && j.every((x) => typeof x === 'string')) ext = j as string[];
      }
    } catch { /* secours */ }
    return { id, ...FLAVOR_TEXT[id]!, extensions: [...new Set(ext.filter((e) => !HIDDEN.has(e)))].sort() };
  }));
  flavorCache = { at: Date.now(), data };
  return data;
}

/** Description courte des extensions les plus recherchées (les autres s'affichent sans commentaire). */
export const EXT_HELP: Record<string, string> = {
  mysqli: 'Connexion MySQL/MariaDB « classique » (WordPress, PrestaShop)',
  mysqlnd: 'Pilote natif MySQL (requis par mysqli et PDO MySQL)',
  pdo_mysql: 'PDO pour MySQL/MariaDB (Laravel, Symfony)',
  pdo_pgsql: 'PDO pour PostgreSQL', pgsql: 'PostgreSQL', pdo_sqlite: 'PDO pour SQLite', sqlite3: 'SQLite',
  gd: 'Images (redimensionnement, miniatures)', imagick: 'ImageMagick : traitement d’images avancé',
  curl: 'Requêtes HTTP sortantes', openssl: 'Chiffrement, HTTPS', mbstring: 'Textes multi-octets (UTF-8)', intl: 'Internationalisation (dates, devises)',
  zip: 'Archives .zip', bz2: 'Compression bzip2', zlib: 'Compression gzip', redis: 'Client Redis (cache, sessions)', apcu: 'Cache mémoire utilisateur',
  opcache: 'Accélère PHP en gardant le code compilé en mémoire', soap: 'Services web SOAP', sodium: 'Cryptographie moderne', gmp: 'Grands nombres',
  bcmath: 'Calcul décimal de précision', exif: 'Métadonnées des photos', fileinfo: 'Détection du type des fichiers', ftp: 'Client FTP',
  dom: 'Manipulation XML/HTML', xml: 'Analyse XML', simplexml: 'XML simplifié', xmlreader: 'Lecture XML en flux', xmlwriter: 'Écriture XML',
  sockets: 'Sockets réseau', pcntl: 'Contrôle de processus (CLI)', posix: 'Fonctions POSIX', readline: 'Édition de ligne (CLI)', session: 'Sessions PHP',
  phar: 'Archives PHP (Composer)', tokenizer: 'Analyse du code PHP', ctype: 'Tests de caractères', filter: 'Validation de données', iconv: 'Conversion de jeux de caractères',
  calendar: 'Calendriers', imap: 'Boîtes mail IMAP', dba: 'Bases clé/valeur', shmop: 'Mémoire partagée', mbregex: 'Expressions régulières multi-octets',
};
