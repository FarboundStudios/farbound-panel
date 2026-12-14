import { edition } from './edition.js';

/** Vérification de version : interroge les releases GitHub du dépôt indiqué dans edition.json (édition « community » seulement). */
export interface UpdateInfo { enabled: boolean; current: string; latest: string | null; available: boolean; url: string | null; notes: string | null; checkedAt: number | null; error: string | null }

let cached: { at: number; info: UpdateInfo } | null = null;

const parse = (v: string) => v.replace(/^v/, '').split(/[.-]/).slice(0, 3).map((n) => Number.parseInt(n, 10) || 0);
export function isNewer(latest: string, current: string): boolean {
  const a = parse(latest), b = parse(current);
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return false;
}

export async function checkUpdate(force = false): Promise<UpdateInfo> {
  const ed = edition();
  const base: UpdateInfo = { enabled: !!ed.repo, current: ed.version, latest: null, available: false, url: null, notes: null, checkedAt: null, error: null };
  if (!ed.repo) return base;
  if (!force && cached && Date.now() - cached.at < 6 * 3600_000) return cached.info;
  try {
    const res = await fetch(`https://api.github.com/repos/${ed.repo}/releases/latest`, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'farbound-panel' }, signal: AbortSignal.timeout(10_000) });
    if (res.status === 404) throw new Error('Aucune release publiée pour le moment');
    if (!res.ok) throw new Error(`GitHub a répondu ${res.status}`);
    const j = (await res.json()) as { tag_name?: string; html_url?: string; body?: string };
    const latest = String(j.tag_name ?? '').replace(/^v/, '');
    const info: UpdateInfo = { ...base, latest: latest || null, available: !!latest && isNewer(latest, ed.version), url: j.html_url ?? null, notes: (j.body ?? '').slice(0, 2000) || null, checkedAt: Date.now() };
    cached = { at: Date.now(), info };
    return info;
  } catch (e) {
    const info = { ...base, error: (e as Error).message, checkedAt: Date.now() };
    cached = { at: Date.now() - 5 * 3600_000, info }; // nouvel essai dans une heure
    return info;
  }
}
