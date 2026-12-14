import { getBrand } from './brand.js';
import fs from 'node:fs';
import path from 'node:path';
import type { FtpConnection, FtpSrv, FileSystem as FileSystemType } from 'ftp-srv';
import { DUMMY_HASH, isIpBanned, loginBlocked, noteIpFailure, loginFailed, loginSucceeded, verifyPassword } from '../auth.js';
import { FTP_HOST, FTP_TLS_CERT, FTP_TLS_KEY } from '../config.js';
import { getSetting, one, run, setSetting } from '../db.js';
import { isGloballyBlocked } from './ipRules.js';

export interface FtpSettings {
  enabled: boolean;
  port: number;
  pasvMin: number;
  pasvMax: number;
  publicIp: string;
  requireTls: boolean;
}

export function readSettings(): FtpSettings {
  return {
    enabled: getSetting('ftp.enabled', '0') === '1',
    port: Number(getSetting('ftp.port', '21')),
    pasvMin: Number(getSetting('ftp.pasv_min', '40000')),
    pasvMax: Number(getSetting('ftp.pasv_max', '40100')),
    publicIp: getSetting('ftp.public_ip', ''),
    requireTls: getSetting('ftp.require_tls', '0') === '1',
  };
}

export function writeSettings(s: FtpSettings) {
  setSetting('ftp.enabled', s.enabled ? '1' : '0');
  setSetting('ftp.port', String(s.port));
  setSetting('ftp.pasv_min', String(s.pasvMin));
  setSetting('ftp.pasv_max', String(s.pasvMax));
  setSetting('ftp.public_ip', s.publicIp);
  setSetting('ftp.require_tls', s.requireTls ? '1' : '0');
}

export const tlsAvailable = () => !!(FTP_TLS_CERT && FTP_TLS_KEY);

/** Limite le sous-dossier d'un compte à l'intérieur du dossier du site. */
export function normalizeSubdir(sub: string): string {
  const clean = sub.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!clean) return '';
  if (!/^[A-Za-z0-9._\-/]+$/.test(clean) || clean.split('/').some((p) => p === '..' || p === '.' || p === '')) {
    throw new Error('Dossier invalide');
  }
  return clean;
}

function realContained(root: string, target: string): boolean {
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    return false;
  }
  // On remonte jusqu'au plus proche parent existant : un lien symbolique ne doit jamais faire sortir de la racine.
  let p = target;
  for (;;) {
    try {
      const real = fs.realpathSync(p);
      return real === realRoot || real.startsWith(realRoot + path.sep);
    } catch {
      const parent = path.dirname(p);
      if (parent === p) return false;
      p = parent;
    }
  }
}

/** Système de fichiers cloisonné : chemins relatifs à la racine du compte, liens symboliques sortants refusés. */
type FtpModule = { FileSystem: typeof import('ftp-srv').FileSystem; FtpSrv: typeof import('ftp-srv').FtpSrv };
let ftpModule: FtpModule | null = null;
/** ftp-srv (et ses dépendances) ne sont chargés en mémoire que lorsque le serveur FTP est réellement activé. */
const loadFtp = async (): Promise<FtpModule> => (ftpModule ??= (await import('ftp-srv')) as unknown as FtpModule);

type JailedCtor = new (connection: FtpConnection, opts: { root: string; cwd: string }) => FileSystemType;
let Jailed: JailedCtor | null = null;
function jailedClass(FileSystem: FtpModule['FileSystem']): JailedCtor {
  return (Jailed ??= class JailedFS extends FileSystem {
    _resolvePath(p?: string): { clientPath: string; fsPath: string } {
      const r = (FileSystem.prototype as unknown as { _resolvePath(this: unknown, p?: string): { clientPath: string; fsPath: string } })._resolvePath.call(this, p);
      if (!realContained(this.root, r.fsPath)) throw new Error('Accès refusé');
      return r;
    }
    /**
     * ftp-srv répond « 257 "<chemin réel du serveur>" » à MKD : on dévoilait le chemin du disque et les clients qui réutilisent
     * ce chemin (ShareX, FluentFTP…) partaient vers un dossier inexistant juste après la création. RFC 959 : renvoyer le chemin vu par le client.
     */
    /**
     * Envoi (STOR) dans un dossier qui n'existe pas encore : on le crée (dans la racine du compte uniquement, _resolvePath refuse toute sortie).
     * ShareX range ses captures par date (images/2026/novembre/12/…) et envoie directement STOR sans jamais faire MKD.
     */
    write(fileName: string, options?: { append?: boolean; start?: number }): unknown {
      const { fsPath } = this._resolvePath(fileName);
      try { fs.mkdirSync(path.dirname(fsPath), { recursive: true }); } catch { /* STOR échouera avec l'erreur d'origine */ }
      return (FileSystem.prototype as unknown as { write(this: unknown, f: string, o?: unknown): unknown }).write.call(this, fileName, options);
    }
    mkdir(p: string): Promise<string> {
      const { clientPath } = this._resolvePath(p);
      return (FileSystem.prototype as unknown as { mkdir(this: unknown, p: string): Promise<string> }).mkdir.call(this, p).then(() => clientPath);
    }
  } as unknown as JailedCtor);
}

const nop: Record<string, unknown> = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} };
nop.child = () => nop;

/** Journal des commandes FTP (diagnostic) : activé seulement avec FARBOUNDPANEL_FTP_DEBUG=1 ; les mots de passe n'y figurent jamais. */
const debugLog: Record<string, unknown> = {};
for (const lv of ['trace', 'debug', 'info', 'warn', 'error', 'fatal']) {
  debugLog[lv] = (...a: unknown[]) => {
    let t = '';
    try { t = a.map((x) => (typeof x === 'string' ? x : x instanceof Error ? x.message : JSON.stringify(x))).join(' '); } catch { t = '(illisible)'; }
    if (/PASS/.test(t)) return;
    console.log(`[ftp] ${lv} ${t.slice(0, 400)}`);
  };
}
debugLog.child = () => debugLog;

const READ_ONLY_BLOCK = ['STOR', 'APPE', 'STOU', 'DELE', 'MKD', 'RMD', 'RNFR', 'RNTO', 'SITE'];

interface Tracked { accountId: number; siteId: number; connection: FtpConnection }
const tracked = new Map<string, Tracked>();

let server: InstanceType<typeof FtpSrv> | null = null;
let lastError: string | null = null;
let boundPort: number | null = null;

export const status = () => ({ running: !!server, port: boundPort, error: lastError, tlsAvailable: tlsAvailable() });

interface AccountRow {
  id: number; site_id: number; password_hash: string; subdir: string; readonly: number; root_dir: string;
}

async function onLogin(connection: FtpConnection, username: string, password: string) {
  const key = `ftp|${connection.ip}|${username.toLowerCase()}`;
  if (isGloballyBlocked(connection.ip) || isIpBanned(connection.ip)) throw new Error('Adresse bloquée');
  if (loginBlocked(key)) throw new Error('Trop de tentatives');
  if (readSettings().requireTls && !connection.secure) throw new Error('Connexion chiffrée requise (AUTH TLS)');

  const acc = one<AccountRow>(
    `SELECT a.id, a.site_id, a.password_hash, a.subdir, a.readonly, s.root_dir
     FROM ftp_accounts a JOIN sites s ON s.id = a.site_id JOIN users u ON u.id = s.owner_id
     WHERE a.username = ? AND a.enabled = 1 AND u.enabled = 1`,
    username,
  );
  const ok = verifyPassword(password, acc?.password_hash ?? DUMMY_HASH);
  if (!acc || !ok) {
    loginFailed(key);
    noteIpFailure(connection.ip, 'ftp');
    throw new Error('Identifiants incorrects');
  }
  loginSucceeded(key);

  const root = path.join(acc.root_dir, acc.subdir);
  fs.mkdirSync(root, { recursive: true });
  if (!realContained(acc.root_dir, root)) throw new Error('Dossier invalide');
  run('UPDATE ftp_accounts SET last_login = ? WHERE id = ?', Date.now(), acc.id);
  tracked.set(connection.id, { accountId: acc.id, siteId: acc.site_id, connection });
  const JailedFS = jailedClass((await loadFtp()).FileSystem);
  return { fs: new JailedFS(connection, { root, cwd: '/' }), blacklist: acc.readonly ? READ_ONLY_BLOCK : [] };
}

export async function start(): Promise<void> {
  await stop();
  const s = readSettings();
  lastError = null;
  const tls = tlsAvailable() ? { cert: fs.readFileSync(FTP_TLS_CERT), key: fs.readFileSync(FTP_TLS_KEY) } : false;
  const { FtpSrv: FtpServer } = await loadFtp();
  const srv = new FtpServer({
    url: `ftp://${FTP_HOST}:${s.port}`,
    // Passif uniquement : PORT/EPRT permettraient d'utiliser le serveur pour attaquer d'autres machines (« FTP bounce »).
    blacklist: ['PORT', 'EPRT'],
    pasv_url: (() => readSettings().publicIp || '127.0.0.1') as unknown as string,
    pasv_min: s.pasvMin,
    pasv_max: s.pasvMax,
    anonymous: false,
    greeting: `${getBrand()?.name ?? 'Farbound Panel'} FTP`,
    tls,
    log: (process.env.FARBOUNDPANEL_FTP_DEBUG === '1' ? debugLog : nop) as never,
    timeout: 120_000,
  });
  srv.on('login', ({ connection, username, password }, resolve, reject) => {
    onLogin(connection, username, password).then(resolve, (e: Error) => reject(e));
  });
  srv.on('disconnect', ({ id }) => {
    tracked.delete(id);
  });
  srv.on('client-error', (e: unknown) => { if (process.env.FARBOUNDPANEL_FTP_DEBUG === '1') console.log('[ftp] client-error', (e as { error?: Error })?.error?.message ?? String(e)); });
  try {
    await srv.listen();
    server = srv;
    boundPort = s.port;
  } catch (e) {
    lastError = (e as Error).message;
    try { await srv.close(); } catch { /* rien à fermer */ }
    throw e;
  }
}

export async function stop(): Promise<void> {
  const srv = server;
  server = null;
  boundPort = null;
  tracked.clear();
  if (srv) await srv.close();
}

// Les typings de ftp-srv déclarent `message` comme un nombre alors que c'est le texte de la réponse 421.
const drop = (c: FtpConnection, msg: string) => (c.close as unknown as (code: number, message: string) => Promise<unknown>).call(c, 421, msg);

/** Coupe les sessions ouvertes d'un compte (désactivation, suppression, changement de mot de passe ou de droits). */
export function closeAccount(accountId: number) {
  for (const [id, t] of tracked) if (t.accountId === accountId) { void drop(t.connection, 'Compte modifié'); tracked.delete(id); }
}
export function closeSite(siteId: number) {
  for (const [id, t] of tracked) if (t.siteId === siteId) { void drop(t.connection, 'Site supprimé'); tracked.delete(id); }
}
export const sessionCount = () => tracked.size;

export async function boot() {
  if (readSettings().enabled) await start().catch(() => {});
}
