import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { MOCK, NGINX_APPLY_BIN, NGINX_BASE_DIR, NGINX_DIR, NGINX_IPV6, NGINX_LIVE_DIR, NGINX_SITES_DIR, NGINX_SUDO, WAF_LOG } from '../config.js';
import { all, getSetting } from '../db.js';
import type { Redirect, Site } from '../types.js';
import { socketPath } from './fpm.js';
import { renderGlobalInclude, renderSiteAccess } from './ipRules.js';
import { enabledCategories, renderWafBase } from './waf.js';
import { OFFLINE_FILE, defaultOfflineHtml } from './offlinePage.js';
import { renderRules, rootForward } from './siteRules.js';

const exec = promisify(execFile);

const GLOBAL_INC = path.join(NGINX_DIR, 'global-ips.inc');
/** Ligne `include` : pointe vers la copie validée (propriété de root), jamais vers le dossier modifiable par le panel. */
const GLOBAL_INC_INCLUDE = `${NGINX_LIVE_DIR.split(path.sep).join('/')}/global-ips.inc`;
const BASE_FILE = path.join(NGINX_BASE_DIR, 'farbound.conf');
/** Page « hors ligne » par défaut : écrite dans le dossier du panel, copiée (après contrôle) par l'assistant root dans `live/pages`. */
const DEFAULT_PAGE_FILE = path.join(NGINX_DIR, 'pages', OFFLINE_FILE);
const LIVE_PAGES_DIR = `${NGINX_LIVE_DIR.split(path.sep).join('/')}/pages`;
// `disable_symlinks` n'existe pas sous Windows (mode développement) ; sous Linux il empêche de servir, via un lien
// symbolique, un fichier hors du dossier du site.
const NO_SYMLINKS = process.platform === 'win32' ? '' : '    disable_symlinks on;\n';

/** Remplace le « 502 Bad Gateway » de nginx quand le site ne répond pas : offline.html du site, sinon page par défaut. */
function offlineBlock(rootDir: string): string {
  const root = rootDir.split(path.sep).join('/');
  return `
  # Site arrêté / planté : page personnalisée (offline.html du site, sinon page par défaut du serveur)
  error_page 502 503 504 =503 @farbound_offline;
  location @farbound_offline {
    root ${root};
${NO_SYMLINKS}    add_header Retry-After "30" always;
    add_header Cache-Control "no-store" always;
    try_files /${OFFLINE_FILE} @farbound_offline_default;
  }
  location @farbound_offline_default {
    root ${LIVE_PAGES_DIR};
${NO_SYMLINKS}    add_header Retry-After "30" always;
    add_header Cache-Control "no-store" always;
    try_files /${OFFLINE_FILE} =503;
  }
`;
}

function renderBase(): string {
  return `# Géré par Farbound Panel — ne pas modifier
map $http_upgrade $farbound_connection_upgrade {
  default upgrade;
  ""      close;
}

# Schéma vu par les applications : celui annoncé par un proxy en amont (Cloudflare) sinon celui de la connexion.
map $http_x_forwarded_proto $farbound_proto {
  default $http_x_forwarded_proto;
  ""      $scheme;
}
map $farbound_proto $farbound_https {
  default "";
  https   on;
}

${renderWafBase(enabledCategories())}`;
}

/** HTTPS actif = demandé ET certificat présent (sinon `nginx -t` échouerait sur un fichier absent). */
export const tlsActive = (site: Site) => site.https === 1 && !!site.cert_expires;

const certDir = (domain: string) => `/etc/letsencrypt/live/${domain}`;

export function renderConfig(site: Site): string {
  return `${renderMain(site)}${renderRedirects(site)}`;
}

/** Noms couverts par le certificat du site (le domaine principal inclus). */
const certCovers = (site: Site, host: string) => (site.cert_hosts ?? '').split(',').includes(host);

/**
 * Redirections du site (www → domaine principal, ancien domaine → nouvelle adresse…). En HTTP toujours ; en HTTPS seulement
 * pour les noms présents dans le certificat (sinon le navigateur afficherait une alerte avant de pouvoir rediriger).
 */
/** « www » est l'adresse officielle : le site répond sur www.<domaine> et le domaine nu y redirige. */
export function canonicalWww(site: Site): string | null {
  if (getSetting(`canonical.www.${site.id}`, '') !== '1') return null;
  return site.domain.startsWith('www.') || site.domain.split('.').length < 2 ? null : `www.${site.domain}`;
}

function renderRedirects(site: Site): string {
  const list = all<Redirect>('SELECT * FROM site_redirects WHERE site_id = ? ORDER BY id', site.id);
  let out = '';
  const canon = canonicalWww(site);
  for (const r of list) {
    if (canon && r.host === canon) continue;   // le serveur principal répond déjà pour ce nom
    const base = r.target === '@' ? `${tlsActive(site) ? 'https' : 'http'}://${site.domain}` : r.target.replace(/\/+$/, '');
    const dest = r.target === '@' || r.keep_path ? `${base}$request_uri` : base;
    const block = (listen: string, tls: string) => `\nserver {\n${listen}  server_name ${r.host};\n${tls}  include ${GLOBAL_INC_INCLUDE};\n  return ${r.code} ${dest};\n}\n`;
    out += block(`  listen 80;\n${NGINX_IPV6 ? '  listen [::]:80;\n' : ''}`, '');
    if (tlsActive(site) && certCovers(site, r.host)) {
      out += block(`  listen 443 ssl;\n${NGINX_IPV6 ? '  listen [::]:443 ssl;\n' : ''}`,
        `  ssl_certificate ${certDir(site.domain)}/fullchain.pem;\n  ssl_certificate_key ${certDir(site.domain)}/privkey.pem;\n  ssl_protocols TLSv1.2 TLSv1.3;\n`);
    }
  }
  return out;
}

function renderMain(site: Site): string {
  if (!tlsActive(site)) return renderBody(site, 80);
  const secure = renderBody(site, 443);
  // Avec « forcer HTTPS » le serveur 80 ne fait que rediriger ; sinon les deux répondent (limit_req_zone déclarée une fois).
  if (site.force_https) return `${renderRedirect(site)}\n${secure}`;
  return `${renderBody(site, 80)}\n${secure.slice(secure.indexOf('server {'))}`;
}

function renderRedirect(site: Site): string {
  return `${site.rate_limit > 0 ? `limit_req_zone $binary_remote_addr zone=hp_site_${site.id}:2m rate=${site.rate_limit}r/s;\n\n` : ''}server {
  listen 80;
${NGINX_IPV6 ? '  listen [::]:80;\n' : ''}  server_name ${site.domain}${canonicalWww(site) ? ` ${canonicalWww(site)}` : ''};
  access_log /var/log/nginx/${site.domain}.access.log;
  error_log  /var/log/nginx/${site.domain}.error.log;
  include ${GLOBAL_INC_INCLUDE};
  return 301 https://$host$request_uri;
}
`;
}

function renderBody(site: Site, port: 80 | 443): string {
  const rate = site.rate_limit > 0 ? site.rate_limit : 0;
  const zone = `hp_site_${site.id}`;
  const access = renderSiteAccess(site.id);
  const listen = port === 80
    ? `  listen 80;\n${NGINX_IPV6 ? '  listen [::]:80;\n' : ''}`
    : `  listen 443 ssl;\n${NGINX_IPV6 ? '  listen [::]:443 ssl;\n' : ''}  ssl_certificate ${certDir(site.domain)}/fullchain.pem;
  ssl_certificate_key ${certDir(site.domain)}/privkey.pem;
  ssl_protocols TLSv1.2 TLSv1.3;
`;
  const canon = canonicalWww(site);
  const canonRedirect = canon ? `  if ($host = ${site.domain}) { return 301 ${tlsActive(site) ? 'https' : 'http'}://${canon}$request_uri; }
` : '';
  const common = `${listen}  server_name ${site.domain}${canon ? ` ${canon}` : ''};
  client_max_body_size 100m;
  access_log /var/log/nginx/${site.domain}.access.log;
  error_log  /var/log/nginx/${site.domain}.error.log;

  # Liste de blocage globale puis règles propres au site
  include ${GLOBAL_INC_INCLUDE};
${canonRedirect}${access ? access + '\n' : ''}${site.waf_mode !== 'off' ? `
  # WAF (${site.waf_mode === 'block' ? 'blocage' : 'détection seule'})
  access_log ${WAF_LOG} farbound_waf if=$farbound_waf_hit;
${site.waf_mode === 'block' ? '  if ($farbound_waf_hit) { return 403; }\n' : ''}` : ''}${rate ? `
  limit_req zone=${zone} burst=${rate * 2} nodelay;
  limit_req_status 429;
` : ''}${renderRules(site)}`;
  const pre = rate && port === 80 ? `limit_req_zone $binary_remote_addr zone=${zone}:2m rate=${rate}r/s;\n\n` : '';

  if (site.type === 'node') {
    return `${pre}server {
${common}
  location / {
    proxy_pass http://127.0.0.1:${site.port};
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $farbound_proto;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $farbound_connection_upgrade;
    proxy_read_timeout 300s;
  }
${offlineBlock(site.root_dir)}}
`;
  }
  if (site.type === 'php') {
    const v = site.php_version ?? '8.3';
    return `${pre}server {
${common}
  root ${site.root_dir};
  index index.php index.html;

  location / {
    try_files $uri $uri/ /index.php?$query_string;
  }
  # Doit précéder la règle .php : nginx retient la PREMIÈRE expression régulière qui correspond,
  # sinon « /.env.php » serait exécuté au lieu d'être refusé.
  location ~ /\\.(?!well-known) { deny all; }
  location ~ \\.php$ {
    try_files $uri =404;
    include fastcgi_params;
    fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;
    fastcgi_param HTTPS $farbound_https;
    fastcgi_pass unix:${socketPath(v)};
  }
${offlineBlock(site.root_dir)}}
`;
  }
  return `${pre}server {
${common}
  root ${site.root_dir};
  index index.html;
  ${rootForward(site) ? `location / {\n${rootForward(site)}  }` : 'location / { try_files $uri $uri/ =404; }'}
  location ~ /\\.(?!well-known) { deny all; }
}
`;
}

const confPath = (domain: string) => path.join(NGINX_SITES_DIR, `${domain}.conf`);

/** Teste puis recharge nginx (root), ou délègue à l'assistant de validation quand le panel n'est pas root. */
async function reload() {
  if (MOCK) return;
  if (NGINX_SUDO) {
    await exec('sudo', ['-n', NGINX_APPLY_BIN]);
    return;
  }
  await exec('nginx', ['-t']);
  await exec('nginx', ['-s', 'reload']);
}

/** Écrit un lot de fichiers, recharge nginx, et restaure TOUT l'état précédent si nginx refuse la configuration. */
async function writeAtomically(files: Map<string, string | null>) {
  const previous = new Map<string, string | null>();
  for (const f of files.keys()) previous.set(f, await fs.readFile(f, 'utf8').catch(() => null));
  const restore = async () => {
    for (const [f, content] of previous) {
      if (content === null) await fs.rm(f, { force: true });
      else await fs.writeFile(f, content);
    }
  };
  for (const [f, content] of files) {
    if (content === null) await fs.rm(f, { force: true });
    else {
      await fs.mkdir(path.dirname(f), { recursive: true });
      await fs.writeFile(f, content);
    }
  }
  try {
    await reload();
  } catch (e) {
    await restore();
    throw new Error(`nginx a refusé la configuration : ${(e as { stderr?: string }).stderr ?? (e as Error).message}`);
  }
}

function sharedFiles(): Map<string, string | null> {
  return new Map<string, string | null>([
    [BASE_FILE, renderBase()],
    [GLOBAL_INC, renderGlobalInclude()],
    [DEFAULT_PAGE_FILE, defaultOfflineHtml()],
  ]);
}

export async function applySite(site: Site, previousDomain?: string): Promise<void> {
  const files = sharedFiles();
  files.set(confPath(site.domain), renderConfig(site));
  if (previousDomain && previousDomain !== site.domain) files.set(confPath(previousDomain), null);
  await fs.rm(path.join(NGINX_DIR, '_base.conf'), { force: true }); // ancienne disposition (phase 1)
  await writeAtomically(files);
}

/** Régénère la configuration partagée et celle de tous les sites (règles IP globales, catégories WAF). */
export async function applyAll(): Promise<void> {
  const files = sharedFiles();
  for (const s of all<Site>('SELECT * FROM sites')) files.set(confPath(s.domain), renderConfig(s));
  await writeAtomically(files);
}

export async function removeSite(domain: string): Promise<void> {
  await fs.rm(confPath(domain), { force: true });
  await reload().catch(() => {});
}
