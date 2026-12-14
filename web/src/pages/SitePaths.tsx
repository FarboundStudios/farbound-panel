import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../api';

interface Rule { id: number; kind: 'block' | 'forward'; paths: string[]; code: number; target: { id: number; domain: string } | null }
interface State { rules: Rule[]; targets: { id: number; domain: string; type: string }[]; preset: string[] }

/** Chemins d'un site : bloquer des dossiers / fichiers, ou transmettre des chemins à un autre site du panel (ex. /api → un site PHP). */
export function SitePaths({ siteId, domain, type }: { siteId: number; domain: string; type: string }) {
  const [st, setSt] = useState<State | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [kind, setKind] = useState<'block' | 'forward'>('block');
  const [paths, setPaths] = useState('');
  const [code, setCode] = useState(404);
  const [target, setTarget] = useState<number | ''>('');

  const load = () => api<State>(`/sites/${siteId}/rules`).then((s) => { setSt(s); setError(''); }).catch((e) => setError(e.message));
  useEffect(() => { void load(); }, [siteId]);

  const call = async (fn: () => Promise<State>) => {
    setBusy(true); setError('');
    try { setSt(await fn()); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const add = (e: FormEvent) => {
    e.preventDefault();
    void call(async () => {
      const s = await api<State>(`/sites/${siteId}/rules`, 'POST', kind === 'block' ? { kind, paths, code } : { kind, paths, target_site_id: Number(target) });
      setPaths('');
      return s;
    });
  };

  if (!st) return error ? <div className="error">{error}</div> : null;
  return (
    <div className="card">
      <h2 style={{ marginBottom: 4 }}>Chemins</h2>
      <p className="sub" style={{ color: 'var(--muted)', marginTop: 0 }}>
        <b>Bloquer</b> des dossiers ou fichiers de <span className="mono">{domain}</span> (réponse 404 ou 403, même pour les fichiers .php), ou <b>transmettre</b> des chemins
        (ex. <span className="mono">api, auth</span>) à un autre site du panel. Un seul niveau par nom, sans « / » : <span className="mono">app</span> couvre <span className="mono">/app/…</span>.
      </p>
      {error && <div className="error">{error}</div>}

      {st.rules.length === 0 ? <div className="empty">Aucune règle.</div> : (
        <table>
          <thead><tr><th>Règle</th><th>Chemins</th><th /></tr></thead>
          <tbody>
            {st.rules.map((r) => (
              <tr key={r.id}>
                <td>{r.kind === 'block' ? `Bloquer (${r.code})` : <>Transmettre à <span className="mono">{r.target?.domain ?? '(site supprimé)'}</span></>}</td>
                <td className="mono" style={{ wordBreak: 'break-word' }}>{r.paths.map((p) => (p === '*' ? '* (tout le reste)' : '/' + p)).join('  ')}</td>
                <td style={{ textAlign: 'right' }}><button className="btn sm danger" disabled={busy} onClick={() => call(() => api<State>(`/sites/${siteId}/rules/${r.id}`, 'DELETE'))}>Supprimer</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <form onSubmit={add} style={{ marginTop: 16, display: 'grid', gap: 10 }}>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
          <select value={kind} onChange={(e) => setKind(e.target.value as 'block' | 'forward')}>
            <option value="block">Bloquer</option>
            <option value="forward">Transmettre à un autre site</option>
          </select>
          {kind === 'block' ? (
            <select value={code} onChange={(e) => setCode(Number(e.target.value))}>
              <option value={404}>404 — introuvable (conseillé)</option>
              <option value={403}>403 — interdit</option>
            </select>
          ) : (
            <select value={target} onChange={(e) => setTarget(e.target.value ? Number(e.target.value) : '')} required>
              <option value="">— site de destination —</option>
              {st.targets.map((t) => <option key={t.id} value={t.id}>{t.domain} ({t.type === 'php' ? 'PHP' : 'Node.js'})</option>)}
            </select>
          )}
        </div>
        <textarea value={paths} onChange={(e) => setPaths(e.target.value)} spellCheck={false} placeholder={kind === 'block' ? 'app vendor writable spark composer.json' : 'api auth logout update cover'} style={{ minHeight: 70 }} required />
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          <button className="btn primary" disabled={busy || !paths.trim() || (kind === 'forward' && !target)}>Ajouter la règle</button>
          {kind === 'block' && type === 'php' && (
            <button type="button" className="btn" disabled={busy} onClick={() => setPaths(st.preset.join(' '))}>Projet CodeIgniter / Laravel : remplir la liste</button>
          )}
        </div>
        {kind === 'forward' && type === 'static' && <div className="notice">Site statique : le chemin <span className="mono">*</span> transmet <b>tout le reste</b> du site à la destination (aucun processus supplémentaire). Les autres règles gardent la priorité.</div>}
        {kind === 'forward' && <div className="notice">Vers un site PHP : le chemin est servi par son <span className="mono">index.php</span> (racine du site). Vers un site Node.js : proxy vers son port.</div>}
      </form>
    </div>
  );
}
