import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { useMe } from '../App';

interface Entry { name: string; type: 'dir' | 'file' | 'link'; size: number; mtime: number; owner?: string; group?: string }
const fmtSize = (n: number) => (n < 1024 ? `${n} o` : n < 1048576 ? `${(n / 1024).toFixed(1)} Ko` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} Mo` : `${(n / 1073741824).toFixed(2)} Go`);
const isArchive = (n: string) => /\.(zip|tar|tar\.gz|tgz)$/i.test(n);
const join = (a: string, b: string) => (a ? `${a}/${b}` : b);

/** Gestionnaire de fichiers d'un site : parcourir, envoyer, modifier, renommer, supprimer, télécharger, zipper / extraire, changer le propriétaire. */
export function SiteFiles({ siteId }: { siteId: number }) {
  const { me } = useMe();
  const base = `/sites/${siteId}/files`;
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [panelUser, setPanelUser] = useState('');
  const [excl, setExcl] = useState(true);
  const [info, setInfo] = useState('');
  const [dir, setDir] = useState('');
  const [entries, setEntries] = useState<Entry[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [edit, setEdit] = useState<{ path: string; content: string; dirty: boolean } | null>(null);
  const [drag, setDrag] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  const load = (d = dir) => api<{ path: string; entries: Entry[]; panelUser?: string }>(`${base}?path=${encodeURIComponent(d)}`)
    .then((r) => { setEntries(r.entries); setDir(r.path); setPanelUser(r.panelUser ?? ''); setSel(new Set()); setError(''); }).catch((e) => setError(e.message));
  useEffect(() => { void load(''); }, [siteId]);

  const act = async (label: string, fn: () => Promise<unknown>) => { setBusy(label); setError(''); try { await fn(); await load(); } catch (e) { setError((e as Error).message); } setBusy(''); };

  const upload = (files: FileList | File[]) => act('Envoi…', async () => {
    for (const f of Array.from(files)) {
      await new Promise<void>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', `/api${base}/upload?path=${encodeURIComponent(dir)}&name=${encodeURIComponent(f.name)}`);
        xhr.setRequestHeader('Content-Type', 'application/x-file-upload');
        xhr.upload.onprogress = (e) => { if (e.lengthComputable) setBusy(`Envoi de ${f.name} : ${Math.round((e.loaded / e.total) * 100)} %`); };
        xhr.onload = () => (xhr.status < 300 ? resolve() : reject(new Error((() => { try { return (JSON.parse(xhr.responseText) as { error: string }).error; } catch { return `Erreur ${xhr.status}`; } })())));
        xhr.onerror = () => reject(new Error('Envoi interrompu'));
        xhr.send(f);
      });
    }
  });

  const open = async (e: Entry) => {
    const p = join(dir, e.name);
    if (e.type === 'dir' || e.type === 'link') { await load(p); return; }
    try { const r = await api<{ content: string }>(`${base}/content?path=${encodeURIComponent(p)}`); setEdit({ path: p, content: r.content, dirty: false }); }
    catch (er) { setError((er as Error).message); }
  };
  const save = async () => { if (!edit) return; try { await api(`${base}/content`, 'PUT', { path: edit.path, content: edit.content }); setEdit({ ...edit, dirty: false }); void load(); } catch (e) { setError((e as Error).message); } };

  const zipUrl = (paths: string[]) => `/api${base}/zip?${paths.map((p) => `path=${encodeURIComponent(p)}`).join('&')}${paths.length ? '&' : ''}exclude=${excl ? 1 : 0}`;
  const chosen = entries.filter((e) => sel.has(e.name));
  const toggle = (n: string) => setSel((c) => { const x = new Set(c); if (x.has(n)) x.delete(n); else x.add(n); return x; });
  const chown = (owner: 'panel' | 'www-data') => {
    const rec = chosen.some((e) => e.type === 'dir') ? confirm('Appliquer aussi à tout le contenu des dossiers sélectionnés ?') : false;
    void act('Changement de propriétaire…', async () => {
      const r = await api<{ message: string }>(`${base}/chown`, 'POST', { paths: chosen.map((e) => join(dir, e.name)), owner, recursive: rec });
      setInfo(r.message);
    });
  };
  const wrong = (e: Entry) => !!panelUser && !!e.owner && e.owner !== panelUser && e.owner !== 'www-data';
  const crumbs = dir ? dir.split('/') : [];
  return (
    <div className="card" onDragOver={(e) => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)}
      onDrop={(e) => { e.preventDefault(); setDrag(false); if (e.dataTransfer.files.length) void upload(e.dataTransfer.files); }}
      style={drag ? { outline: '2px dashed var(--primary)' } : undefined}>
      <div className="actions" style={{ justifyContent: 'space-between', marginBottom: 10 }}>
        <div className="mono" style={{ display: 'flex', gap: 4, flexWrap: 'wrap', alignItems: 'center' }}>
          <button className="btn sm ghost" onClick={() => load('')}>🏠 racine</button>
          {crumbs.map((c, i) => (<span key={i}>/ <button className="btn sm ghost" onClick={() => load(crumbs.slice(0, i + 1).join('/'))}>{c}</button></span>))}
        </div>
        <div className="actions">
          <input ref={input} type="file" multiple hidden onChange={(e) => { if (e.target.files?.length) void upload(e.target.files); e.target.value = ''; }} />
          <button className="btn sm primary" onClick={() => input.current?.click()}>⬆ Envoyer</button>
          <button className="btn sm" onClick={() => { const n = prompt('Nom du nouveau dossier'); if (n) void act('', () => api(`${base}/mkdir`, 'POST', { path: join(dir, n) })); }}>📁 Dossier</button>
          <button className="btn sm" onClick={() => { const n = prompt('Nom du nouveau fichier'); if (n) void act('', () => api(`${base}/content`, 'PUT', { path: join(dir, n), content: '' })); }}>📄 Fichier</button>
          <a className="btn sm" href={zipUrl(dir ? [dir] : [])} title="Télécharge le dossier courant (tout le projet à la racine) en .zip">🗜 {dir ? 'Dossier' : 'Projet'} en .zip</a>
          <button className="btn sm" onClick={() => load()}>↻</button>
        </div>
      </div>
      <label className="sub" style={{ color: 'var(--muted)', display: 'flex', gap: 6, alignItems: 'center', marginBottom: 8 }}>
        <input type="checkbox" checked={excl} onChange={(e) => setExcl(e.target.checked)} style={{ width: 'auto' }} /> Exclure <span className="mono">node_modules</span>, <span className="mono">.git</span> et <span className="mono">.next</span> des ZIP
      </label>
      {chosen.length > 0 && (
        <div className="notice actions" style={{ marginBottom: 8, flexWrap: 'wrap' }}>
          <strong>{chosen.length} sélectionné{chosen.length > 1 ? 's' : ''}</strong>
          <a className="btn sm" href={zipUrl(chosen.map((e) => join(dir, e.name)))}>🗜 Télécharger en .zip</a>
          {me.role === 'admin' && (
            <>
              <button className="btn sm" onClick={() => chown('panel')} title="Propriétaire : l'utilisateur du panel (ce qui permet de les modifier ici)">👤 Propriétaire → {panelUser || 'panel'}</button>
              <button className="btn sm" onClick={() => chown('www-data')}>👤 Propriétaire → www-data</button>
            </>
          )}
          <button className="btn sm ghost" onClick={() => setSel(new Set())}>Désélectionner</button>
        </div>
      )}
      {info && <div style={{ color: 'var(--ok)', marginBottom: 8 }}>{info}</div>}
      {error && <div className="error">{error}</div>}
      {busy && <div className="sub" style={{ color: 'var(--muted)', marginBottom: 8 }}>{busy}</div>}
      <div style={{ overflow: 'auto', maxHeight: 'calc(100vh - 360px)' }}>
        <table>
          <thead><tr><th style={{ width: 28 }}><input type="checkbox" style={{ width: 'auto' }} checked={entries.length > 0 && sel.size === entries.length} onChange={(e) => setSel(e.target.checked ? new Set(entries.map((x) => x.name)) : new Set())} /></th><th>Nom</th><th>Taille</th><th>Propriétaire</th><th>Modifié</th><th /></tr></thead>
          <tbody>
            {dir && <tr className="click" onClick={() => load(dir.split('/').slice(0, -1).join('/'))}><td colSpan={6}>⬆ ..</td></tr>}
            {entries.map((e) => (
              <tr key={e.name}>
                <td><input type="checkbox" style={{ width: 'auto' }} checked={sel.has(e.name)} onChange={() => toggle(e.name)} /></td>
                <td><button className="btn ghost sm" style={{ border: 0, padding: 0 }} onClick={() => open(e)}>{e.type === 'dir' ? '📁' : e.type === 'link' ? '🔗' : '📄'} <span className="mono">{e.name}</span></button></td>
                <td>{e.type === 'file' ? fmtSize(e.size) : ''}</td>
                <td className="mono" style={wrong(e) ? { color: 'var(--warn)' } : { color: 'var(--muted)' }} title={wrong(e) ? `Appartient à ${e.owner} : le panel ne peut pas le modifier` : undefined}>{e.owner ? `${e.owner}:${e.group}` : ''}</td>
                <td style={{ whiteSpace: 'nowrap' }}>{new Date(e.mtime).toLocaleString()}</td>
                <td><div className="actions" style={{ justifyContent: 'flex-end' }}>
                  {e.type === 'file' && <a className="btn sm" href={`/api${base}/download?path=${encodeURIComponent(join(dir, e.name))}`}>⬇</a>}
                  {e.type === 'file' && isArchive(e.name) && <button className="btn sm" onClick={() => act('Extraction…', async () => { const r = await api<{ files?: number }>(`${base}/extract`, 'POST', { path: join(dir, e.name) }); setInfo(r.files ? `${r.files} fichier(s) extrait(s).` : 'Archive extraite.'); })}>Extraire</button>}
                  {e.type === 'dir' && <a className="btn sm" href={zipUrl([join(dir, e.name)])} title="Télécharger ce dossier en .zip">🗜</a>}
                  <button className="btn sm" onClick={() => { const n = prompt('Nouveau nom', e.name); if (n && n !== e.name) void act('', () => api(`${base}/rename`, 'POST', { from: join(dir, e.name), to: join(dir, n) })); }}>✏</button>
                  <button className="btn sm danger" onClick={() => confirm(`Supprimer « ${e.name} »${e.type === 'dir' ? ' et tout son contenu' : ''} ?`) && act('', () => api(`${base}`, 'DELETE', { path: join(dir, e.name) }))}>🗑</button>
                </div></td>
              </tr>
            ))}
            {entries.length === 0 && <tr><td colSpan={6} className="empty">Dossier vide — glissez des fichiers ici pour les envoyer.</td></tr>}
          </tbody>
        </table>
      </div>

      {edit && (
        <div className="modal-bg" onClick={() => (!edit.dirty || confirm('Fermer sans enregistrer ?')) && setEdit(null)}>
          <div className="card modal" style={{ width: 'min(960px, 100%)' }} onClick={(e) => e.stopPropagation()}>
            <div className="actions" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
              <h2 className="mono" style={{ fontSize: 16 }}>{edit.path}{edit.dirty ? ' •' : ''}</h2>
              <div className="actions">
                <button className="btn sm primary" disabled={!edit.dirty} onClick={save}>💾 Enregistrer (Ctrl+S)</button>
                <button className="btn sm" onClick={() => (!edit.dirty || confirm('Fermer sans enregistrer ?')) && setEdit(null)}>Fermer</button>
              </div>
            </div>
            <textarea value={edit.content} spellCheck={false} style={{ minHeight: '60vh', tabSize: 2, whiteSpace: 'pre' }}
              onChange={(e) => setEdit({ ...edit, content: e.target.value, dirty: true })}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); void save(); }
                if (e.key === 'Tab') { e.preventDefault(); const t = e.currentTarget; const s = t.selectionStart; setEdit({ ...edit, content: edit.content.slice(0, s) + '  ' + edit.content.slice(t.selectionEnd), dirty: true }); requestAnimationFrame(() => { t.selectionStart = t.selectionEnd = s + 2; }); }
              }} />
          </div>
        </div>
      )}
    </div>
  );
}
