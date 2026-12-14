import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR, IS_WINDOWS } from '../config.js';
import type { Site } from '../types.js';
import { appendLog } from './processManager.js';
import { nodeBinDir, phpForMinor } from './runtimes.js';

/** Installation des dépendances d'un site en un clic : npm (package.json) et/ou Composer (composer.json). */
export interface DepsState { running: boolean; startedAt: number | null; ok: boolean | null; lines: string[] }
const states = new Map<number, DepsState>();
const MAX_LINES = 400;
const TIMEOUT_MS = 15 * 60_000;
const COMPOSER_URL = 'https://getcomposer.org/download/latest-stable/composer.phar';

export const getState = (id: number): DepsState => states.get(id) ?? { running: false, startedAt: null, ok: null, lines: [] };

export function detect(site: Site): { npm: boolean; composer: boolean } {
  return { npm: fs.existsSync(path.join(site.root_dir, 'package.json')), composer: fs.existsSync(path.join(site.root_dir, 'composer.json')) };
}

/** composer.phar téléchargé une fois, vérifié par la somme SHA-256 publiée par getcomposer.org (HTTPS). */
async function ensureComposer(log: (l: string) => void): Promise<string> {
  const dir = path.join(DATA_DIR, 'tools');
  const file = path.join(dir, 'composer.phar');
  if (fs.existsSync(file) && Date.now() - fs.statSync(file).mtimeMs < 30 * 86400_000) return file;
  log('Téléchargement de Composer…');
  await fsp.mkdir(dir, { recursive: true });
  const [bin, sum] = await Promise.all([fetch(COMPOSER_URL, { signal: AbortSignal.timeout(60_000) }), fetch(`${COMPOSER_URL}.sha256sum`, { signal: AbortSignal.timeout(30_000) })]);
  if (!bin.ok || !sum.ok) throw new Error('Téléchargement de Composer impossible');
  const buf = Buffer.from(await bin.arrayBuffer());
  const expected = (await sum.text()).trim().split(/\s+/)[0]!.toLowerCase();
  const actual = crypto.createHash('sha256').update(buf).digest('hex');
  if (expected !== actual) throw new Error('Somme de contrôle de Composer invalide : installation annulée');
  await fsp.writeFile(`${file}.tmp`, buf, { mode: 0o644 });
  await fsp.rename(`${file}.tmp`, file);
  log('Composer vérifié (SHA-256).');
  return file;
}

function runStep(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, shell: boolean, log: (l: string) => void): Promise<number> {
  return new Promise((resolve) => {
    log(`$ ${cmd} ${args.join(' ')}`);
    const child = spawn(cmd, args, { cwd, env, shell, detached: !IS_WINDOWS, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let buf = '';
    const feed = (d: Buffer) => { buf += d.toString(); const parts = buf.split(/\r?\n/); buf = parts.pop() ?? ''; parts.forEach(log); };
    child.stdout.on('data', feed); child.stderr.on('data', feed);
    const kill = () => { try { if (!IS_WINDOWS && child.pid) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch { /* terminé */ } };
    const t = setTimeout(() => { log('Délai de 15 minutes dépassé : arrêt.'); kill(); }, TIMEOUT_MS);
    child.on('error', (e) => { clearTimeout(t); log(`Erreur : ${e.message}`); resolve(127); });
    child.on('close', (code) => { clearTimeout(t); if (buf) log(buf); resolve(code ?? 1); });
  });
}

export function start(site: Site): Promise<boolean> {
  const cur = getState(site.id);
  if (cur.running) throw new Error('Une installation est déjà en cours');
  const found = detect(site);
  if (!found.npm && !found.composer) throw new Error('Aucun package.json ni composer.json à la racine du site (envoyez vos fichiers par FTP d’abord)');
  const state: DepsState = { running: true, startedAt: Date.now(), ok: null, lines: [] };
  states.set(site.id, state);
  const log = (l: string) => {
    if (!l.trim()) return;
    state.lines.push(l.slice(0, 500));
    if (state.lines.length > MAX_LINES) state.lines.shift();
    appendLog(site.id, 'out', l.slice(0, 500));
  };

  const nodeBin = site.node_version ? nodeBinDir(site.node_version) : null;
  const env: NodeJS.ProcessEnv = {
    PATH: `${nodeBin ? nodeBin + path.delimiter : ''}${process.env.PATH ?? ''}`, HOME: DATA_DIR, LANG: process.env.LANG ?? 'C.UTF-8', CI: 'true', COMPOSER_HOME: path.join(DATA_DIR, 'tools', 'composer-home'),
    ...(IS_WINDOWS ? { SystemRoot: process.env.SystemRoot ?? '', TEMP: process.env.TEMP ?? '' } : {}),
  };

  return (async () => {
    let ok = true;
    try {
      if (found.npm) ok = (await runStep('npm', ['install', '--no-audit', '--no-fund'], site.root_dir, env, true, log)) === 0;
      if (ok && found.composer) {
        const inst = site.php_version ? phpForMinor(site.php_version) : undefined;
        if (!inst) throw new Error(`Composer a besoin du PHP du panel (${site.php_version ?? 'aucune version choisie'} n’est pas installé dans « Versions PHP / Node »)`);
        const phar = await ensureComposer(log);
        ok = (await runStep(path.join(inst.dir, 'bin', 'php'), [phar, 'install', '--no-interaction', '--no-dev', '--optimize-autoloader', '--no-progress'], site.root_dir, env, false, log)) === 0;
      }
    } catch (e) {
      ok = false;
      log(`Erreur : ${(e as Error).message}`);
    }
    log(ok ? '✔ Dépendances installées.' : '✘ L’installation a échoué (voir ci-dessus).');
    state.running = false; state.ok = ok;
    return ok;
  })();
}
