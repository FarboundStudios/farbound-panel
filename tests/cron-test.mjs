// Test de bout en bout des tâches planifiées (API). Prérequis : npm run build. Usage : node tests/cron-test.mjs
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs'; import path from 'node:path';
import os from 'node:os';
const ROOT = path.resolve(import.meta.dirname, '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-cron-'));
// serveur cible : renvoie les en-têtes et le corps reçus
let seen = null;
const target = http.createServer((req, res) => { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => { seen = { method: req.method, auth: req.headers['x-api-key'], ct: req.headers['content-type'], body: b }; res.statusCode = req.url === '/fail' ? 500 : 200; res.end('reçu ' + req.url); }); }).listen(3099, '127.0.0.1');
const panel = spawn('node', [path.join(ROOT, 'server', 'dist', 'index.js')], { env: { ...process.env, FARBOUND_MOCK: '1', DATA_DIR: dataDir, PORT: '3094', ADMIN_PASSWORD: 'cron-123' }, stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (let i = 0; i < 40; i++) { try { await fetch('http://127.0.0.1:3094/api/auth/me'); break; } catch { await sleep(500); } }
let cookie = '';
const api = async (m, p, b) => { const res = await fetch('http://127.0.0.1:3094/api' + p, { method: m, headers: { ...(b ? { 'Content-Type': 'application/json' } : {}), cookie }, body: b ? JSON.stringify(b) : undefined }); const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0]; return { status: res.status, body: await res.json().catch(() => ({})) }; };
let pass = 0, fail = 0;
const check = (n, c, x) => { if (c) { pass++; console.log('  ok  ' + n); } else { fail++; console.log('  KO  ' + n + (x ? ' ' + JSON.stringify(x).slice(0, 300) : '')); } };
try {
  await api('POST', '/auth/login', { username: 'admin', password: 'cron-123' });
  let r = await api('POST', '/cron/preview', { schedule: '*/15 9-17 * * mon-fri' }); check('aperçu : 5 prochaines exécutions', r.status === 200 && r.body.next.length === 5, r);
  r = await api('POST', '/cron/preview', { schedule: '61 * * * *' }); check('expression invalide refusée', r.status === 400, r);
  r = await api('POST', '/cron/preview', { schedule: '@daily' }); check('@daily accepté', r.status === 200, r);
  const url = { url: 'http://127.0.0.1:3099/hook', method: 'POST', headers: [{ name: 'X-Api-Key', value: 'secret-123' }, { name: 'Content-Type', value: 'application/json' }], body: '{"a":1}', expect: '200,204', follow_redirects: true, verify_tls: true };
  r = await api('POST', '/cron/tasks', { name: 'webhook', kind: 'url', schedule: '*/5 * * * *', url }); check('tâche URL créée', r.status === 200 && r.body.next_run > Date.now(), r);
  const id = r.body.id;
  r = await api('POST', `/cron/tasks/${id}/run`); check('exécution immédiate lancée', r.status === 200, r); await sleep(800);
  check('requête reçue avec méthode, en-tête perso et corps', seen && seen.method === 'POST' && seen.auth === 'secret-123' && seen.ct === 'application/json' && seen.body === '{"a":1}', seen);
  r = await api('GET', `/cron/tasks/${id}/runs`); check('historique : succès', r.body[0]?.status === 'ok' && /HTTP 200/.test(r.body[0].output), r.body);
  r = await api('POST', '/cron/tasks', { name: 'echec', kind: 'url', schedule: '0 * * * *', url: { ...url, url: 'http://127.0.0.1:3099/fail', method: 'GET', headers: [], body: '' } });
  await api('POST', `/cron/tasks/${r.body.id}/run`); await sleep(800);
  r = await api('GET', `/cron/tasks/${r.body.id}/runs`); check('code 500 inattendu = échec', r.body[0]?.status === 'error', r.body);
  r = await api('POST', '/cron/tasks', { name: 'x', kind: 'url', schedule: '* * * * *', url: { ...url, headers: [{ name: 'Host', value: 'evil' }] } }); check('en-tête Host interdit', r.status === 400, r);
  r = await api('POST', '/cron/tasks', { name: 'x', kind: 'url', schedule: '* * * * *', url: { ...url, headers: [{ name: 'X-A', value: 'a\r\nB: c' }] } }); check('injection CRLF refusée', r.status === 400, r);
  r = await api('POST', '/cron/tasks', { name: 'x', kind: 'url', schedule: '* * * * *', url: { ...url, url: 'file:///etc/passwd' } }); check('schéma file:// refusé', r.status === 400, r);
  const site = (await api('POST', '/sites', { name: 's', domain: 'cron.exemple.com', type: 'static' })).body;
  r = await api('POST', '/cron/tasks', { name: 'cmd', kind: 'command', site_id: site.id, schedule: '0 3 * * *', command: 'echo bonjour-cron' }); check('tâche commande créée', r.status === 200, r);
  await api('POST', `/cron/tasks/${r.body.id}/run`); await sleep(1500);
  const runs = (await api('GET', `/cron/tasks/${r.body.id}/runs`)).body; check('commande exécutée dans le site', runs[0]?.status === 'ok' && /bonjour-cron/.test(runs[0].output), runs);
  r = await api('POST', '/cron/tasks', { name: 'cmd', kind: 'command', schedule: '0 3 * * *', command: 'echo x' }); check('commande sans site refusée', r.status === 400, r);
  r = await api('POST', '/cron/tasks', { name: 'lent', kind: 'command', site_id: site.id, schedule: '0 3 * * *', command: process.platform === 'win32' ? 'ping -n 30 127.0.0.1' : 'sleep 30', timeout_s: 1 });
  await api('POST', `/cron/tasks/${r.body.id}/run`); await sleep(5500);
  const lr = (await api('GET', `/cron/tasks/${r.body.id}/runs`)).body; check('délai dépassé : processus arrêté (timeout)', lr[0]?.status === 'timeout', lr);
  r = await api('POST', `/cron/tasks/${id}/toggle`); check('désactivation', r.body.enabled === false && r.body.next_run === null, r.body);
  r = await api('GET', '/cron/tasks'); check("liste des tâches", r.body.length === 4, r.body.length);
  r = await api('DELETE', `/cron/tasks/${id}`); check('suppression', r.status === 200, r);
} finally { panel.kill(); target.close(); await sleep(800); try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch { /* verrou Windows : dossier temporaire laissé */ } }
console.log(`\nrésultat : ${pass} ok, ${fail} ko`); process.exit(fail ? 1 : 0);
