import { getSetting, setSetting } from '../db.js';

/**
 * Page affichée à la place du « 502 Bad Gateway » de nginx quand un site Node.js / PHP ne répond pas
 * (site arrêté, planté, délai dépassé). Deux niveaux :
 *   1. `offline.html` à la racine du site (modifiable dans le panel ou déposable par FTP) ;
 *   2. à défaut, la page par défaut du serveur (modifiable par l'administrateur).
 */
export const OFFLINE_FILE = 'offline.html';
export const MAX_OFFLINE_BYTES = 200 * 1024;

export const BUILTIN_OFFLINE_HTML = `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Site momentanément indisponible</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; box-sizing: border-box;
         font: 16px/1.6 system-ui, -apple-system, "Segoe UI", sans-serif; background: #f4f6fb; color: #171b26; }
  main { max-width: 460px; text-align: center; }
  .dot { width: 14px; height: 14px; border-radius: 50%; background: #f5b84b; margin: 0 auto 20px; box-shadow: 0 0 0 8px rgba(245,184,75,.2); }
  h1 { font-size: 24px; margin: 0 0 10px; }
  p { margin: 0; color: #667089; }
  @media (prefers-color-scheme: dark) { body { background: #0b0d12; color: #e6e9f0; } p { color: #8b93a7; } }
</style>
</head>
<body>
<main>
  <div class="dot"></div>
  <h1>Site momentanément indisponible</h1>
  <p>Ce site est en cours de maintenance ou temporairement hors ligne. Merci de réessayer dans quelques instants.</p>
</main>
</body>
</html>
`;

export function defaultOfflineHtml(): string {
  const custom = getSetting('offline.default_html', '');
  return custom.trim() ? custom : BUILTIN_OFFLINE_HTML;
}
export const hasCustomDefault = () => getSetting('offline.default_html', '').trim() !== '';
export const setDefaultOfflineHtml = (html: string) => setSetting('offline.default_html', html);

/** Valide un contenu HTML fourni par un utilisateur (taille, octet nul). Renvoie le texte tel quel. */
export function validateOfflineHtml(html: unknown): string {
  if (typeof html !== 'string' || !html.trim()) throw new Error('Le contenu HTML est vide');
  if (Buffer.byteLength(html, 'utf8') > MAX_OFFLINE_BYTES) throw new Error(`Page trop volumineuse (${MAX_OFFLINE_BYTES / 1024} Ko maximum)`);
  if (html.includes('\u0000')) throw new Error('Caractère invalide dans le HTML');
  return html;
}
