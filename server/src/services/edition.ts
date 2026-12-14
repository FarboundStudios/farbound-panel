import fs from 'node:fs';
import path from 'node:path';

/**
 * Édition du panel, lue dans edition.json à la racine de l'application :
 *   { "edition": "official" }                                           → aucun lien de don, pas de vérification de version
 *   { "edition": "community", "repo": "proprio/depot", "donate": "…" }   → lien « Soutenir », vérification des versions sur GitHub
 * Seul ce fichier distingue les deux versions du projet : le code est identique.
 */
export interface Edition { edition: 'official' | 'community'; repo: string; donate: string; version: string }

const root = path.resolve(import.meta.dirname, '..', '..', '..');
let cache: Edition | null = null;

export function edition(): Edition {
  if (cache) return cache;
  const read = (f: string): Record<string, unknown> => { try { return JSON.parse(fs.readFileSync(path.join(root, f), 'utf8')) as Record<string, unknown>; } catch { return {}; } };
  const e = read('edition.json'), pkg = read('package.json');
  const repo = typeof e.repo === 'string' && /^[\w.-]+\/[\w.-]+$/.test(e.repo) ? e.repo : '';
  const donate = typeof e.donate === 'string' && /^https:\/\//.test(e.donate) ? e.donate : '';
  cache = { edition: e.edition === 'community' ? 'community' : 'official', repo, donate, version: typeof pkg.version === 'string' ? pkg.version : '0.0.0' };
  return cache;
}
