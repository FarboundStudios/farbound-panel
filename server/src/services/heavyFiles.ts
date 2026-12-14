import fsp from 'node:fs/promises';
import path from 'node:path';

/** Analyse de l'espace disque d'un site : fichiers et dossiers les plus lourds. */
export interface HeavyReport {
  scannedAt: number; total: number; files: number; truncated: boolean; excluded: string[];
  topFiles: { path: string; size: number; mtime: number }[];
  topDirs: { path: string; size: number }[];
}

const MAX_ENTRIES = 1_500_000;      // au-delà, le résultat est partiel (indiqué à l'utilisateur)
const MAX_MS = 90_000;
const KEEP_FILES = 100;
const DIR_DEPTH = 3;                // dossiers cumulés jusqu'à 3 niveaux

const cache = new Map<string, { at: number; report: HeavyReport }>();
const running = new Map<string, Promise<HeavyReport>>();

/**
 * Exclusions : un nom sans « / » (ex. node_modules) écarte tout dossier de ce nom, à n'importe quelle profondeur ;
 * un chemin avec « / » (ex. storage/cache) écarte ce dossier précis (chemin relatif à la racine du site).
 */
export function normalizeExcludes(list: string[]): string[] {
  const out = new Set<string>();
  for (const raw of list) {
    const e = raw.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!e || e.length > 200 || e.includes('\0') || e.split('/').some((p) => p === '..' || p === '.' || p === '')) continue;
    out.add(e);
    if (out.size >= 30) break;
  }
  return [...out];
}

async function scan(root: string, excludes: string[]): Promise<HeavyReport> {
  const names = new Set(excludes.filter((e) => !e.includes('/')));
  const paths = new Set(excludes.filter((e) => e.includes('/')));
  const t0 = Date.now();
  let entries = 0, total = 0, files = 0, truncated = false;
  let top: { path: string; size: number; mtime: number }[] = [];
  let floor = 0;
  const dirs = new Map<string, number>();
  const stack: string[] = [root];

  while (stack.length) {
    if (entries > MAX_ENTRIES || Date.now() - t0 > MAX_MS) { truncated = true; break; }
    const dir = stack.pop()!;
    const list = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    const rel = path.relative(root, dir).split(path.sep).filter(Boolean);
    for (const e of list) {
      entries++;
      if (e.isSymbolicLink()) continue;                   // jamais de lien suivi : ni taille ni suppression hors du site
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (names.has(e.name) || (paths.size > 0 && paths.has([...rel, e.name].join('/')))) continue;   // dossier exclu : ni parcouru ni compté
        stack.push(p); continue;
      }
      if (!e.isFile()) continue;
      const st = await fsp.lstat(p).catch(() => null);
      if (!st) continue;
      files++; total += st.size;
      for (let d = 1; d <= Math.min(DIR_DEPTH, rel.length); d++) {
        const k = rel.slice(0, d).join('/');
        dirs.set(k, (dirs.get(k) ?? 0) + st.size);
      }
      if (top.length < KEEP_FILES || st.size > floor) {
        top.push({ path: [...rel, e.name].join('/'), size: st.size, mtime: Math.floor(st.mtimeMs) });
        if (top.length > KEEP_FILES * 2) { top.sort((a, b) => b.size - a.size); top = top.slice(0, KEEP_FILES); floor = top[top.length - 1]!.size; }
      }
    }
  }
  top.sort((a, b) => b.size - a.size);
  const topDirs = [...dirs.entries()].map(([p, size]) => ({ path: p, size })).sort((a, b) => b.size - a.size).slice(0, 40);
  return { scannedAt: Date.now(), total, files, truncated, excluded: excludes, topFiles: top.slice(0, KEEP_FILES), topDirs };
}

/** Résultat récent (60 s) ou nouvelle analyse ; deux demandes simultanées partagent la même analyse. */
export function heavyFiles(root: string, excludes: string[], force = false): Promise<HeavyReport> {
  const key = `${root}\0${excludes.join('\n')}`;
  const c = cache.get(key);
  if (c && !force && Date.now() - c.at < 60_000) return Promise.resolve(c.report);
  let p = running.get(key);
  if (!p) {
    p = scan(root, excludes).then((report) => { cache.set(key, { at: Date.now(), report }); return report; }).finally(() => running.delete(key));
    running.set(key, p);
  }
  return p;
}
