// Test de bout en bout (API) : 2FA, journal d'activité, gestionnaire de fichiers, sauvegardes, surveillance, édition.
// Prérequis : npm run build. Usage : node tests/features-test.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const ED = JSON.parse(fs.readFileSync(path.join(ROOT, 'edition.json'), 'utf8'));   // le test s'adapte à l'édition (officielle ou communautaire)
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-feat-'));
const { codeAt, newSecret } = await import(new URL('file:///' + path.join(ROOT, 'server', 'dist', 'services', 'totp.js').replace(/\\/g, '/')));
const panel = spawn('node', [path.join(ROOT, 'server', 'dist', 'index.js')], { env: { ...process.env, FARBOUND_MOCK: '1', DATA_DIR: dataDir, PORT: '3093', ADMIN_PASSWORD: 'feat-test-123' }, stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (let i = 0; i < 60; i++) { try { await fetch('http://127.0.0.1:3093/api/auth/me'); break; } catch { await sleep(500); } }

let cookie = '';
const api = async (m, p, b, raw) => {
  const headers = { cookie }; if (b !== undefined && !raw) headers['Content-Type'] = 'application/json';
  if (raw) headers['Content-Type'] = raw;
  const res = await fetch('http://127.0.0.1:3093/api' + p, { method: m, headers, body: raw ? b : b !== undefined ? JSON.stringify(b) : undefined });
  const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  const ct = res.headers.get('content-type') ?? '';
  return { status: res.status, body: ct.includes('json') ? await res.json().catch(() => ({})) : Buffer.from(await res.arrayBuffer()) };
};
let pass = 0, fail = 0;
const check = (n, c, x) => { if (c) { pass++; console.log('  ok  ' + n); } else { fail++; console.log('  KO  ' + n + (x ? ' ' + JSON.stringify(x).slice(0, 250) : '')); } };

try {
  // ---- édition (publique) ----
  let r = await api('GET', '/edition'); check(`édition « ${ED.edition} » : lien de don conforme à edition.json`, r.body.edition === ED.edition && r.body.donate === (ED.donate ?? ''), r.body);

  // ---- connexion + 2FA ----
  r = await api('POST', '/auth/login', { username: 'admin', password: 'feat-test-123' }); check('connexion sans 2FA', r.status === 200 && r.body.totp === false, r);
  r = await api('POST', '/auth/2fa/setup'); check('2FA : secret + QR (SVG)', r.status === 200 && /^[A-Z2-7]{32}$/.test(r.body.secret) && r.body.qr.includes('<svg'), r.body.secret);
  const secret = r.body.secret;
  r = await api('POST', '/auth/2fa/enable', { code: '000000' }); check('2FA : mauvais code refusé', r.status === 400, r);
  const step = Math.floor(Date.now() / 30000);
  r = await api('POST', '/auth/2fa/enable', { code: codeAt(secret, step) }); check('2FA : activation + 10 codes de secours', r.status === 200 && r.body.recoveryCodes?.length === 10, r);
  const recovery = r.body.recoveryCodes;
  cookie = '';
  r = await api('POST', '/auth/login', { username: 'admin', password: 'feat-test-123' }); check('connexion : second facteur exigé', r.body.needs_2fa === true && !!r.body.ticket && !cookie, r);
  const ticket = r.body.ticket;
  r = await api('POST', '/auth/login/2fa', { ticket, code: '123456' }); check('2FA : mauvais code refusé (sans session)', r.status === 401 && !cookie, r);
  r = await api('POST', '/auth/login/2fa', { ticket, code: recovery[0] }); check('2FA : code de secours accepté', r.status === 200 && !!cookie, r);
  cookie = ''; r = await api('POST', '/auth/login', { username: 'admin', password: 'feat-test-123' });
  r = await api('POST', '/auth/login/2fa', { ticket: r.body.ticket, code: recovery[0] }); check('2FA : code de secours à usage unique', r.status === 401, r);
  cookie = ''; r = await api('POST', '/auth/login', { username: 'admin', password: 'feat-test-123' });
  r = await api('POST', '/auth/login/2fa', { ticket: r.body.ticket, code: codeAt(secret, step + 1) }); check('2FA : code TOTP accepté', r.status === 200 && r.body.totp === true, r);
  r = await api('POST', '/auth/2fa/disable', { password: 'feat-test-123', code: recovery[1] }); check('2FA : désactivation (mot de passe + code)', r.status === 200, r);
  cookie = ''; r = await api('POST', '/auth/login', { username: 'admin', password: 'feat-test-123' }); check('connexion directe après désactivation', r.status === 200 && !r.body.needs_2fa, r);

  // ---- site + fichiers ----
  const site = (await api('POST', '/sites', { name: 'f', domain: 'files.exemple.com', type: 'static' })).body;
  const F = `/sites/${site.id}/files`;
  r = await api('PUT', `${F}/content`, { path: 'index.html', content: '<h1>salut é</h1>' }); check('fichiers : création / enregistrement', r.status === 200, r);
  r = await api('GET', `${F}/content?path=index.html`); check('fichiers : lecture (UTF-8)', r.body.content === '<h1>salut é</h1>', r);
  r = await api('POST', `${F}/mkdir`, { path: 'assets' }); check('fichiers : nouveau dossier', r.status === 200, r);
  r = await api('POST', `${F}/upload?path=assets&name=data.bin`, Buffer.from([0, 1, 2, 3, 255]), 'application/x-file-upload'); check('fichiers : envoi (flux brut)', r.status === 200 && r.body.size === 5, r);
  r = await api('GET', `${F}/download?path=assets/data.bin`); check('fichiers : téléchargement identique', r.status === 200 && Buffer.compare(r.body, Buffer.from([0, 1, 2, 3, 255])) === 0, r.status);
  r = await api('GET', `${F}/content?path=assets/data.bin`); check('fichiers : binaire refusé dans l’éditeur', r.status === 400, r);
  r = await api('POST', `${F}/rename`, { from: 'index.html', to: 'accueil.html' }); check('fichiers : renommer', r.status === 200, r);
  r = await api('GET', `${F}?path=`); check('fichiers : liste (dossiers d’abord)', r.body.entries?.[0]?.name === 'assets' && r.body.entries.some((e) => e.name === 'accueil.html'), r.body);
  for (const bad of ['../../etc/passwd', '..', 'a/../../x', '/etc/passwd', 'assets/../../..']) {
    r = await api('GET', `${F}/content?path=${encodeURIComponent(bad)}`); check(`traversée refusée : ${bad}`, r.status >= 400 && !r.body.content, r.status);
  }
  r = await api('PUT', `${F}/content`, { path: '../evil.txt', content: 'x' }); check('écriture hors du site refusée', r.status >= 400 && !fs.existsSync(path.join(dataDir, 'sites', 'evil.txt')), r);
  r = await api('POST', `${F}/rename`, { from: 'accueil.html', to: '../sorti.html' }); check('déplacement hors du site refusé', r.status >= 400, r);
  r = await api('DELETE', F, { path: '' }); check('suppression de la racine refusée', r.status >= 400, r);
  let linked = false;
  try { fs.symlinkSync(os.tmpdir(), path.join(dataDir, 'sites', 'files.exemple.com', 'lien')); linked = true; } catch { /* pas de droit de créer un lien (Windows) */ }
  if (linked) {
    r = await api('GET', `${F}?path=lien`); check('lien symbolique vers l’extérieur : listing refusé', r.status >= 400, r);
    r = await api('DELETE', F, { path: 'lien' }); check('suppression du lien sans toucher la cible', r.status === 200 && fs.existsSync(os.tmpdir()), r);
  } else console.log('  --  (lien symbolique non testable sur cet OS)');
  r = await api('DELETE', F, { path: 'assets' }); check('suppression d’un dossier', r.status === 200, r);

  // ---- sauvegardes ----
  r = await api('POST', '/backups', { panel: true, sites: 'all', databases: 'all' }); check('sauvegarde : lancement', r.status === 200, r);
  let st; for (let i = 0; i < 60; i++) { await sleep(500); st = (await api('GET', '/backups/state')).body; if (!st.running) break; }
  check('sauvegarde : terminée avec succès', st.ok === true, st);
  r = await api('GET', '/backups'); const b = r.body.backups[0];
  check('sauvegarde : listée avec son contenu', b && b.manifest.panel && b.manifest.sites.some((s) => s.domain === 'files.exemple.com'), r.body.backups);
  r = await api('GET', `/backups/${b.name}/download`); check('sauvegarde : téléchargement (tar)', r.status === 200 && r.body.length === b.size, r.status);
  r = await api('GET', '/backups/evil.tar/download'); check('sauvegarde : nom invalide refusé', r.status >= 400, r.status);
  await api('DELETE', F, { path: 'accueil.html' });
  r = await api('POST', `/backups/${b.name}/restore`, { type: 'site', domain: 'files.exemple.com' }); check('restauration d’un site', r.status === 200, r);
  check('restauration : fichier de retour', fs.existsSync(path.join(dataDir, 'sites', 'files.exemple.com', 'accueil.html')));
  r = await api('PUT', '/backups/settings', { enabled: true, schedule: '0 3 * * *', keep: 3, panel: true, sites: 'all', databases: 'all' }); check('sauvegarde auto : réglages', r.status === 200 && !!r.body.next, r);
  r = await api('PUT', '/backups/settings', { enabled: true, schedule: 'pas cron', keep: 3, panel: true, sites: 'all', databases: 'all' }); check('sauvegarde auto : cron invalide refusé', r.status === 400, r);
  r = await api('DELETE', `/backups/${b.name}`); check('sauvegarde : suppression', r.status === 200, r);

  // ---- surveillance ----
  r = await api('GET', '/monitor/overview'); check('surveillance : vue d’ensemble', r.status === 200 && typeof r.body.now.mem === 'number' && Array.isArray(r.body.series), r.status);
  r = await api('PUT', '/monitor/config', { webhook: 'http://pas-https', email: '', disk: 90, mem: 95, certDays: 14, notify: { siteDown: true, resources: true, certs: true, backups: true } }); check('surveillance : webhook non-https refusé', r.status === 400, r);
  r = await api('PUT', '/monitor/config', { webhook: 'https://discord.com/api/webhooks/1/x', email: 'moi@exemple.com', disk: 85, mem: 90, certDays: 10, notify: { siteDown: true, resources: false, certs: true, backups: true } }); check('surveillance : réglages enregistrés', r.status === 200 && r.body.config.disk === 85, r);
  r = await api('PUT', `/monitor/sites/${site.id}`, { enabled: false, path: '/sante', expect: '200' }); check('surveillance : réglage d’un site', r.status === 200, r);
  r = await api('PUT', `/monitor/sites/${site.id}`, { enabled: true, path: 'sans-slash', expect: '' }); check('surveillance : chemin invalide refusé', r.status === 400, r);

  // ---- git (sans dépôt) + journal d'activité ----
  r = await api('GET', `/sites/${site.id}/git`); check('git : état sans configuration', r.status === 200 && r.body.config === null, r.status);
  r = await api('PUT', `/sites/${site.id}/git`, { repo: 'file:///etc', branch: 'main', auth: 'none' }); check('git : file:// refusé', r.status === 400, r);
  r = await api('PUT', `/sites/${site.id}/git`, { repo: '--upload-pack=evil', branch: 'main', auth: 'none' }); check('git : option déguisée refusée', r.status === 400, r);
  r = await api('PUT', `/sites/${site.id}/git`, { repo: 'https://github.com/octocat/Hello-World.git', branch: 'master', auth: 'none' }); check('git : configuration enregistrée', r.status === 200 && r.body.webhookPath?.startsWith('/api/hooks/git/'), r.body.webhookPath);
  const hook = r.body.webhookPath;
  r = await api('POST', hook.replace('/api', '') + 'x', {}); check('webhook : mauvais secret → 404', r.status === 404, r.status);
  r = await api('POST', hook.replace('/api', ''), { zen: 'Keep it logically awesome.' }); check('webhook : ping ignoré', r.body.ignored === 'ping', r.body);
  r = await api('POST', hook.replace('/api', ''), { ref: 'refs/heads/autre' }); check('webhook : autre branche ignorée', /branche/.test(r.body.ignored ?? ''), r.body);
  r = await api('GET', '/activity?limit=200'); const actions = r.body.map((a) => a.action);
  check('journal : connexions, 2FA, fichiers, sauvegardes, git', ['Connexion', 'Connexion (2FA)', 'Double authentification activée', 'Création de site', 'Sauvegarde lancée'].every((x) => actions.includes(x)), actions.slice(0, 30));
  check('journal : cible lisible (domaine)', r.body.some((a) => a.target === 'files.exemple.com'), null);
  check('journal : aucun secret enregistré', !JSON.stringify(r.body).includes('feat-test-123') && !JSON.stringify(r.body).includes(secret), null);
  r = await api('GET', '/activity?q=2FA'); check('journal : recherche', r.body.length > 0 && r.body.every((a) => /2FA|Double/i.test(a.action + a.target + a.username)), r.body.length);

  // ---- mise à jour (édition officielle : désactivée) ----
  r = await api('GET', '/update'); check('mise à jour : active seulement si edition.json donne un dépôt', r.body.enabled === !!ED.repo && r.body.available === false, r.body);
} finally {
  panel.kill(); await sleep(800);
  try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch { /* verrou Windows */ }
}
console.log(`\nrésultat : ${pass} ok, ${fail} ko`); process.exit(fail ? 1 : 0);
