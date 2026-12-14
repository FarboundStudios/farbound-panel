import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { SYSTEM_HELPER, SYSTEM_JOBS_DIR, SYSTEM_RUNNER, SYSTEM_SUDO } from '../config.js';

export interface HelperResult { code: number; stdout: string; stderr: string }

/** Appelle l'assistant root. Les arguments sont validés (liste blanche) des deux côtés : ici et dans l'assistant. */
export function helper(args: string[], timeoutMs = 120_000, input?: string): Promise<HelperResult> {
  const pre = SYSTEM_RUNNER ? SYSTEM_RUNNER.split(' ').filter(Boolean) : [];
  const [cmd, ...cmdArgs] = SYSTEM_SUDO ? ['sudo', '-n', SYSTEM_HELPER, ...args] : [...pre, SYSTEM_HELPER, ...args];
  return new Promise((resolve) => {
    const child = execFile(cmd!, cmdArgs, { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === 'number' ? ((err as unknown as { code: number }).code) : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
    // Les secrets (jeton Cloudflare) passent par l'entrée standard : jamais en argument, visible dans « ps ».
    child.stdin?.end(input ?? '');
  });
}

/** Lance l'assistant et lève une erreur lisible si la commande est refusée ou échoue. */
export async function helperOk(args: string[], timeoutMs?: number, input?: string): Promise<string> {
  const r = await helper(args, timeoutMs, input);
  if (r.code !== 0) throw new Error((r.stderr || r.stdout || `code ${r.code}`).replace(/^farboundpanel-system : /, '').trim().slice(0, 600));
  return r.stdout;
}

const idOk = (id: string) => /^[0-9a-f]{32}$/.test(id);

/** Démarre une tâche de fond (installation de paquets…) et retourne son identifiant. */
export async function startJob(args: string[]): Promise<string> {
  const out = await helperOk(args, 60_000);
  const m = /"job":"([0-9a-f]{32})"/.exec(out);
  if (!m) throw new Error('Réponse inattendue de l’assistant');
  return m[1]!;
}

export interface JobInfo {
  id: string;
  state: 'running' | 'done' | 'failed';
  code?: number;
  command: string;
  log: string;
}

export async function jobInfo(id: string): Promise<JobInfo | null> {
  if (!idOk(id)) return null;
  const read = async (ext: string) => fsp.readFile(path.join(SYSTEM_JOBS_DIR, `${id}.${ext}`), 'utf8').catch(() => null);
  const status = await read('status');
  if (status === null) return null;
  const s = status.trim();
  let log = (await read('log')) ?? '';
  if (log.length > 60_000) log = `…\n${log.slice(-60_000)}`;
  const failed = /^failed:(\d+)$/.exec(s);
  return {
    id,
    state: s === 'done' ? 'done' : failed ? 'failed' : 'running',
    code: failed ? Number(failed[1]) : undefined,
    command: ((await read('cmd')) ?? '').trim(),
    log,
  };
}

/** Résultat secret d'une tâche (ex. identifiants d'un serveur de bases) — lisible par le panel seulement. */
export async function takeResult<T>(id: string): Promise<T | null> {
  if (!idOk(id)) return null;
  const file = path.join(SYSTEM_JOBS_DIR, `${id}.result`);
  const raw = await fsp.readFile(file, 'utf8').catch(() => null);
  if (raw === null) return null;
  await helper(['job-clear', id]).catch(() => undefined);
  try { return JSON.parse(raw) as T; } catch { return null; }
}

export async function recentJobs(limit = 15): Promise<JobInfo[]> {
  const files = await fsp.readdir(SYSTEM_JOBS_DIR).catch(() => [] as string[]);
  const ids = files.filter((f) => f.endsWith('.status')).map((f) => f.slice(0, -7)).filter(idOk);
  const withTime = await Promise.all(ids.map(async (id) => ({ id, t: (await fsp.stat(path.join(SYSTEM_JOBS_DIR, `${id}.status`)).catch(() => null))?.mtimeMs ?? 0 })));
  withTime.sort((a, b) => b.t - a.t);
  const out: JobInfo[] = [];
  for (const { id } of withTime.slice(0, limit)) { const j = await jobInfo(id); if (j) { j.log = j.log.slice(-2000); out.push(j); } }
  return out;
}

/** Le panel ne considère « installé » un composant que si son binaire existe (détection en lecture seule, sans root). */
const BINARIES: Record<string, string[]> = {
  mariadb: ['/usr/bin/mariadbd', '/usr/sbin/mariadbd', '/usr/sbin/mysqld'],
  postgresql: ['/usr/bin/pg_lsclusters', '/usr/lib/postgresql'],
  mail: ['/usr/sbin/postfix', '/usr/sbin/dovecot'],
  ufw: ['/usr/sbin/ufw'],
  certbot: ['/usr/bin/certbot'],
  git: ['/usr/bin/git'],
  java: ['/usr/bin/java'],
  buildtools: ['/usr/local/lib/farboundpanel/spc'],
};
export async function componentStatus(): Promise<Record<string, boolean>> {
  const out: Record<string, boolean> = {};
  for (const [k, files] of Object.entries(BINARIES)) {
    let found = k === 'mail';
    if (k === 'mail') { for (const f of files) found = found && !!(await fsp.stat(f).catch(() => null)); }
    else { for (const f of files) if (await fsp.stat(f).catch(() => null)) { found = true; break; } }
    out[k] = found;
  }
  return out;
}
