import { useEffect, useState } from 'react';
import { api } from '../api';
import { useMe } from '../App';

interface Row { id: number; ts: number; username: string; action: string; target: string; detail: string; ip: string }
const PAGE = 100;

/** Journal d'activité : l'administrateur voit toutes les actions, un utilisateur les siennes. */
export default function Activity() {
  const { me } = useMe();
  const [rows, setRows] = useState<Row[]>([]);
  const [q, setQ] = useState('');
  const [more, setMore] = useState(false);
  const [error, setError] = useState('');

  const load = (before?: number, append = false) =>
    api<Row[]>(`/activity?limit=${PAGE}${before ? `&before=${before}` : ''}${q.trim() ? `&q=${encodeURIComponent(q.trim())}` : ''}`)
      .then((r) => { setRows((p) => (append ? [...p, ...r] : r)); setMore(r.length === PAGE); setError(''); })
      .catch((e) => setError(e.message));
  useEffect(() => { const t = setTimeout(() => void load(), 250); return () => clearTimeout(t); }, [q]);

  const warn = (r: Row) => /refusé/i.test(r.action);
  return (
    <>
      <div className="topbar">
        <div><h1>Journal d’activité</h1><div className="sub">{me.role === 'admin' ? 'Toutes les actions des comptes' : 'Vos actions'} · conservé 90 jours</div></div>
        <button className="btn" onClick={() => load()}>↻ Actualiser</button>
      </div>
      {error && <div className="error">{error}</div>}
      <input placeholder="Rechercher (action, cible, compte, adresse IP)…" value={q} onChange={(e) => setQ(e.target.value)} style={{ marginBottom: 12, maxWidth: 520 }} />
      <div className="card">
        {rows.length === 0 ? <div className="empty">Aucune activité.</div> : (
          <table>
            <thead><tr><th>Date</th><th>Compte</th><th>Action</th><th>Cible</th><th>Adresse IP</th></tr></thead>
            <tbody>{rows.map((r) => (
              <tr key={r.id}>
                <td style={{ whiteSpace: 'nowrap' }}>{new Date(r.ts).toLocaleString()}</td>
                <td>{r.username}</td>
                <td>{warn(r) ? <span className="badge danger">{r.action}</span> : r.action}{r.detail && <span className="sub mono" style={{ color: 'var(--muted)', marginLeft: 6 }}>{r.detail}</span>}</td>
                <td className="mono">{r.target}</td>
                <td className="mono">{r.ip}</td>
              </tr>
            ))}</tbody>
          </table>
        )}
        {more && <div style={{ textAlign: 'center', marginTop: 12 }}><button className="btn" onClick={() => load(rows[rows.length - 1]?.id, true)}>Charger plus</button></div>}
      </div>
    </>
  );
}
