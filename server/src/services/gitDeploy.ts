import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR, IS_WINDOWS } from '../config.js';
import { all, db, one, run } from '../db.js';
import { decrypt } from '../secrets.js';
import type { Site } from '../types.js';
import * as deps from './deps.js';
import { restartSite } from './processManager.js';
import { which } from './dbImport.js';

/**
 * Déploiement Git : `git fetch` + `git checkout -f` de la branche choisie dans le dossier du site (les fichiers non suivis — .env,
 * uploads, node_modules — sont conservés), puis installation des dépendances, commande personnalisée et redémarrage.
 */
db.exec(`
CREATE TABLE IF NOT EXISTS site_git (
  site_id INTEGER PRIMARY KEY REFERENCES sites(id) ON DELETE CASCADE,
  repo TEXT NOT NULL, branch TEXT NOT NULL DEFAULT 'main', auth TEXT NOT NULL DEFAULT 'none', token_enc TEXT,
  post_command TEXT NOT NULL DEFAULT '', auto_deps INTEGER NOT NULL DEFAULT 1, auto_restart INTEGER NOT NULL DEFAULT 1, webhook_secret TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS git_deploys (
  id INTEGER PRIMARY KEY AUTOINCREMENT, site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  started INTEGER NOT NULL, finished INTEGER, status TEXT NOT NULL, trigger TEXT NOT NULL, commit_info TEXT NOT NULL DEFAULT '', output TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_git_deploys_site ON git_deploys(site_id, id DESC);
`);

export interface GitConfig { site_id: number; repo: string; branch: string; auth: 'none' | 'token' | 'key'; token_enc: string | null; post_command: string; auto_deps: number; auto_restart: number; webhook_secret: string }
export interface GitDeploy { id: number; site_id: number; started: number; finished: number | null; status: string; trigger: string; commit_info: string; output: string }

const KEYS_DIR = path.join(DATA_DIR, 'gitkeys');
const HOME = path.join(DATA_DIR, 'githome');
const running = new Set<number>();
export const isDeploying = (siteId: number) => running.has(siteId);

/** Seules les adresses https:// et ssh sont acceptées (jamais file://, ext::, ni une option déguisée). */
export const validRepo = (r: string) => /^(https:\/\/[A-Za-z0-9._~:@%/+-]+|ssh:\/\/[A-Za-z0-9._~:@%/+-]+|[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[A-Za-z0-9._~%/+-]+)$/.test(r) && !r.startsWith('-') && r.length <= 300;
export const validBranch = (b: string) => /^[A-Za-z0-9._/-]{1,100}$/.test(b) && !b.startsWith('-') && !b.includes('..');

export const getConfig = (siteId: number) => one<GitConfig>('SELECT * FROM site_git WHERE site_id = ?', siteId);
export const listDeploys = (siteId: number) => all<GitDeploy>('SELECT id, site_id, started, finished, status, trigger, commit_info, output FROM git_deploys WHERE site_id = ? ORDER BY id DESC LIMIT 15', siteId);
export const newSecret = () => crypto.randomBytes(24).toString('hex');

export async function ensureKey(siteId: number): Promise<string> {
  await fsp.mkdir(KEYS_DIR, { recursive: true, mode: 0o700 });
  const key = path.join(KEYS_DIR, String(siteId));
  if (!fs.existsSync(key)) {
    const bin = await which(['ssh-keygen']);
    if (!bin) throw new Error('ssh-keygen introuvable (paquet openssh-client)');
    await new Promise<void>((resolve, reject) => {
      const c = spawn(bin, ['-t', 'ed25519', '-N', '', '-C', `farboundpanel-site-${siteId}`, '-f', key], { stdio: 'ignore' });
      c.on('error', reject); c.on('close', (code) => (code === 0 ? resolve() : reject(new Error('ssh-keygen a échoué'))));
    });
  }
  return (await fsp.readFile(`${key}.pub`, 'utf8')).trim();
}
export const publicKey = (siteId: number) => fs.existsSync(path.join(KEYS_DIR, `${siteId}.pub`)) ? fs.readFileSync(path.join(KEYS_DIR, `${siteId}.pub`), 'utf8').trim() : null;

function sh(cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; shell?: boolean }, log: (l: string) => void, timeoutMs = 600_000): Promise<number> {
  return new Promise((resolve) => {
    log(`$ ${cmd} ${args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}`.replace(/(https:\/\/)[^@\s/]+@/g, '$1***@'));
    const c = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, shell: opts.shell ?? false, detached: !IS_WINDOWS, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let buf = '';
    const feed = (d: Buffer) => { buf += d.toString(); const p = buf.split(/\r?\n/); buf = p.pop() ?? ''; p.forEach(log); };
    c.stdout.on('data', feed); c.stderr.on('data', feed);
    const t = setTimeout(() => { log('Délai dépassé : arrêt.'); try { if (!IS_WINDOWS && c.pid) process.kill(-c.pid, 'SIGKILL'); else c.kill('SIGKILL'); } catch { /* terminé */ } }, timeoutMs);
    c.on('error', (e) => { clearTimeout(t); log(`Erreur : ${e.message}`); resolve(127); });
    c.on('close', (code) => { clearTimeout(t); if (buf) log(buf); resolve(code ?? 1); });
  });
}

/** Lance un déploiement en arrière-plan. Retourne l'identifiant du déploiement. */
export async function startDeploy(site: Site, trigger: 'manual' | 'webhook'): Promise<number> {
  const cfg = getConfig(site.id);
  if (!cfg) throw new Error('Aucun dépôt configuré pour ce site');
  if (running.has(site.id)) throw new Error('Un déploiement est déjà en cours');
  const git = await which(['git']);
  if (!git) throw new Error('git n’est pas installé : Système → Serveurs → Git → Installer');
  running.add(site.id);
  const r = run('INSERT INTO git_deploys (site_id, started, status, trigger) VALUES (?,?,?,?)', site.id, Date.now(), 'running', trigger);
  const id = Number(r.lastInsertRowid);
  let out = '';
  const log = (l: string) => { if (l.trim() && out.length < 40_000) out += `${l.slice(0, 600)}\n`; };

  void (async () => {
    let ok = false, info = '';
    try {
      await fsp.mkdir(HOME, { recursive: true });
      const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '', HOME, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', LANG: 'C.UTF-8' };
      if (cfg.auth === 'token' && cfg.token_enc) {
        // Jeton transmis par variable d'environnement (jamais dans la ligne de commande, donc invisible dans « ps »).
        env.GIT_CONFIG_COUNT = '1'; env.GIT_CONFIG_KEY_0 = 'http.extraHeader';
        env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${Buffer.from(`x-access-token:${decrypt(cfg.token_enc)}`).toString('base64')}`;
      }
      if (cfg.auth === 'key') {
        const key = path.join(KEYS_DIR, String(site.id));
        if (!fs.existsSync(key)) throw new Error('Clé de déploiement absente : ouvrez les réglages Git et enregistrez-les');
        env.GIT_SSH_COMMAND = `ssh -i ${key} -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=${path.join(HOME, 'known_hosts')} -o BatchMode=yes`;
      }
      const safe = ['-c', 'core.hooksPath=/dev/null', '-c', 'protocol.file.allow=never', '-c', 'protocol.ext.allow=never', '-c', 'protocol.allow=user'];
      const g = (...a: string[]) => sh(git, [...safe, ...a], { cwd: site.root_dir, env }, log);

      if (!fs.existsSync(path.join(site.root_dir, '.git'))) { if (await g('init', '-q') !== 0) throw new Error('git init a échoué'); }
      await g('remote', 'remove', 'origin');   // échoue silencieusement s'il n'existe pas
      if (await g('remote', 'add', 'origin', cfg.repo) !== 0) throw new Error('Adresse du dépôt refusée');
      if (await g('fetch', '--prune', '--depth', '100', 'origin', `+refs/heads/${cfg.branch}:refs/remotes/origin/${cfg.branch}`) !== 0) throw new Error('git fetch a échoué : dépôt, branche ou identifiants incorrects ?');
      if (await g('checkout', '-f', '-B', cfg.branch, `origin/${cfg.branch}`) !== 0) throw new Error('git checkout a échoué');
      const head = await new Promise<string>((resolve) => {
        const c = spawn(git, ['log', '-1', '--pretty=%h %s'], { cwd: site.root_dir, env, windowsHide: true });
        let o = ''; c.stdout.on('data', (d: Buffer) => { o += d.toString(); }); c.on('close', () => resolve(o.trim())); c.on('error', () => resolve(''));
      });
      info = head.slice(0, 200);
      log(`✔ ${head}`);

      if (cfg.auto_deps && (fs.existsSync(path.join(site.root_dir, 'package.json')) || fs.existsSync(path.join(site.root_dir, 'composer.json')))) {
        log('— Installation des dépendances —');
        const okDeps = await deps.start(site);
        for (const l of deps.getState(site.id).lines.slice(-40)) log(`  ${l}`);
        if (!okDeps) throw new Error('L’installation des dépendances a échoué');
      }
      if (cfg.post_command.trim()) {
        log('— Commande après déploiement —');
        const code = await sh(cfg.post_command, [], { cwd: site.root_dir, env: { ...env, SITE_DIR: site.root_dir, SITE_DOMAIN: site.domain }, shell: true }, log);
        if (code !== 0) throw new Error(`La commande a échoué (code ${code})`);
      }
      if (cfg.auto_restart && site.type === 'node') { log('— Redémarrage du site —'); await restartSite(site); }
      ok = true; log('✔ Déploiement terminé.');
    } catch (e) {
      log(`✘ ${(e as Error).message}`);
    } finally {
      run('UPDATE git_deploys SET finished = ?, status = ?, commit_info = ?, output = ? WHERE id = ?', Date.now(), ok ? 'ok' : 'error', info, out, id);
      run('DELETE FROM git_deploys WHERE site_id = ? AND id NOT IN (SELECT id FROM git_deploys WHERE site_id = ? ORDER BY id DESC LIMIT 30)', site.id, site.id);
      running.delete(site.id);
    }
  })();
  return id;
}
