import { all, one } from '../db.js';
import type { Site, SiteRule } from '../types.js';
import { socketPath } from './fpm.js';

// Règles de chemins d'un site (onglet « Chemins ») : bloquer des dossiers / fichiers, ou transmettre des chemins à un autre site du panel.
// Ce ne sont PAS des directives nginx libres : chaque règle se limite à des noms simples ([A-Za-z0-9._-]) et à deux modèles fixes, que l'assistant
// root (farboundpanel-nginx-apply) valide ligne par ligne comme tout le reste. Rien de ce qu'un utilisateur saisit n'est écrit tel quel dans nginx.
//
// « location ^~ /nom/ » est retenu avant toute règle regex du site (.php, fichiers cachés) : un dossier bloqué ne peut plus exécuter de PHP.

export const NAME = /^[A-Za-z0-9._-]{1,60}$/;
export const MAX_RULES = 20;
export const MAX_NAMES = 40;

/** « app, vendor writable/ /spark » → ['app', 'vendor', 'writable', 'spark'] ; une chaîne vide ou un nom invalide lève une erreur. */
export function parseNames(input: string): string[] {
  const names = [...new Set(input.split(/[\s,;]+/).map((n) => n.replace(/^\/+|\/+$/g, '')).filter(Boolean))];
  if (names.length === 0) throw new Error('Indiquez au moins un dossier ou un fichier');
  if (names.length > MAX_NAMES) throw new Error(`Maximum ${MAX_NAMES} noms par règle`);
  if (names.includes('*')) {
    if (names.length > 1) throw new Error('« * » (tout le reste du site) se met seul dans une règle');
    return names;
  }
  for (const n of names) {
    if (!NAME.test(n) || /^\.+$/.test(n)) throw new Error(`Nom invalide : « ${n.slice(0, 40)} » (lettres, chiffres, point, tiret et soulignement ; un seul niveau, sans « / »)`);
  }
  return names;
}

/** Les deux emplacements d'un nom : le dossier (« /nom/… ») et l'adresse exacte (« /nom »). */
const locations = (name: string, body: string) =>
  `  location ^~ /${name}/ {\n${body}  }\n  location = /${name} {\n${body}  }\n`;

/** Corps d'une règle « transmettre » : vers un site PHP (front controller index.php à sa racine) ou un site Node.js (port local). */
function forwardBody(target: Site): string | null {
  if (target.type === 'php') {
    return [
      '    include fastcgi_params;',
      `    fastcgi_param SCRIPT_FILENAME ${target.root_dir}/index.php;`,
      '    fastcgi_param SCRIPT_NAME /index.php;',
      '    fastcgi_param HTTPS $farbound_https;',
      '    fastcgi_read_timeout 600s;',
      `    fastcgi_pass unix:${socketPath(target.php_version ?? '8.3')};`,
      '',
    ].join('\n');
  }
  if (target.type === 'node' && target.port) {
    return [
      `    proxy_pass http://127.0.0.1:${target.port};`,
      '    proxy_http_version 1.1;',
      '    proxy_set_header Host $host;',
      '    proxy_set_header X-Real-IP $remote_addr;',
      '    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;',
      '    proxy_set_header X-Forwarded-Proto $farbound_proto;',
      '    proxy_read_timeout 300s;',
      '',
    ].join('\n');
  }
  return null;
}

/**
 * Règle « tout le reste » (chemin « * ») d'un site statique : le site n'a pas de contenu propre, tout ce qui n'a pas de règle est transmis
 * à un site Node.js ou PHP du panel. Corps de son « location / » ; null s'il n'y en a pas.
 */
export function rootForward(site: Site): string | null {
  const rule = all<SiteRule>("SELECT * FROM site_rules WHERE site_id = ? AND kind = 'forward' AND paths = '*' ORDER BY id LIMIT 1", site.id)[0];
  const target = rule?.target_site_id ? one<Site>('SELECT * FROM sites WHERE id = ?', rule.target_site_id) : undefined;
  return site.type === 'static' && target ? forwardBody(target) : null;
}

/** Bloc nginx des règles du site, placé dans son « server { } » avant ses autres emplacements. */
export function renderRules(site: Site): string {
  const rules = all<SiteRule>('SELECT * FROM site_rules WHERE site_id = ? ORDER BY id', site.id);
  let out = '';
  for (const r of rules) {
    const names = r.paths.split(',').filter((n) => NAME.test(n)); // « * » (tout le reste) est rendu par rootForward()
    if (r.kind === 'block') {
      const code = r.code === 403 ? 403 : 404;
      for (const n of names) out += locations(n, `    return ${code};\n`);
    } else if (r.kind === 'forward' && r.target_site_id) {
      const target = one<Site>('SELECT * FROM sites WHERE id = ?', r.target_site_id);
      const body = target ? forwardBody(target) : null;
      if (body) for (const n of names) out += locations(n, body);
    }
  }
  return out ? `\n  # Règles de chemins (onglet Chemins)\n${out}` : '';
}

/** Ensemble de noms couramment cachés d'un projet CodeIgniter / Laravel servi depuis sa racine. */
export const PRESET_PHP_PROJECT = [
  'app', 'vendor', 'writable', 'tests', 'docs', 'build', 'builds', 'node_modules', 'resources', 'scripts', 'system', 'env', 'storage', 'bootstrap',
  'composer.json', 'composer.lock', 'package.json', 'package-lock.json', 'phpunit.dist.xml', 'preload.php', 'spark', 'artisan', 'LICENSE', 'README.md',
];
