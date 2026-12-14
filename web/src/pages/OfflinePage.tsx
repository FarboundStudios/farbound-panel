import { useEffect, useState } from 'react';
import { api } from '../api';

interface SitePage { applicable: boolean; custom: boolean; html: string; defaultHtml: string; file: string }
interface DefaultPage { custom: boolean; html: string; builtin: string }

function Editor({ html, setHtml, onSave, onReset, resetLabel, busy, msg, error, extra }: {
  html: string; setHtml: (v: string) => void; onSave: () => void; onReset: () => void; resetLabel: string;
  busy: boolean; msg: string; error: string; extra?: React.ReactNode;
}) {
  return (
    <>
      <div className="grid cols-2">
        <label className="field" style={{ marginBottom: 0 }}><span>Code HTML (fichier autonome : CSS et images en ligne, 200 Ko maximum)</span>
          <textarea value={html} onChange={(e) => setHtml(e.target.value)} spellCheck={false} style={{ minHeight: 260 }} />
        </label>
        <div>
          <span style={{ color: 'var(--muted)', fontSize: 12, fontWeight: 500 }}>Aperçu</span>
          {/* sandbox sans autorisation : aucun script du HTML saisi ne s'exécute dans le panel */}
          <iframe title="Aperçu de la page hors ligne" sandbox="" srcDoc={html}
            style={{ width: '100%', height: 262, border: '1px solid var(--border)', borderRadius: 8, background: '#fff', marginTop: 5 }} />
        </div>
      </div>
      {error && <div className="error">{error}</div>}
      {msg && <div style={{ color: 'var(--ok)', margin: '8px 0' }}>{msg}</div>}
      <div className="actions" style={{ marginTop: 12 }}>
        <button className="btn primary" disabled={busy} onClick={onSave}>Enregistrer</button>
        <button className="btn" disabled={busy} onClick={onReset}>{resetLabel}</button>
        {extra}
      </div>
    </>
  );
}

/** Page affichée à la place du « 502 Bad Gateway » quand le site (Node.js / PHP) est arrêté ou ne répond pas. */
export function SiteOfflinePage({ siteId }: { siteId: number }) {
  const [page, setPage] = useState<SitePage | null>(null);
  const [html, setHtml] = useState('');
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = () => api<SitePage>(`/sites/${siteId}/offline-page`).then((p) => { setPage(p); setHtml(p.html); }).catch((e) => setError(e.message));
  useEffect(() => { void load(); }, [siteId]);

  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true); setError(''); setMsg('');
    try { await fn(); setMsg(ok); await load(); } catch (e) { setError((e as Error).message); }
    setBusy(false);
  };
  if (!page) return error ? <div className="error">{error}</div> : null;
  if (!page.applicable) return null;

  return (
    <div className="card" style={{ marginTop: 16 }}>
      <div className="actions" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
        <h2>Page « hors ligne »</h2>
        <span className={`badge ${page.custom ? 'ok' : ''}`}>{page.custom ? 'Page personnalisée' : 'Page par défaut du serveur'}</span>
      </div>
      <p className="sub" style={{ color: 'var(--muted)', marginTop: 0 }}>
        Affichée (code 503) à la place du « 502 Bad Gateway » quand ce site est arrêté, en plantage ou ne répond pas.
        Elle est enregistrée dans <span className="mono">{page.file}</span> à la racine du site : vous pouvez aussi la déposer par FTP.
      </p>
      <Editor html={html} setHtml={setHtml} busy={busy} msg={msg} error={error}
        onSave={() => run(() => api(`/sites/${siteId}/offline-page`, 'PUT', { html }), 'Page enregistrée : elle est servie immédiatement.')}
        resetLabel="Revenir à la page par défaut"
        onReset={() => run(() => api(`/sites/${siteId}/offline-page`, 'DELETE'), 'Page par défaut rétablie.')}
        extra={page.custom ? null : <button className="btn ghost" onClick={() => setHtml(page.defaultHtml)}>Recharger le modèle</button>} />
    </div>
  );
}

/** Page par défaut de tout le serveur (administrateur). */
export function DefaultOfflinePage({ onClose }: { onClose: () => void }) {
  const [page, setPage] = useState<DefaultPage | null>(null);
  const [html, setHtml] = useState('');
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = () => api<DefaultPage>('/offline-page').then((p) => { setPage(p); setHtml(p.html); }).catch((e) => setError(e.message));
  useEffect(() => { void load(); }, []);
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true); setError(''); setMsg('');
    try { await fn(); setMsg(ok); await load(); } catch (e) { setError((e as Error).message); }
    setBusy(false);
  };

  return (
    <div className="modal-bg" onMouseDown={onClose}>
      <div className="card modal" style={{ width: 'min(980px, 100%)' }} onMouseDown={(e) => e.stopPropagation()}>
        <div className="actions" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
          <h2>Page « hors ligne » par défaut</h2>
          <button className="btn sm" onClick={onClose}>Fermer</button>
        </div>
        <p className="sub" style={{ color: 'var(--muted)', marginTop: 0 }}>
          Utilisée par tous les sites Node.js et PHP qui n'ont pas leur propre <span className="mono">offline.html</span>.
        </p>
        {page && (
          <Editor html={html} setHtml={setHtml} busy={busy} msg={msg} error={error}
            onSave={() => run(() => api('/offline-page', 'PUT', { html }), 'Page enregistrée et appliquée à tous les sites.')}
            resetLabel="Revenir au modèle d'origine"
            onReset={() => run(() => api('/offline-page', 'DELETE'), 'Modèle d’origine rétabli.')}
            extra={<span className={`badge ${page.custom ? 'ok' : ''}`}>{page.custom ? 'Personnalisée' : 'Modèle d’origine'}</span>} />
        )}
        {!page && error && <div className="error">{error}</div>}
      </div>
    </div>
  );
}
