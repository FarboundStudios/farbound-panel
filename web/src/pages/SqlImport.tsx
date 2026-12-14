import { useEffect, useRef, useState } from 'react';
import { api } from '../api';

interface State { running: boolean; phase: string; ok: boolean | null; bytes: number; lines: string[] }
const fmtMo = (n: number) => `${(n / 1048576).toFixed(1)} Mo`;

/** Fenêtre d'import d'un fichier .sql / .sql.gz : envoi avec progression, puis suivi de l'exécution. */
export default function SqlImport({ dbId, onClose, onDone }: { dbId: string; onClose: () => void; onDone: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [cont, setCont] = useState(false);
  const [pct, setPct] = useState<number | null>(null);
  const [state, setState] = useState<State | null>(null);
  const [error, setError] = useState('');
  const box = useRef<HTMLPreElement>(null);

  // Suivi de l'exécution une fois le fichier reçu par le serveur.
  const watching = pct === 100 || state?.running;
  useEffect(() => {
    if (!watching) return;
    let stop = false;
    const tick = async () => {
      try {
        const s = await api<State>(`/databases/${dbId}/import`);
        if (stop) return;
        setState(s);
        if (s.running) setTimeout(tick, 1500); else onDone();
      } catch (e) { if (!stop) setError((e as Error).message); }
    };
    void tick();
    return () => { stop = true; };
  }, [watching, dbId]);
  useEffect(() => { if (box.current) box.current.scrollTop = box.current.scrollHeight; }, [state?.lines.length]);

  const send = () => {
    if (!file) return;
    setError(''); setPct(0); setState(null);
    // XMLHttpRequest : seul moyen d'avoir la progression de l'envoi. Le fichier part tel quel, en flux (pas de formulaire).
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/databases/${dbId}/import${cont ? '?continue=1' : ''}`);
    xhr.setRequestHeader('Content-Type', 'application/x-sql-upload');
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) setPct(Math.min(99, Math.round((e.loaded / e.total) * 100))); };
    xhr.onload = () => {
      if (xhr.status === 202) setPct(100);
      else { setPct(null); try { setError((JSON.parse(xhr.responseText) as { error?: string }).error ?? `Erreur ${xhr.status}`); } catch { setError(`Erreur ${xhr.status}`); } }
    };
    xhr.onerror = () => { setPct(null); setError('Envoi interrompu (réseau)'); };
    xhr.send(file);
  };

  const busy = pct !== null && !(state && !state.running);
  return (
    <div className="modal-bg" onClick={() => !busy && onClose()}>
      <div className="card modal" style={{ width: 'min(720px, 100%)' }} onClick={(e) => e.stopPropagation()}>
        <h2>Importer un fichier SQL</h2>
        <p className="sub" style={{ color: 'var(--muted)', margin: '6px 0 12px' }}>
          Fichier <span className="mono">.sql</span> ou <span className="mono">.sql.gz</span> (dump mysqldump / pg_dump), 1 Go maximum. L’import s’exécute avec un compte temporaire limité à <strong>cette base</strong> :
          les instructions touchant une autre base ou demandant des droits d’administration sont refusées, et les clauses <span className="mono">DEFINER</span> sont retirées automatiquement.
        </p>
        {!state && (
          <>
            <label className="field"><span>Fichier</span>
              <input type="file" accept=".sql,.gz,.sql.gz,text/plain,application/gzip" disabled={busy} onChange={(e) => setFile(e.target.files?.[0] ?? null)} /></label>
            <label className="check"><input type="checkbox" checked={cont} disabled={busy} onChange={(e) => setCont(e.target.checked)} />Continuer malgré les erreurs (ignorer les instructions refusées)</label>
            <p className="sub" style={{ color: 'var(--warn)' }}>Les tables existantes ne sont pas supprimées : un dump qui contient « DROP TABLE IF EXISTS » les remplacera.</p>
          </>
        )}
        {pct !== null && pct < 100 && <div className="bar" style={{ margin: '10px 0' }}><i style={{ width: `${pct}%` }} /></div>}
        {pct !== null && pct < 100 && <div className="sub" style={{ color: 'var(--muted)' }}>Envoi : {pct} % {file && `(${fmtMo(file.size)})`}</div>}
        {state && (
          <>
            <div className="actions" style={{ justifyContent: 'space-between' }}>
              <strong>{state.running ? state.phase : state.ok ? '✔ Import terminé' : '✘ Import échoué'}</strong>
              <span className="sub" style={{ color: 'var(--muted)' }}>{fmtMo(state.bytes)} exécutés</span>
            </div>
            <pre ref={box} className="console" style={{ height: 200, marginTop: 8 }}>{state.lines.join('\n') || '…'}</pre>
          </>
        )}
        {error && <div className="error">{error}</div>}
        <div className="actions" style={{ marginTop: 12, justifyContent: 'flex-end' }}>
          <button className="btn" disabled={busy} onClick={onClose}>{state && !state.running ? 'Fermer' : 'Annuler'}</button>
          {!state && <button className="btn primary" disabled={!file || busy} onClick={send}>{busy ? 'Envoi…' : 'Importer'}</button>}
        </div>
      </div>
    </div>
  );
}
