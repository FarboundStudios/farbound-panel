import { useEffect, useState } from 'react';
import { api } from './api';

export interface BrandInfo { name: string; hasLogo: boolean; colors: Record<string, string> }
export interface EditionInfo { edition: string; donate: string; repo: string; version: string; brand: BrandInfo | null }

const VARS: Record<string, string> = { primary: '--primary', primary2: '--primary-2', primaryText: '--primary-text', bg: '--bg', bg2: '--bg-2', card: '--card', border: '--border', text: '--text', muted: '--muted' };
let pending: Promise<EditionInfo> | null = null;

/** Édition + personnalisation (nom, logo, couleurs), chargées une seule fois et appliquées à la page. */
export function loadEdition(): Promise<EditionInfo> {
  pending ??= api<EditionInfo>('/edition').then((e) => {
    const b = e.brand;
    if (b) {
      document.title = b.name;
      // Couleurs d'accent : tous les thèmes. Fonds / textes : thème sombre seulement (le thème clair garde les siens).
      const rule = (keys: string[]) => Object.entries(b.colors).filter(([k]) => keys.includes(k)).map(([k, v]) => `${VARS[k]}: ${v};`).join(' ');
      const accent = rule(['primary', 'primary2', 'primaryText']), dark = rule(['bg', 'bg2', 'card', 'border', 'text', 'muted']);
      const css = `${accent ? `:root, :root[data-theme='light'], :root[data-theme='dark'] { ${accent} }` : ''} ${dark ? `:root:not([data-theme='light']), :root[data-theme='dark'] { ${dark} }` : ''}`.trim();
      if (css) { const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st); }
      if (b.hasLogo) { const l = document.querySelector<HTMLLinkElement>('link[rel~=icon]') ?? document.head.appendChild(Object.assign(document.createElement('link'), { rel: 'icon' })); l.href = '/api/brand/logo'; }
    }
    return e;
  });
  return pending;
}

export function useEdition(): EditionInfo | null {
  const [e, setE] = useState<EditionInfo | null>(null);
  useEffect(() => { void loadEdition().then(setE).catch(() => {}); }, []);
  return e;
}

/** Logo + nom du panel (Mon Panel, Farbound Panel…). */
export function BrandMark({ style }: { style?: React.CSSProperties }) {
  const e = useEdition();
  const b = e?.brand;
  return (
    <div className="brand" style={style}>
      {b?.hasLogo ? <img src="/api/brand/logo" alt="" style={{ height: 30, width: 'auto', maxWidth: 110, objectFit: 'contain' }} /> : <img src="/logo.svg" alt="" style={{ height: 30, width: 30 }} />}
      {b?.name ?? 'Farbound Panel'}
    </div>
  );
}
