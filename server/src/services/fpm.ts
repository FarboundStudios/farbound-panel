import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FPM_SOCKET_GROUP, LOG_DIR, RUN_DIR } from '../config.js';
import { all } from '../db.js';
import { aptSocket, isAptManaged } from './aptPhp.js';
import { readConfig, renderIni } from './phpConfig.js';
import { phpForMinor, phpSupported } from './runtimes.js';

/** Un processus php-fpm par branche (8.3, 8.4…), lancé et surveillé par le panel. */
interface Proc {
  child: ChildProcess;
  version: string;
  stopping: boolean;
  restarts: number;
}
const procs = new Map<string, Proc>();

/** PHP installé par apt : géré par systemd (pool « farboundpanel » créé par l'assistant), pas par le panel. */
export const socketPath = (minor: string) => (isAptManaged(minor) ? aptSocket(minor) : path.join(RUN_DIR, `php-${minor}.sock`));
export const isRunning = (minor: string) => procs.has(minor);
export const runningVersion = (minor: string) => procs.get(minor)?.version ?? null;

/** Processus PHP simultanés maximum : ~96 Mo de RAM par processus de réserve, entre 2 et 20 (petits serveurs : peu de processus, à la demande). */
export const maxChildren = () => Math.max(2, Math.min(20, Math.floor(os.totalmem() / 1048576 / 96)));

function renderConf(minor: string): string {
  const sock = socketPath(minor);
  const perms = FPM_SOCKET_GROUP
    ? `listen.group = ${FPM_SOCKET_GROUP}\nlisten.mode = 0660`
    : '; Aucun FPM_SOCKET_GROUP défini : le socket est accessible à tous les utilisateurs locaux\nlisten.mode = 0666';
  return `[global]
daemonize = no
error_log = ${path.join(LOG_DIR, `php-fpm-${minor}.log`)}

[www]
listen = ${sock}
${perms}
pm = ondemand
pm.max_children = ${maxChildren()}
pm.process_idle_timeout = 10s
pm.max_requests = 500
catch_workers_output = yes
clear_env = yes
`;
}

export async function ensure(minor: string): Promise<void> {
  if (!phpSupported() || procs.has(minor) || isAptManaged(minor)) return;
  const inst = phpForMinor(minor);
  if (!inst) return;
  await fsp.mkdir(RUN_DIR, { recursive: true });
  await fsp.mkdir(LOG_DIR, { recursive: true });
  const conf = path.join(RUN_DIR, `php-${minor}.conf`);
  const ini = path.join(RUN_DIR, `php-${minor}.ini`);
  await fsp.writeFile(conf, renderConf(minor));
  await fsp.writeFile(ini, renderIni(readConfig(minor)));
  await fsp.rm(socketPath(minor), { force: true });

  // Descripteur ouvert de façon SYNCHRONE : un flux fs.WriteStream pas encore ouvert est refusé par spawn()
  // (ERR_INVALID_ARG_VALUE), ce qui empêchait php-fpm de démarrer.
  const logPath = path.join(LOG_DIR, `php-fpm-${minor}.log`);
  const fd = fs.openSync(logPath, 'a');
  const note = (msg: string) => { try { fs.appendFileSync(logPath, `[panel ${new Date().toISOString()}] ${msg}\n`); } catch { /* journal indisponible */ } };
  let child: ChildProcess;
  try {
    child = spawn(path.join(inst.dir, 'bin', 'php-fpm'), ['-F', '-y', conf, '-c', ini], { stdio: ['ignore', fd, fd] });
  } finally {
    fs.closeSync(fd); // le processus enfant a sa propre copie du descripteur
  }
  const proc: Proc = { child, version: inst.version, stopping: false, restarts: procs.get(minor)?.restarts ?? 0 };
  procs.set(minor, proc);
  child.on('error', (e) => { note(`impossible de lancer php-fpm : ${e.message}`); console.error(`[php-fpm ${minor}] ${e.message}`); procs.delete(minor); });
  child.on('exit', (code, signal) => {
    if (!proc.stopping) { note(`php-fpm arrêté (code ${code ?? '-'}, signal ${signal ?? '-'})`); console.error(`[php-fpm ${minor}] arrêté (code ${code ?? '-'}, signal ${signal ?? '-'})`); }
    if (procs.get(minor) === proc) procs.delete(minor);
    if (!proc.stopping && proc.restarts < 5) {
      setTimeout(() => void ensure(minor).then(() => { const p = procs.get(minor); if (p) p.restarts = proc.restarts + 1; }), 2000);
    }
  });
}

export async function stop(minor: string): Promise<void> {
  const p = procs.get(minor);
  if (!p) return;
  p.stopping = true;
  const exited = new Promise<void>((r) => p.child.once('exit', () => r()));
  p.child.kill('SIGTERM');
  const t = setTimeout(() => p.child.kill('SIGKILL'), 5000);
  await exited;
  clearTimeout(t);
  procs.delete(minor);
}

export async function restart(minor: string): Promise<void> {
  await stop(minor);
  await ensure(minor);
}

/** Aligne les processus sur les sites PHP existants : démarre ceux qui manquent, arrête les inutilisés. */
export async function reconcile(): Promise<void> {
  if (!phpSupported()) return;
  const needed = new Set(all<{ v: string }>("SELECT DISTINCT php_version v FROM sites WHERE type = 'php' AND php_version IS NOT NULL").map((r) => r.v));
  // Les échecs sont journalisés (et non avalés) : un php-fpm qui ne démarre pas doit se voir dans « farboundpanel logs ».
  for (const minor of needed) await ensure(minor).catch((e: Error) => console.error(`[php-fpm ${minor}] démarrage impossible : ${e.message}`));
  for (const minor of [...procs.keys()]) if (!needed.has(minor)) await stop(minor);
}

export async function stopAll(): Promise<void> {
  await Promise.all([...procs.keys()].map((m) => stop(m)));
}
