import { getSetting, setSetting } from '../db.js';

/**
 * WAF léger exécuté par nginx lui-même (aucun module à installer) : des `map` à expressions régulières
 * inspectent l'URL (brute ou décodée), l'User-Agent et la méthode. Le corps des requêtes POST n'est PAS inspecté.
 *
 * Contraintes d'écriture des motifs : ils sont placés entre guillemets dans la config nginx, donc ni guillemet,
 * ni antislash littéral (`\\`), ni `\n` `\r` `\t` `\'` ne doivent apparaître (nginx les réinterpréterait).
 */
const S = '(\\s|%20|\\+)'; // espace, %20 ou +

export interface WafCategory {
  id: string;
  label: string;
  description: string;
  /** Variable nginx inspectée. */
  source: '$request_uri' | '$uri' | '$http_user_agent' | '$request_method';
  patterns: string[];
}

export const WAF_CATEGORIES: WafCategory[] = [
  {
    id: 'sqli',
    label: 'Injections SQL',
    description: 'UNION SELECT, OR 1=1, SLEEP(), information_schema…',
    source: '$request_uri',
    patterns: [
      `union${S}+(all${S}+)?select`,
      `select${S}+.{1,80}${S}+from${S}`,
      `insert${S}+into${S}`,
      `delete${S}+from${S}`,
      `drop${S}+(table|database)`,
      `update${S}+[a-z0-9_.]+${S}+set${S}`,
      `(or|and)${S}+[0-9]+${S}*(=|%3d)${S}*[0-9]+`,
      `(%27|')${S}*(or|and|union)${S}`,
      `(sleep|pg_sleep)\\(${S}*[0-9]`,
      `benchmark\\(`,
      `waitfor${S}+delay`,
      `information_schema`,
      `load_file\\(`,
      `into${S}+(out|dump)file`,
    ],
  },
  {
    id: 'xss',
    label: 'Cross-site scripting',
    description: 'Balises <script>, gestionnaires onerror=, javascript:…',
    source: '$request_uri',
    patterns: [
      `(<|%3c)${S}*(/|%2f)?${S}*(script|img|svg|iframe|object|embed|body|link|style|meta|base|form|input|marquee|details|video|audio)`,
      `javascript(:|%3a)`,
      `on(error|load|click|mouseover|focus|toggle|start)${S}*(=|%3d)`,
      `document(\\.|%2e)(cookie|location|write)`,
      `(alert|prompt|confirm)(\\(|%28)`,
    ],
  },
  {
    id: 'trav',
    label: 'Traversée de répertoires / LFI',
    description: '../, %2e%2e/, /etc/passwd, octet nul…',
    source: '$request_uri',
    patterns: [
      `\\.\\.(/|%2f|%5c)`,
      `%2e%2e(/|%2f|%5c)`,
      `\\.%2e(/|%2f|%5c)`,
      `%2e\\.(/|%2f|%5c)`,
      `/etc/(passwd|shadow|hosts)`,
      `/proc/self`,
      `(boot|win)\\.ini`,
      `%00`,
    ],
  },
  {
    id: 'rce',
    label: 'Exécution de commandes / code',
    description: '; cat, | wget, eval(, php://filter, jndi:ldap…',
    source: '$request_uri',
    patterns: [
      `(;|%3b|\\||%7c|&&|%26%26|%60|\\$\\(|%24%28)${S}*(cat|ls|wget|curl|bash|sh|nc|ncat|powershell|chmod|whoami|id|uname|python|perl|php)(${S}|;|%3b|\\||\\)|%29|%60|$)`,
      `(base64_decode|eval|system|passthru|shell_exec|assert|phpinfo|proc_open|popen)${S}*(\\(|%28)`,
      `jndi(:|%3a)(ldap|rmi|dns|ldaps|iiop)`,
      `/bin/(ba)?sh`,
      `cmd(\\.exe)?${S}*(/c|%2fc)`,
      `(php|expect|phar|zip)(:|%3a)(//|%2f%2f)`,
    ],
  },
  {
    id: 'files',
    label: 'Fichiers sensibles',
    description: '.env, .git, wp-config.php, sauvegardes SQL, phpMyAdmin…',
    source: '$uri',
    patterns: [
      `(^|/)(\\.env[a-z0-9._-]*|\\.git(/|$)|\\.svn(/|$)|\\.hg(/|$)|\\.htaccess|\\.htpasswd|\\.ds_store|\\.npmrc|\\.bash_history|id_rsa|id_dsa)`,
      `(^|/)(wp-config\\.php[a-z.~]*|composer\\.(json|lock)|package(-lock)?\\.json|yarn\\.lock|docker-compose\\.ya?ml|dockerfile)$`,
      `(^|/)(dump|backup|db|database)\\.(sql|zip|tar|gz|7z|bak)$`,
      `(^|/)(phpmyadmin|pma|adminer\\.php|phpinfo\\.php|xmlrpc\\.php|server-status)`,
      `(^|/)actuator/(env|heapdump)`,
    ],
  },
  {
    id: 'scan',
    label: 'Scanners et outils d’attaque',
    description: 'User-Agent sqlmap, nikto, nmap, nuclei, masscan…',
    source: '$http_user_agent',
    patterns: [`(sqlmap|nikto|nmap|masscan|acunetix|nessus|wpscan|dirbuster|gobuster|havij|zgrab|nuclei|whatweb|fimap|openvas|w3af|burpcollaborator)`],
  },
  {
    id: 'method',
    label: 'Méthodes HTTP dangereuses',
    description: 'TRACE, TRACK, CONNECT, DEBUG',
    source: '$request_method',
    patterns: [`^(TRACE|TRACK|CONNECT|DEBUG)$`],
  },
];

export const WAF_IDS = WAF_CATEGORIES.map((c) => c.id);

export function enabledCategories(): string[] {
  const raw = getSetting('waf.categories', WAF_IDS.join(','));
  return raw.split(',').filter((id) => WAF_IDS.includes(id));
}
export function setEnabledCategories(ids: string[]) {
  setSetting('waf.categories', ids.filter((id) => WAF_IDS.includes(id)).join(','));
}

const forbidden = /\\[nrt"'\\]|"/;
for (const c of WAF_CATEGORIES) for (const p of c.patterns) {
  if (forbidden.test(p)) throw new Error(`Motif WAF incompatible avec la syntaxe nginx : ${p}`);
}

/** Variable nginx d'une catégorie. */
export const wafVar = (id: string) => `$farbound_waf_${id}`;

/** Bloc `http {}` : maps d'inspection + format de log. Les catégories désactivées renvoient toujours « vide ». */
export function renderWafBase(enabled: string[]): string {
  const maps = WAF_CATEGORIES.map((c) => {
    const keys = enabled.includes(c.id) ? c.patterns.map((p) => `  "~*${p}" "${c.id} ";`).join('\n') : '';
    return `map ${c.source} ${wafVar(c.id)} {\n  default "";\n${keys}${keys ? '\n' : ''}}`;
  });
  const joined = WAF_CATEGORIES.map((c) => wafVar(c.id)).join('');
  return `${maps.join('\n')}

map "${joined}" $farbound_waf_hit {
  default 1;
  ""      0;
}

log_format farbound_waf '$time_iso8601 $remote_addr "$request_method $host$request_uri" cat=[${joined}] ua="$http_user_agent"';
`;
}
