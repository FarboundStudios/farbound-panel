import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../api';

interface Redirect { id: number; host: string; target: string; code: number; keep_path: boolean; httpsReady: boolean; inZone: boolean }
interface State { domain: string; https: boolean; certReady: boolean; redirects: Redirect[]; suggestWww: string | null; canonicalWww: boolean; wwwName: string | null; notes?: string[] }

const CODES: [number, string][] = [[301, '301 — permanente (conseillée)'], [302, '302 — temporaire'], [308, '308 — permanente, même méthode'], [307, '307 — temporaire, même méthode']];

/** Redirections d'un site : www → domaine principal, ancien nom → nouvelle adresse, nom → autre site… */
export function SiteRedirects({ siteId }: { siteId: number }) {
  const [st, setSt] = useState<State | null>(null);
  const [error, setError] = useState('');
  const [info, setInfo] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [host, setHost] = useState('');
  const [mode, setMode] = useState<'site' | 'url'>('site');
  const [url, setUrl] = useState('');
  const [code, setCode] = useState(301);
  const [keep, setKeep] = useState(true);

  const apply = (s: State) => { setSt(s); setInfo(s.notes ?? []); setError(''); };
  const load = () => api<State>(`/sites/${siteId}/redirects`).then(apply).catch((e) => setError(e.message));
  useEffect(() => { void load(); }, [siteId]);

  const call = async (fn: () => Promise<State>) => {
    setBusy(true); setError('');
    try { apply(await fn()); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };

  const add = (e: FormEvent) => {
    e.preventDefault();
    void call(async () => {
      const s = await api<State>(`/sites/${siteId}/redirects`, 'POST', { host: host.trim().toLowerCase(), target: mode === 'site' ? '@' : url.trim(), code, keep_path: keep });
      setHost(''); setUrl('');
      return s;
    });
  };

  if (!st) return error ? <div className="error">{error}</div> : null;
  return (
    <div className="card">
      <h2 style={{ marginBottom: 4 }}>Redirections</h2>
      <p className="sub" style={{ color: 'var(--muted)', marginTop: 0 }}>
        Un nom qui n’est pas le domaine principal (<span className="mono">{st.domain}</span>) peut être redirigé vers lui, ou vers une autre adresse.
        Le chemin demandé est conservé : <span className="mono">www.{st.domain}/page</span> → <span className="mono">{st.domain}/page</span>.
      </p>
      {error && <div className="error">{error}</div>}
      {info.map((n) => <div key={n} className="notice" style={{ marginBottom: 8 }}>{n}</div>)}

      {st.wwwName && (
        <div className="notice" style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
          <span>{st.canonicalWww
            ? <>Adresse officielle : <span className="mono">{st.wwwName}</span> — <span className="mono">{st.domain}</span> y redirige.</>
            : <>Pour que <span className="mono">{st.wwwName}</span> soit l’adresse officielle (et <span className="mono">{st.domain}</span> y redirige), utilisez ce bouton.</>}</span>
          <button className="btn sm primary" disabled={busy} onClick={() => call(() => api<State>(`/sites/${siteId}/canonical`, 'PUT', { www: !st.canonicalWww }))}>
            {st.canonicalWww ? `Revenir à ${st.domain}` : `Utiliser ${st.wwwName} comme adresse officielle`}</button>
        </div>
      )}

      {st.suggestWww && !st.canonicalWww && (
        <div className="notice" style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
          <span><span className="mono">{st.suggestWww}</span> n’est pas encore redirigé vers <span className="mono">{st.domain}</span>.</span>
          <button className="btn sm primary" disabled={busy} onClick={() => call(() => api<State>(`/sites/${siteId}/redirects/www`, 'POST'))}>Rediriger {st.suggestWww}</button>
        </div>
      )}

      {st.redirects.length === 0 ? <div className="empty">Aucune redirection.</div> : (
        <table>
          <thead><tr><th>Nom</th><th>Destination</th><th>Type</th><th>HTTPS</th><th /></tr></thead>
          <tbody>
            {st.redirects.map((r) => (
              <tr key={r.id}>
                <td className="mono">{r.host}</td>
                <td className="mono" style={{ wordBreak: 'break-all' }}>{r.target === '@' ? st.domain : r.target}{r.target !== '@' && !r.keep_path ? ' (chemin ignoré)' : ''}</td>
                <td>{r.code}</td>
                <td>{!st.https ? <span style={{ color: 'var(--muted)' }}>site en HTTP</span>
                  : r.httpsReady ? <span style={{ color: 'var(--ok)' }}>✔ certificat</span>
                  : r.inZone ? <span style={{ color: 'var(--warn)' }}>extension du certificat en cours…</span>
                  : <span style={{ color: 'var(--muted)' }} title="Ce nom n’est dans aucune zone Cloudflare du jeton : redirigé en HTTP seulement">HTTP seulement</span>}</td>
                <td style={{ textAlign: 'right' }}><button className="btn sm danger" disabled={busy} onClick={() => confirm(`Supprimer la redirection de ${r.host} ?`) && call(() => api<State>(`/sites/${siteId}/redirects/${r.id}`, 'DELETE'))}>Supprimer</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <form onSubmit={add} style={{ marginTop: 16 }}>
        <h3 style={{ marginBottom: 8 }}>Ajouter une redirection</h3>
        <div className="row">
          <label className="field"><span>Nom à rediriger</span>
            <input value={host} onChange={(e) => setHost(e.target.value)} placeholder={`www.${st.domain}`} required /></label>
          <label className="field"><span>Rediriger vers</span>
            <select value={mode} onChange={(e) => setMode(e.target.value as 'site' | 'url')}>
              <option value="site">Ce site ({st.domain})</option>
              <option value="url">Une autre adresse (URL)</option>
            </select></label>
        </div>
        {mode === 'url' && (
          <label className="field"><span>Adresse de destination</span>
            <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://autre-site.com" required /></label>
        )}
        <div className="row">
          <label className="field"><span>Type de redirection</span>
            <select value={code} onChange={(e) => setCode(Number(e.target.value))}>{CODES.map(([c, l]) => <option key={c} value={c}>{l}</option>)}</select></label>
          {mode === 'url' && (
            <label className="field" style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} style={{ width: 'auto' }} />
              <span>Conserver le chemin (<span className="mono">/page</span> → <span className="mono">…/page</span>)</span></label>
          )}
        </div>
        <p className="sub" style={{ color: 'var(--muted)' }}>
          Pensez à l’enregistrement DNS du nom redirigé (type A vers ce serveur). Si le site est en HTTPS et que le nom est dans une zone Cloudflare du jeton,
          le certificat est étendu automatiquement ; l’enregistrement DNS est créé si l’option « DNS automatique » de Système → Cloudflare est active.
        </p>
        <button className="btn primary" disabled={busy}>Ajouter</button>
      </form>
    </div>
  );
}
