import path from 'node:path';
import fs from 'node:fs';

export const IS_WINDOWS = process.platform === 'win32';
/** En mode mock (dev hors Linux) on n'écrit/recharge pas la vraie config nginx. */
export const MOCK = process.env.FARBOUND_MOCK === '1' || process.platform !== 'linux';

const serverRoot = path.resolve(import.meta.dirname, '..');

export const DATA_DIR = path.resolve(process.env.DATA_DIR ?? path.join(serverRoot, 'data'));
export const SITES_DIR = path.resolve(process.env.SITES_DIR ?? path.join(DATA_DIR, 'sites'));
export const NGINX_DIR = path.resolve(
  process.env.NGINX_DIR ?? (MOCK ? path.join(DATA_DIR, 'nginx') : '/etc/nginx/farboundpanel.d'),
);
export const NGINX_SITES_DIR = path.join(NGINX_DIR, 'sites');
export const NGINX_BASE_DIR = path.join(NGINX_DIR, 'base');
export const WEB_DIST = path.resolve(process.env.WEB_DIST ?? path.join(serverRoot, '..', 'web', 'dist'));
export const RUNTIMES_DIR = path.resolve(process.env.RUNTIMES_DIR ?? path.join(DATA_DIR, 'runtimes'));
export const RUN_DIR = path.resolve(process.env.RUN_DIR ?? path.join(DATA_DIR, 'run'));
export const LOG_DIR = path.resolve(process.env.LOG_DIR ?? path.join(DATA_DIR, 'logs'));
export const NODE_DIST_URL = process.env.NODE_DIST_URL ?? 'https://nodejs.org/dist';
/** static-php-cli publie trois « paquets » d'extensions : minimal, common, bulk (un sous-dossier chacun). */
export const PHP_DIST_BASE = process.env.PHP_DIST_BASE ?? 'https://dl.static-php.dev/static-php-cli';
export const PHP_RELEASES_URL = process.env.PHP_RELEASES_URL ?? 'https://www.php.net/releases/active.php';
/** Groupe autorisé à se connecter aux sockets php-fpm (celui de l'utilisateur nginx, ex. www-data). */
export const FPM_SOCKET_GROUP = process.env.FPM_SOCKET_GROUP ?? '';
export const FTP_HOST = process.env.FTP_HOST ?? '0.0.0.0';
/** FTP explicite (AUTH TLS) : certificat et clé au format PEM. */
export const FTP_TLS_CERT = process.env.FTP_TLS_CERT ?? '';
export const FTP_TLS_KEY = process.env.FTP_TLS_KEY ?? '';
export const WAF_LOG = path.resolve(process.env.WAF_LOG ?? (MOCK ? path.join(DATA_DIR, 'logs', 'farbound-waf.log') : '/var/log/nginx/farbound-waf.log'));
/** Fichiers générés pour Postfix / Dovecot / OpenDKIM (le panel ne fait qu'écrire ces fichiers). */
export const MAIL_DIR = path.resolve(process.env.MAIL_DIR ?? (MOCK ? path.join(DATA_DIR, 'mail') : '/etc/farboundpanel-mail'));
/** Racine des boîtes (Dovecot) — uniquement utilisée pour générer les extraits de configuration. */
export const MAIL_VMAIL_BASE = process.env.MAIL_VMAIL_BASE ?? '/var/mail/vhosts';
/** Résolveurs DNS utilisés pour les vérifications (ex. « 1.1.1.1,8.8.8.8 ») ; par défaut ceux du système. */
export const MAIL_DNS_SERVERS = (process.env.MAIL_DNS_SERVERS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
/** Préfixe `sudo -n` pour recharger Postfix / Dovecot / OpenDKIM si le panel n'est pas root. */
export const MAIL_SUDO = process.env.MAIL_SUDO === '1';
/**
 * Mode non-root : le panel écrit sa configuration dans NGINX_DIR (« staging ») puis appelle, via `sudo -n`,
 * un assistant root (NGINX_APPLY_BIN) qui la VALIDE strictement, la copie dans NGINX_LIVE_DIR (le seul dossier
 * qu'inclut nginx, propriété de root) puis fait `nginx -t` et le rechargement.
 */
export const NGINX_SUDO = process.env.NGINX_SUDO === '1';
export const NGINX_APPLY_BIN = process.env.NGINX_APPLY_BIN ?? '/usr/local/sbin/farboundpanel-nginx-apply';
/** Chemin tel qu'écrit dans les directives `include` (volontairement non résolu : toujours en « / »). */
export const NGINX_LIVE_DIR = process.env.NGINX_LIVE_DIR ?? NGINX_DIR;
/** `NGINX_IPV6=0` : serveur sans IPv6, on n'écrit pas les lignes `listen [::]:…`. */
export const NGINX_IPV6 = process.env.NGINX_IPV6 !== '0';
/**
 * Module « Système » : un second assistant root (liste blanche de commandes, voir helpers/farboundpanel-system.sh), appelé via
 * `sudo -n`. SYSTEM_RUNNER (tests uniquement) préfixe la commande, ex. « bash » pour lancer le script sous Windows.
 */
export const SYSTEM_SUDO = process.env.SYSTEM_SUDO === '1';
export const SYSTEM_HELPER = process.env.SYSTEM_HELPER ?? '/usr/local/sbin/farboundpanel-system';
export const SYSTEM_RUNNER = process.env.SYSTEM_RUNNER ?? '';
export const SYSTEM_JOBS_DIR = process.env.SYSTEM_JOBS_DIR ?? '/var/lib/farboundpanel-jobs';
export const SYSTEM_AVAILABLE = SYSTEM_SUDO || !!process.env.SYSTEM_HELPER;
/** Dossier des sockets des php-fpm installés par apt (pool « farboundpanel » écrit par l'assistant). */
export const APT_PHP_SOCK_DIR = process.env.APT_PHP_SOCK_DIR ?? '/run/php';
export const APT_PHP_ETC = process.env.APT_PHP_ETC ?? '/etc/php';
export const PORT = Number(process.env.PORT ?? 3000);
export const HOST = process.env.HOST ?? '127.0.0.1';
export const APP_PORT_RANGE: [number, number] = [3100, 3999];

for (const dir of [DATA_DIR, SITES_DIR, RUNTIMES_DIR, RUN_DIR, LOG_DIR]) fs.mkdirSync(dir, { recursive: true });
// Dossiers de la configuration nginx : créés par l'installeur (/etc est en lecture seule dans le service systemd).
// Leur absence ne doit pas empêcher le panel de démarrer (nginx peut ne pas être utilisé) ; l'erreur apparaîtra
// à la première publication d'un site, avec un message explicite.
for (const dir of [NGINX_DIR, NGINX_SITES_DIR, NGINX_BASE_DIR]) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    console.warn(`Dossier nginx indisponible (${dir}) : ${(e as Error).message}`);
  }
}
