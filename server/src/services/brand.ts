import fs from 'node:fs';
import path from 'node:path';

/**
 * Personnalisation (nom, logo, couleurs) d'une installation, lue dans <dossier>/brand.json — par défaut /etc/farboundpanel/brand.
 * Ce dossier est hors de l'application : il survit aux mises à jour. Sans fichier, le panel garde son apparence d'origine.
 *   { "name": "Mon Panel", "logo": "logo.svg", "colors": { "primary": "#20a0d8", "primary2": "#00aaff", "bg": "#12151a", … } }
 */
export interface Brand { name: string; hasLogo: boolean; colors: Record<string, string> }

const DIR = process.env.FARBOUNDPANEL_BRAND_DIR || '/etc/farboundpanel/brand';
const COLOR_KEYS = ['primary', 'primary2', 'primaryText', 'bg', 'bg2', 'card', 'border', 'text', 'muted'] as const;
const HEX = /^#[0-9a-fA-F]{3,8}$/;
const LOGO_RE = /^[A-Za-z0-9._-]{1,60}\.(svg|png|webp)$/;

let cache: { at: number; brand: Brand | null; logo: string | null } | null = null;

function load(): { brand: Brand | null; logo: string | null } {
  if (cache && Date.now() - cache.at < 15_000) return cache;
  let brand: Brand | null = null, logo: string | null = null;
  try {
    const j = JSON.parse(fs.readFileSync(path.join(DIR, 'brand.json'), 'utf8')) as { name?: unknown; logo?: unknown; colors?: Record<string, unknown> };
    const name = typeof j.name === 'string' ? j.name.replace(/[<>\n\r]/g, '').trim().slice(0, 40) : '';
    if (typeof j.logo === 'string' && LOGO_RE.test(j.logo)) {
      const f = path.join(DIR, j.logo);
      try { const st = fs.lstatSync(f); if (st.isFile() && !st.isSymbolicLink() && st.size < 2_000_000) logo = f; } catch { /* logo absent */ }
    }
    const colors: Record<string, string> = {};
    for (const k of COLOR_KEYS) { const v = j.colors?.[k]; if (typeof v === 'string' && HEX.test(v)) colors[k] = v; }
    if (name) brand = { name, hasLogo: !!logo, colors };
  } catch { /* pas de personnalisation */ }
  cache = { at: Date.now(), brand, logo };
  return cache;
}

export const getBrand = (): Brand | null => load().brand;
export const brandLogo = (): { file: string; type: string } | null => {
  const f = load().logo;
  if (!f) return null;
  return { file: f, type: f.endsWith('.svg') ? 'image/svg+xml' : f.endsWith('.png') ? 'image/png' : 'image/webp' };
};
