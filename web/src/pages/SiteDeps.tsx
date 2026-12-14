import { useEffect, useRef, useState } from 'react';
import { api } from '../api';

interface Deps { found: { npm: boolean; composer: boolean }; state: { running: boolean; ok: boolean | null; lines: string[] } }

/** Carte « Dépendances » : npm install / composer install en un clic, sortie en direct. */
export function SiteDeps({ siteId }: { siteId: number }) {
  const [d, setD] = useState<Deps | null>(null);
  const [error, setError] = useState('');
  const box = useRef<HTMLPreElement>(null);

  const load = () => api<Deps>(`/sites/${siteId}/deps`).then(setD).catch((e) => setError(e.message));
  useEffect(() => { void load(); }, [siteId]);
  useEffect(() => {
    if (!d?.state.running) return;
    const t = setInterval(load, 1500);
    return () => clearInterval(t);
  }, [d?.state.running]);
  useEffect(() => { if (box.current) box.current.scrollTop = box.current.scrollHeight; }, [d?.state.lines.length]);

  const start = async () => {
    setError('');
    try { setD(await api<Deps>(`/sites/${siteId}/deps`, 'POST')); } catch (e) { setError((e as Error).message); }
  };
  if (!d) return null;
  const what = [d.found.npm && 'npm install (package.json)', d.found.composer && 'composer install (composer.json)'].filter(Boolean).join(' + ');
  return (
    <div className="card" style={{ marginTop: 16 }}>
      <div className="actions" style={{ justifyContent: 'space-between' }}>
        <h2>📦 Dépendances</h2>
        {d.state.ok === true && !d.state.running && <span className="badge ok">Installées</span>}
        {d.state.ok === false && !d.state.running && <span className="badge danger">Échec</span>}
        {d.state.running && <span className="badge">Installation en cours…</span>}
      </div>
      {error && <div className="error">{error}</div>}
      {what ? (
        <p className="sub" style={{ color: 'var(--muted)', margin: '8px 0 12px' }}>Détecté : <strong>{what}</strong>. Un clic installe tout, dans le dossier du site.</p>
      ) : (
        <p className="sub" style={{ color: 'var(--muted)', margin: '8px 0 12px' }}>Aucun package.json ni composer.json à la racine du site : envoyez d’abord vos fichiers (FTP, onglet FTP).</p>
      )}
      <button className="btn primary" disabled={!what || d.state.running} onClick={start}>{d.state.running ? 'Installation…' : '📦 Installer les dépendances'}</button>
      {d.state.lines.length > 0 && <pre ref={box} className="console" style={{ height: 220, marginTop: 12 }}>{d.state.lines.join('\n')}</pre>}
    </div>
  );
}
