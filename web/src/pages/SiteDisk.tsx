import { useEffect, useState } from 'react';
import { api, fmtBytes } from '../api';

interface Report {
  scannedAt: number; total: number; files: number; truncated: boolean; excluded: string[];
  topFiles: { path: string; size: number; mtime: number }[];
  topDirs: { path: string; size: number }[];
}

/** Espace disque d'un site : les dossiers et fichiers qui pèsent le plus, avec suppression directe. */
export function SiteDisk({ siteId }: { siteId: number }) {
  const [r, setR] = useState<Report | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [limit, setLimit] = useState(25);

  const load = async (refresh = false) => {
    setBusy(true); setError('');
    try { setR(await api<Report>(`/sites/${siteId}/heavy${refresh ? '?refresh=1' : ''}`)); } catch (e) { setError((e as Error).message); }
    setBusy(false);
  };
  useEffect(() => { setR(null); void load(); }, [siteId]);

  const [newEx, setNewEx] = useState('');
  const saveEx = async (list: string[]) => {
    setError('');
    try { await api(`/sites/${siteId}/heavy/exclusions`, 'PUT', { list }); await load(true); } catch (e) { setError((e as Error).message); }
  };
  const addEx = (v: string) => { const t = v.trim(); if (t && !(r?.excluded ?? []).includes(t.replace(/^\/+|\/+$/g, ''))) void saveEx([...(r?.excluded ?? []), t]); setNewEx(''); };

  const remove = async (p: string) => {
    if (!confirm(`Supprimer définitivement « ${p} » ?\nCette action est irréversible.`)) return;
    try { await api(`/sites/${siteId}/files`, 'DELETE', { path: p }); await load(true); } catch (e) { setError((e as Error).message); }
  };

  const max = r?.topDirs[0]?.size || 1;
  return (
    <div className="card">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <h2 style={{ margin: 0 }}>Espace disque</h2>
        <button className="btn" disabled={busy} onClick={() => void load(true)}>{busy ? 'Analyse…' : 'Réanalyser'}</button>
      </div>
      {error && <div className="error">{error}</div>}
      {!r && busy && <p className="sub">Analyse du site en cours (peut prendre quelques secondes sur un gros site)…</p>}
      {r && (
        <>
          <div style={{ margin: '10px 0' }}>
            <strong>Dossiers ignorés</strong>
            <div className="actions" style={{ flexWrap: 'wrap', margin: '6px 0' }}>
              {r.excluded.length === 0 && <span className="sub" style={{ color: 'var(--muted)' }}>aucun</span>}
              {r.excluded.map((e) => <span key={e} className="badge mono">{e} <a href="#" title="Ne plus ignorer" onClick={(ev) => { ev.preventDefault(); void saveEx(r.excluded.filter((x) => x !== e)); }}>✕</a></span>)}
            </div>
            <form className="actions" onSubmit={(e) => { e.preventDefault(); addEx(newEx); }}>
              <input className="mono" style={{ maxWidth: 260 }} value={newEx} onChange={(e) => setNewEx(e.target.value)} placeholder="node_modules ou storage/cache" />
              <button className="btn sm" disabled={!newEx.trim()}>Ignorer</button>
              {['node_modules', '.git', 'vendor', '.next', 'cache'].filter((s) => !r.excluded.includes(s)).map((s) => <button key={s} type="button" className="btn sm ghost" onClick={() => addEx(s)}>+ {s}</button>)}
            </form>
            <p className="sub" style={{ color: 'var(--muted)', marginTop: 4 }}>Un nom seul (<span className="mono">node_modules</span>) ignore tous les dossiers de ce nom, où qu’ils soient ; un chemin (<span className="mono">storage/cache</span>) n’ignore que celui-là. Ils ne sont ni parcourus ni comptés.</p>
          </div>
          <p className="sub">{fmtBytes(r.total)}{r.excluded.length > 0 && ' (hors dossiers ignorés)'} dans {r.files.toLocaleString('fr-FR')} fichiers · analysé à {new Date(r.scannedAt).toLocaleTimeString('fr-FR')}
            {r.truncated && <strong style={{ color: 'var(--warn)' }}> · analyse partielle (site très volumineux)</strong>}</p>

          <h3>Dossiers les plus lourds</h3>
          <table>
            <thead><tr><th>Dossier</th><th style={{ width: '45%' }}>Taille</th><th /></tr></thead>
            <tbody>
              {r.topDirs.slice(0, 15).map((d) => (
                <tr key={d.path}>
                  <td className="mono">{d.path}/</td>
                  <td>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <div style={{ flex: 1, height: 8, background: 'var(--border)', borderRadius: 4, overflow: 'hidden' }}>
                        <div style={{ width: `${Math.max(2, (d.size / max) * 100)}%`, height: '100%', background: 'var(--accent)' }} />
                      </div>
                      <span style={{ minWidth: 74, textAlign: 'right' }}>{fmtBytes(d.size)}</span>
                    </div>
                  </td>
                  <td style={{ textAlign: 'right' }}><button className="btn danger sm" onClick={() => void remove(d.path)}>Supprimer</button></td>
                </tr>
              ))}
            </tbody>
          </table>

          <h3 style={{ marginTop: 22 }}>Fichiers les plus lourds</h3>
          <table>
            <thead><tr><th>Fichier</th><th>Taille</th><th>Modifié</th><th /></tr></thead>
            <tbody>
              {r.topFiles.slice(0, limit).map((f) => (
                <tr key={f.path}>
                  <td className="mono" style={{ wordBreak: 'break-all' }}>{f.path}</td>
                  <td style={{ whiteSpace: 'nowrap' }}><strong>{fmtBytes(f.size)}</strong></td>
                  <td style={{ whiteSpace: 'nowrap' }}>{new Date(f.mtime).toLocaleDateString('fr-FR')}</td>
                  <td style={{ textAlign: 'right' }}><button className="btn danger sm" onClick={() => void remove(f.path)}>Supprimer</button></td>
                </tr>
              ))}
            </tbody>
          </table>
          {limit < r.topFiles.length && <button className="btn" style={{ marginTop: 10 }} onClick={() => setLimit(100)}>Afficher les 100 premiers</button>}
        </>
      )}
    </div>
  );
}
