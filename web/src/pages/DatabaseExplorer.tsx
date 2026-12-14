import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { api } from '../api';
import { CredsModal, type Credentials } from './Databases';
import SqlImport from './SqlImport';
import { EditableGrid, InsertRow } from './TableEditor';

interface TableInfo { schema: string; name: string; kind: 'table' | 'view'; rows: number | null }
interface Column { name: string; type: string; nullable: boolean; key: string }
interface Grid { columns: string[]; rows: unknown[][]; truncated?: boolean; ms: number; total?: number | null }
interface TableData extends Grid { structure: Column[]; cellCap?: number }

const PAGE = 50;

function GridView({ g }: { g: Grid }) {
  return (
    <div style={{ overflow: 'auto', maxHeight: 'calc(100vh - 340px)', border: '1px solid var(--border)', borderRadius: 10 }}>
      <table>
        <thead><tr>{g.columns.map((c, i) => <th key={i} style={{ position: 'sticky', top: 0, background: 'var(--card)' }}>{c}</th>)}</tr></thead>
        <tbody>
          {g.rows.map((r, i) => (
            <tr key={i}>{r.map((v, j) => (
              <td key={j} className="mono" style={{ maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={v === null ? 'NULL' : String(v)}>
                {v === null ? <span style={{ color: 'var(--muted)' }}>NULL</span> : String(v)}
              </td>
            ))}</tr>
          ))}
          {g.rows.length === 0 && <tr><td colSpan={Math.max(1, g.columns.length)} className="empty">Aucune ligne</td></tr>}
        </tbody>
      </table>
    </div>
  );
}

export default function DatabaseExplorer() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [tables, setTables] = useState<TableInfo[] | null>(null);
  const [error, setError] = useState('');
  const [mode, setMode] = useState<'browse' | 'sql'>('browse');
  const [sel, setSel] = useState<TableInfo | null>(null);
  const [page, setPage] = useState(0);
  const [data, setData] = useState<TableData | null>(null);
  const [view, setView] = useState<'data' | 'structure'>('data');
  const [sql, setSql] = useState('SELECT 1');
  const [result, setResult] = useState<Grid | null>(null);
  const [running, setRunning] = useState(false);
  const [creds, setCreds] = useState<Credentials | null>(null);
  const [importing, setImporting] = useState(false);
  const [editMode, setEditMode] = useState(false);
  const [inserting, setInserting] = useState(false);
  const [filter, setFilter] = useState('');
  const [tick, setTick] = useState(0);

  useEffect(() => {
    api<TableInfo[]>(`/databases/${id}/tables`).then(setTables).catch((e) => { setError(e.message); setTables([]); });
  }, [id]);

  const lastKey = useRef('');
  useEffect(() => {
    if (!sel) return;
    // Rechargement après une modification : on garde la grille affichée (pas de clignotement, le défilement est conservé).
    const key = `${sel.schema}.${sel.name}.${page}`;
    if (key !== lastKey.current) setData(null);
    lastKey.current = key;
    const qs = new URLSearchParams({ schema: sel.schema, name: sel.name, page: String(page), size: String(PAGE) });
    api<TableData>(`/databases/${id}/table?${qs}`).then((d) => { setData(d); setError(''); }).catch((e) => setError(e.message));
  }, [id, sel, page, tick]);

  const run = async () => {
    setRunning(true); setError(''); setResult(null);
    try { setResult(await api<Grid>(`/databases/${id}/query`, 'POST', { sql })); }
    catch (e) { setError((e as Error).message); }
    setRunning(false);
  };
  const onKey = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') void run(); };

  const reset = async () => {
    if (!confirm('Générer un nouveau mot de passe propriétaire ? L’ancien cessera de fonctionner.')) return;
    try { setCreds((await api<{ credentials: Credentials }>(`/databases/${id}/reset-password`, 'POST')).credentials); }
    catch (e) { setError((e as Error).message); }
  };
  const drop = async () => {
    if (!confirm('Supprimer définitivement cette base et ses comptes SQL ?')) return;
    try { await api(`/databases/${id}`, 'DELETE'); navigate('/databases'); } catch (e) { setError((e as Error).message); }
  };

  const total = data?.total ?? null;
  const pages = total !== null ? Math.max(1, Math.ceil(total / PAGE)) : null;

  return (
    <>
      <div className="topbar">
        <div><h1>Explorateur</h1><div className="sub">🔒 Lecture seule — compte SQL SELECT uniquement, transaction READ ONLY, délai 8 s, 500 lignes max</div></div>
        <div className="actions">
          <button className="btn" onClick={() => navigate('/databases')}>← Retour</button>
          <button className="btn" onClick={() => setImporting(true)}>⬆ Importer un .sql</button>
          <button className="btn" onClick={reset}>Nouveau mot de passe</button>
          <button className="btn danger" onClick={drop}>Supprimer</button>
        </div>
      </div>
      {error && <div className="error">{error}</div>}
      <div className="tabs">
        <button className={mode === 'browse' ? 'active' : ''} onClick={() => setMode('browse')}>Tables</button>
        <button className={mode === 'sql' ? 'active' : ''} onClick={() => setMode('sql')}>Requête SQL</button>
      </div>

      {mode === 'browse' && (
        <div style={{ display: 'grid', gridTemplateColumns: '260px minmax(0, 1fr)', gap: 16, alignItems: 'start' }}>
          <div className="card" style={{ padding: 8, position: 'sticky', top: 16, maxHeight: 'calc(100vh - 130px)', overflowY: 'auto' }}>
            <input placeholder="Filtrer les tables…" value={filter} onChange={(e) => setFilter(e.target.value)} style={{ marginBottom: 6 }} />
            {tables === null ? <div className="empty">Chargement…</div> : tables.length === 0 ? <div className="empty">Aucune table</div> : tables.filter((t) => t.name.toLowerCase().includes(filter.trim().toLowerCase())).map((t) => {
              const active = sel?.schema === t.schema && sel.name === t.name;
              return (
                <button key={`${t.schema}.${t.name}`} className="btn ghost" style={{ width: '100%', justifyContent: 'space-between', border: 0, background: active ? 'color-mix(in srgb, var(--primary) 16%, transparent)' : undefined }}
                  onClick={() => { setSel(t); setPage(0); setView('data'); setEditMode(false); }}>
                  <span className="mono">{t.kind === 'view' ? '👁 ' : ''}{t.schema !== 'public' && t.schema !== undefined && tables.some((x) => x.schema !== t.schema) ? `${t.schema}.` : ''}{t.name}</span>
                  <span style={{ color: 'var(--muted)', fontSize: 12 }}>{t.rows ?? ''}</span>
                </button>
              );
            })}
          </div>
          <div style={{ minWidth: 0 }}>
            {!sel ? <div className="card empty">Sélectionnez une table.</div> : !data ? <div className="card empty">Chargement…</div> : (
              <div className="card">
                <div className="topbar" style={{ marginBottom: 10 }}>
                  <h2 className="mono">{sel.name}</h2>
                  <div className="actions">
                    {sel.kind === 'table' && data.structure.some((c) => c.key === 'PRI')
                      ? <button className={`btn sm ${editMode ? 'danger' : ''}`} onClick={() => { setEditMode(!editMode); setView('data'); }}>{editMode ? '✓ Quitter l’édition' : '✏ Modifier'}</button>
                      : <span className="badge" title={sel.kind === 'view' ? 'Les vues ne sont pas modifiables' : 'Une clé primaire est nécessaire pour modifier sans risque'}>lecture seule</span>}
                    {editMode && <button className="btn sm primary" onClick={() => setInserting(true)}>+ Ajouter une ligne</button>}
                    <button className={`btn sm ${view === 'data' ? 'primary' : ''}`} onClick={() => setView('data')}>Données</button>
                    <button className={`btn sm ${view === 'structure' ? 'primary' : ''}`} onClick={() => setView('structure')}>Structure</button>
                  </div>
                </div>
                {view === 'structure' ? (
                  <table>
                    <thead><tr><th>Colonne</th><th>Type</th><th>Null</th><th>Clé</th></tr></thead>
                    <tbody>{data.structure.map((c) => (
                      <tr key={c.name}><td className="mono">{c.name}</td><td className="mono">{c.type}</td><td>{c.nullable ? 'oui' : 'non'}</td><td>{c.key}</td></tr>
                    ))}</tbody>
                  </table>
                ) : (
                  <>
                    {editMode
                      ? <EditableGrid dbId={id!} sel={sel} data={data} onError={setError} onChanged={() => { setError(''); setTick(tick + 1); }} />
                      : <GridView g={data} />}
                    <div className="actions" style={{ marginTop: 10, alignItems: 'center', justifyContent: 'space-between' }}>
                      <span style={{ color: 'var(--muted)' }}>{total !== null ? `${total} ligne(s)` : ''} · {data.ms} ms</span>
                      <div className="actions" style={{ alignItems: 'center' }}>
                        <button className="btn sm" disabled={page === 0} onClick={() => setPage(page - 1)}>←</button>
                        <span>Page {page + 1}{pages ? ` / ${pages}` : ''}</span>
                        <button className="btn sm" disabled={pages !== null ? page + 1 >= pages : data.rows.length < PAGE} onClick={() => setPage(page + 1)}>→</button>
                      </div>
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {mode === 'sql' && (
        <div className="card">
          <textarea value={sql} onChange={(e) => setSql(e.target.value)} onKeyDown={onKey} spellCheck={false} style={{ minHeight: 140 }} />
          <div className="actions" style={{ margin: '10px 0', alignItems: 'center' }}>
            <button className="btn primary" disabled={running || !sql.trim()} onClick={run}>{running ? 'Exécution…' : '▶ Exécuter (Ctrl+Entrée)'}</button>
            {result && <span style={{ color: 'var(--muted)' }}>{result.rows.length} ligne(s){result.truncated ? ' (tronqué à 500)' : ''} · {result.ms} ms</span>}
          </div>
          {result && <GridView g={result} />}
        </div>
      )}
      {creds && <CredsModal creds={creds} onClose={() => setCreds(null)} />}
      {inserting && sel && data && <InsertRow dbId={id!} sel={sel} structure={data.structure} onClose={() => setInserting(false)} onDone={() => { setInserting(false); setTick(tick + 1); }} />}
      {importing && <SqlImport dbId={id!} onClose={() => setImporting(false)} onDone={() => { api<TableInfo[]>(`/databases/${id}/tables`).then(setTables).catch(() => {}); }} />}
    </>
  );
}
