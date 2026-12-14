import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Site } from '../types.js';

/**
 * Espace disque des sites pour le tableau de bord. Parcourir un site (node_modules…) coûte cher : on garde le dernier résultat,
 * on le recalcule en arrière-plan au plus toutes les 5 minutes, un site à la fois, et la requête ne l'attend jamais.
 */
const cache = new Map<number, { size: number; at: number }>();
const queued = new Set<number>();
let chain: Promise<unknown> = Promise.resolve();
const TTL = 300_000;

async function walk(dir: string): Promise<number> {
  let total = 0;
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) total += await walk(p);
    else if (e.isFile()) total += (await fsp.lstat(p).catch(() => null))?.size ?? 0;
  }
  return total;
}

/** Dernier espace connu (octets) ou null tant que le premier calcul n'est pas terminé. */
export function diskOf(site: Site): number | null {
  const c = cache.get(site.id);
  if ((!c || Date.now() - c.at > TTL) && !queued.has(site.id) && fs.existsSync(site.root_dir)) {
    queued.add(site.id);
    chain = chain.then(async () => {
      try { cache.set(site.id, { size: await walk(site.root_dir), at: Date.now() }); } finally { queued.delete(site.id); }
    }).catch(() => undefined);
  }
  return c ? c.size : null;
}
