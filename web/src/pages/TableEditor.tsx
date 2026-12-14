import { useEffect, useRef, useState } from 'react';
import { api } from '../api';

interface Column { name: string; type: string; nullable: boolean; key: string }
export interface EditData { columns: string[]; rows: unknown[][]; structure: Column[]; cellCap?: number }
interface Target { schema: string; name: string }

const isBinary = (t: string) => /blob|binary|bytea|geometry|point|polygon/i.test(t);
const show = (v: unknown) => (v === null ? 'NULL' : typeof v === 'object' ? JSON.stringify(v) : String(v));

/** Grille modifiable : clic sur une cellule pour la changer, 🗑 pour supprimer une ligne. Le SQL est généré par le serveur (clé primaire obligatoire). */
export function EditableGrid({ dbId, sel, data, onChanged, onError }: { dbId: string; sel: Target; data: EditData; onChanged: () => void; onError: (m: string) => void }) {
  const pkCols = data.structure.filter((c) => c.key === 'PRI').map((c) => c.name);
  const col = (n: string) => data.structure.find((c) => c.name === n)!;
  const idx = (n: string) => data.columns.indexOf(n);
  const cap = data.cellCap ?? 4000;
  const [cell, setCell] = useState<{ r: number; c: number } | null>(null);
  const [draft, setDraft] = useState('');
  const [isNull, setIsNull] = useState(false);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  useEffect(() => { ref.current?.focus(); ref.current?.select?.(); }, [cell]);

  const pkOf = (row: unknown[]) => Object.fromEntries(pkCols.map((k) => [k, String(row[idx(k)])]));
  const editable = (row: unknown[], ci: number) => {
    const c = data.structure[ci];
    const v = row[ci];
    if (!c || c.key === 'PRI' || isBinary(c.type)) return false;
    if (typeof v === 'string' && v.length > cap) return false; // valeur tronquée à l'affichage : l'enregistrer la mutilerait
    return pkCols.every((k) => !isBinary(col(k).type));
  };

  const open = (r: number, c: number) => {
    const v = data.rows[r]![c];
    setCell({ r, c }); setIsNull(v === null); setDraft(v === null ? '' : show(v));
  };
  const save = async () => {
    if (!cell) return;
    const row = data.rows[cell.r]!;
    const name = data.columns[cell.c]!;
    if (!isNull && draft === show(row[cell.c])) { setCell(null); return; }
    setBusy(true);
    try {
      await api(`/databases/${dbId}/row`, 'PATCH', { schema: sel.schema, name: sel.name, pk: pkOf(row), values: { [name]: isNull ? null : draft } });
      setCell(null); onChanged();
    } catch (e) { onError((e as Error).message); }
    setBusy(false);
  };
  const del = async (row: unknown[]) => {
    const label = pkCols.map((k) => `${k} = ${show(row[idx(k)])}`).join(', ');
    if (!confirm(`Supprimer définitivement la ligne (${label}) ?`)) return;
    try { await api(`/databases/${dbId}/row`, 'DELETE', { schema: sel.schema, name: sel.name, pk: pkOf(row) }); onChanged(); } catch (e) { onError((e as Error).message); }
  };
  const key = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') setCell(null);
    if (e.key === 'Enter' && !(e.shiftKey && (e.target as HTMLElement).tagName === 'TEXTAREA')) { e.preventDefault(); void save(); }
  };

  return (
    <div style={{ overflow: 'auto', maxHeight: 'calc(100vh - 340px)', border: '1px solid var(--border)', borderRadius: 10 }}>
      <table>
        <thead><tr>
          <th style={{ position: 'sticky', top: 0, background: 'var(--card)', width: 36 }} />
          {data.columns.map((c, i) => (
            <th key={i} style={{ position: 'sticky', top: 0, background: 'var(--card)' }} title={data.structure[i]?.type}>{c}{data.structure[i]?.key === 'PRI' ? ' 🔑' : ''}</th>
          ))}
        </tr></thead>
        <tbody>
          {data.rows.map((row, r) => (
            <tr key={r}>
              <td><button className="btn sm danger" title="Supprimer la ligne" onClick={() => del(row)}>🗑</button></td>
              {row.map((v, c) => {
                const can = editable(row, c);
                const active = cell?.r === r && cell.c === c;
                return (
                  <td key={c} className="mono" onClick={() => can && !active && open(r, c)}
                    style={{ maxWidth: active ? 'none' : 320, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', cursor: can ? 'text' : 'default', background: active ? 'color-mix(in srgb, var(--primary) 10%, transparent)' : undefined }}
                    title={can ? 'Cliquer pour modifier' : 'Non modifiable (clé primaire, binaire ou valeur trop longue)'}>
                    {active ? (
                      <div style={{ display: 'grid', gap: 6, minWidth: 220 }}>
                        {draft.length > 60 || draft.includes('\n')
                          ? <textarea ref={ref} value={draft} disabled={isNull} onChange={(e) => setDraft(e.target.value)} onKeyDown={key} style={{ minHeight: 90 }} />
                          : <input ref={ref} value={draft} disabled={isNull} onChange={(e) => setDraft(e.target.value)} onKeyDown={key} />}
                        <div className="actions">
                          <button className="btn sm primary" disabled={busy} onClick={save}>✓ Enregistrer</button>
                          <button className="btn sm" onClick={() => setCell(null)}>Annuler</button>
                          {data.structure[c]?.nullable && <label className="check" style={{ margin: 0 }}><input type="checkbox" checked={isNull} onChange={(e) => setIsNull(e.target.checked)} />NULL</label>}
                        </div>
                      </div>
                    ) : v === null ? <span style={{ color: 'var(--muted)' }}>NULL</span> : show(v)}
                  </td>
                );
              })}
            </tr>
          ))}
          {data.rows.length === 0 && <tr><td colSpan={data.columns.length + 1} className="empty">Aucune ligne</td></tr>}
        </tbody>
      </table>
    </div>
  );
}

/** Formulaire d'ajout : seules les colonnes touchées sont envoyées (les autres prennent leur valeur par défaut / auto-incrément). */
export function InsertRow({ dbId, sel, structure, onClose, onDone }: { dbId: string; sel: Target; structure: Column[]; onClose: () => void; onDone: () => void }) {
  const [vals, setVals] = useState<Record<string, string>>({});
  const [nulls, setNulls] = useState<Record<string, boolean>>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const cols = structure.filter((c) => !isBinary(c.type));
  const submit = async () => {
    setBusy(true); setError('');
    const values: Record<string, string | null> = {};
    for (const c of cols) { if (nulls[c.name]) values[c.name] = null; else if (vals[c.name] !== undefined && vals[c.name] !== '') values[c.name] = vals[c.name]!; }
    try { await api(`/databases/${dbId}/row`, 'POST', { schema: sel.schema, name: sel.name, values }); onDone(); } catch (e) { setError((e as Error).message); }
    setBusy(false);
  };
  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="card modal" style={{ width: 'min(620px, 100%)' }} onClick={(e) => e.stopPropagation()}>
        <h2>Ajouter une ligne — <span className="mono">{sel.name}</span></h2>
        <p className="sub" style={{ color: 'var(--muted)', margin: '6px 0 12px' }}>Laissez vide pour utiliser la valeur par défaut (ou l’auto-incrément).</p>
        {cols.map((c) => (
          <label key={c.name} className="field">
            <span>{c.name} <span className="mono" style={{ opacity: 0.7 }}>{c.type}</span>{c.key === 'PRI' ? ' 🔑' : ''}{!c.nullable ? ' · obligatoire' : ''}</span>
            <div className="row" style={{ alignItems: 'center' }}>
              <input value={vals[c.name] ?? ''} disabled={nulls[c.name]} placeholder="(défaut)" onChange={(e) => setVals({ ...vals, [c.name]: e.target.value })} />
              {c.nullable && <label className="check" style={{ margin: 0, flex: '0 0 auto' }}><input type="checkbox" checked={!!nulls[c.name]} onChange={(e) => setNulls({ ...nulls, [c.name]: e.target.checked })} />NULL</label>}
            </div>
          </label>
        ))}
        {error && <div className="error">{error}</div>}
        <div className="actions" style={{ justifyContent: 'flex-end', marginTop: 10 }}>
          <button className="btn" onClick={onClose}>Annuler</button>
          <button className="btn primary" disabled={busy} onClick={submit}>Ajouter</button>
        </div>
      </div>
    </div>
  );
}
