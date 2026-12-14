import { Fragment, useEffect, useState } from 'react';
import { api, type SiteView } from '../api';

type Kind = 'url' | 'command' | 'php';
interface Header { name: string; value: string }
interface UrlCfg { url: string; method: string; headers: Record<string, string>; body: string; expect: string; follow_redirects: boolean; verify_tls: boolean }
interface Task {
  id: number; name: string; kind: Kind; site_id: number | null; site_domain?: string | null; owner?: string; schedule: string;
  timeout_s: number; enabled: boolean; running: boolean; next_run: number | null; last_run: number | null; last_status: string | null;
  last_duration: number | null; config: Partial<UrlCfg> & { command?: string; script?: string; args?: string };
}
interface Run { id: number; started: number; duration_ms: number; status: string; trigger: string; output: string }

const PRESETS: [string, string][] = [
  ['Toutes les minutes', '* * * * *'], ['Toutes les 5 minutes', '*/5 * * * *'], ['Toutes les 15 minutes', '*/15 * * * *'],
  ['Toutes les heures', '0 * * * *'], ['Tous les jours à 3 h', '0 3 * * *'], ['Chaque lundi à 8 h', '0 8 * * 1'], ['Le 1er du mois', '0 0 1 * *'],
];
const KIND_LABEL: Record<Kind, string> = { url: 'Requête URL', command: 'Commande shell', php: 'Script PHP' };
const fmt = (t: number | null) => (t ? new Date(t).toLocaleString() : '—');
const statusBadge = (s: string | null) => s === 'ok' ? <span className="badge ok">Succès</span> : s === 'timeout' ? <span className="badge danger">Délai dépassé</span> : s ? <span className="badge danger">Échec</span> : <span className="badge">Jamais exécutée</span>;

export default function Cron() {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [sites, setSites] = useState<SiteView[]>([]);
  const [edit, setEdit] = useState<Task | 'new' | null>(null);
  const [history, setHistory] = useState<Task | null>(null);
  const [error, setError] = useState('');

  const load = () => api<Task[]>('/cron/tasks').then(setTasks).catch((e) => setError(e.message));
  useEffect(() => { void load(); api<SiteView[]>('/sites').then(setSites).catch(() => {}); }, []);
  useEffect(() => { const t = setInterval(load, 5000); return () => clearInterval(t); }, []);

  const act = async (fn: () => Promise<unknown>) => { setError(''); try { await fn(); await load(); } catch (e) { setError((e as Error).message); } };

  return (
    <>
      <div className="topbar">
        <div><h1>Tâches planifiées</h1><div className="sub">Requêtes URL, commandes et scripts exécutés à intervalles réguliers (heure du serveur)</div></div>
        <button className="btn primary" onClick={() => setEdit('new')}>+ Nouvelle tâche</button>
      </div>
      {error && <div className="error">{error}</div>}
      <div className="card">
        {tasks.length === 0 ? <div className="empty">Aucune tâche. Exemple : appeler une URL de cron toutes les 5 minutes.</div> : (
          <table>
            <thead><tr><th>Nom</th><th>Type</th><th>Planification</th><th>Prochaine</th><th>Dernière exécution</th><th /></tr></thead>
            <tbody>{tasks.map((t) => (
              <tr key={t.id} style={t.enabled ? undefined : { opacity: 0.6 }}>
                <td><strong>{t.name}</strong>{t.site_domain && <div className="sub" style={{ color: 'var(--muted)' }}>{t.site_domain}</div>}{t.owner && <div className="sub" style={{ color: 'var(--muted)' }}>par {t.owner}</div>}</td>
                <td>{KIND_LABEL[t.kind]}<div className="sub mono" style={{ color: 'var(--muted)', maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {t.kind === 'url' ? `${t.config.method} ${t.config.url}` : t.kind === 'command' ? t.config.command : t.config.script}</div></td>
                <td className="mono">{t.schedule}</td>
                <td>{t.enabled ? fmt(t.next_run) : <span className="badge">Désactivée</span>}</td>
                <td>{t.running ? <span className="badge">En cours…</span> : statusBadge(t.last_status)}<div className="sub" style={{ color: 'var(--muted)' }}>{fmt(t.last_run)}{t.last_duration !== null && ` · ${t.last_duration} ms`}</div></td>
                <td><div className="actions" style={{ justifyContent: 'flex-end' }}>
                  <button className="btn sm" disabled={t.running} onClick={() => act(() => api(`/cron/tasks/${t.id}/run`, 'POST'))}>▶ Lancer</button>
                  <button className="btn sm" onClick={() => setHistory(t)}>Historique</button>
                  <button className="btn sm" onClick={() => setEdit(t)}>Modifier</button>
                  <button className="btn sm" onClick={() => act(() => api(`/cron/tasks/${t.id}/toggle`, 'POST'))}>{t.enabled ? 'Désactiver' : 'Activer'}</button>
                  <button className="btn sm danger" onClick={() => confirm(`Supprimer « ${t.name} » ?`) && act(() => api(`/cron/tasks/${t.id}`, 'DELETE'))}>Supprimer</button>
                </div></td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </div>
      {edit && <TaskForm task={edit === 'new' ? null : edit} sites={sites} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); void load(); }} />}
      {history && <History task={history} onClose={() => setHistory(null)} />}
    </>
  );
}

function TaskForm({ task, sites, onClose, onSaved }: { task: Task | null; sites: SiteView[]; onClose: () => void; onSaved: () => void }) {
  const c = task?.config ?? {};
  const [name, setName] = useState(task?.name ?? '');
  const [kind, setKind] = useState<Kind>(task?.kind ?? 'url');
  const [schedule, setSchedule] = useState(task?.schedule ?? '*/5 * * * *');
  const [timeout, setTimeoutS] = useState(task?.timeout_s ?? 60);
  const [siteId, setSiteId] = useState<number | ''>(task?.site_id ?? '');
  const [url, setUrl] = useState(c.url ?? 'https://');
  const [method, setMethod] = useState(c.method ?? 'GET');
  const [headers, setHeaders] = useState<Header[]>(Object.entries(c.headers ?? {}).map(([name, value]) => ({ name, value })));
  const [body, setBody] = useState(c.body ?? '');
  const [expect, setExpect] = useState(c.expect ?? '');
  const [follow, setFollow] = useState(c.follow_redirects ?? true);
  const [verify, setVerify] = useState(c.verify_tls ?? true);
  const [command, setCommand] = useState(c.command ?? '');
  const [script, setScript] = useState(c.script ?? 'cron.php');
  const [args, setArgs] = useState(c.args ?? '');
  const [next, setNext] = useState<number[]>([]);
  const [schedErr, setSchedErr] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => {
      api<{ next: number[] }>('/cron/preview', 'POST', { schedule }).then((r) => { setNext(r.next); setSchedErr(''); }).catch((e) => { setNext([]); setSchedErr(e.message); });
    }, 300);
    return () => clearTimeout(t);
  }, [schedule]);

  const save = async () => {
    setBusy(true); setError('');
    const payload = {
      name, kind, schedule, timeout_s: timeout, enabled: task?.enabled ?? true, site_id: kind === 'url' ? (siteId === '' ? null : siteId) : siteId === '' ? null : siteId,
      ...(kind === 'url' ? { url: { url, method, headers: headers.filter((h) => h.name.trim()), body, expect, follow_redirects: follow, verify_tls: verify } } : {}),
      ...(kind === 'command' ? { command } : {}),
      ...(kind === 'php' ? { php: { script, args } } : {}),
    };
    try { await api(task ? `/cron/tasks/${task.id}` : '/cron/tasks', task ? 'PUT' : 'POST', payload); onSaved(); } catch (e) { setError((e as Error).message); }
    setBusy(false);
  };

  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="card modal" style={{ width: 'min(720px, 100%)' }} onClick={(e) => e.stopPropagation()}>
        <h2>{task ? 'Modifier la tâche' : 'Nouvelle tâche planifiée'}</h2>
        <label className="field"><span>Nom</span><input value={name} onChange={(e) => setName(e.target.value)} placeholder="ex. Cron WordPress" /></label>
        <div className="tabs">{(['url', 'command', 'php'] as Kind[]).map((k) => <button key={k} className={kind === k ? 'active' : ''} onClick={() => setKind(k)}>{KIND_LABEL[k]}</button>)}</div>

        {kind === 'url' && (
          <>
            <div className="row">
              <label className="field" style={{ flex: '0 0 120px' }}><span>Méthode</span>
                <select value={method} onChange={(e) => setMethod(e.target.value)}>{['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].map((m) => <option key={m}>{m}</option>)}</select></label>
              <label className="field"><span>URL</span><input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://exemple.com/cron.php?key=…" /></label>
            </div>
            <div className="field"><span style={{ color: 'var(--muted)', fontSize: 12 }}>En-têtes personnalisés (Authorization, X-Api-Key…)</span>
              {headers.map((h, i) => (
                <div key={i} className="row" style={{ marginBottom: 6 }}>
                  <input placeholder="Nom" value={h.name} onChange={(e) => setHeaders(headers.map((x, j) => j === i ? { ...x, name: e.target.value } : x))} />
                  <input placeholder="Valeur" value={h.value} onChange={(e) => setHeaders(headers.map((x, j) => j === i ? { ...x, value: e.target.value } : x))} />
                  <button className="btn sm danger" style={{ flex: 'none' }} onClick={() => setHeaders(headers.filter((_, j) => j !== i))}>✕</button>
                </div>
              ))}
              <button className="btn sm" style={{ width: 'fit-content' }} onClick={() => setHeaders([...headers, { name: '', value: '' }])}>+ En-tête</button>
            </div>
            {!['GET', 'HEAD'].includes(method) && <label className="field"><span>Corps de la requête (JSON, formulaire, texte…)</span><textarea value={body} onChange={(e) => setBody(e.target.value)} /></label>}
            <div className="row">
              <label className="field"><span>Codes attendus (vide = 2xx ; ex. 200,204 ou 200-299)</span><input value={expect} onChange={(e) => setExpect(e.target.value)} /></label>
            </div>
            <div className="actions">
              <label className="check"><input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} />Suivre les redirections</label>
              <label className="check"><input type="checkbox" checked={verify} onChange={(e) => setVerify(e.target.checked)} />Vérifier le certificat TLS</label>
            </div>
          </>
        )}
        {kind !== 'url' && (
          <label className="field"><span>Site (la tâche s’exécute dans son dossier)</span>
            <select value={siteId} onChange={(e) => setSiteId(e.target.value === '' ? '' : Number(e.target.value))}>
              <option value="">— choisir —</option>{sites.map((s) => <option key={s.id} value={s.id}>{s.domain}</option>)}</select></label>
        )}
        {kind === 'command' && <label className="field"><span>Commande (sh)</span><textarea value={command} onChange={(e) => setCommand(e.target.value)} placeholder="php artisan schedule:run  ·  node scripts/clean.js  ·  ./backup.sh" /></label>}
        {kind === 'php' && (
          <div className="row">
            <label className="field"><span>Script PHP (relatif au dossier du site)</span><input value={script} onChange={(e) => setScript(e.target.value)} /></label>
            <label className="field"><span>Arguments</span><input value={args} onChange={(e) => setArgs(e.target.value)} /></label>
          </div>
        )}

        <div className="row">
          <label className="field"><span>Planification (cron : minute heure jour mois jour-semaine)</span>
            <input className="mono" value={schedule} onChange={(e) => setSchedule(e.target.value)} /></label>
          <label className="field" style={{ flex: '0 0 150px' }}><span>Délai max. (s)</span><input type="number" min={1} max={3600} value={timeout} onChange={(e) => setTimeoutS(Number(e.target.value))} /></label>
        </div>
        <div className="actions" style={{ marginBottom: 8 }}>{PRESETS.map(([l, e]) => <button key={e} className="btn sm" onClick={() => setSchedule(e)}>{l}</button>)}</div>
        {schedErr ? <div className="error">{schedErr}</div> : next.length > 0 && <div className="sub" style={{ color: 'var(--muted)', marginBottom: 8 }}>Prochaines exécutions : {next.map((t) => new Date(t).toLocaleString()).join(' · ')}</div>}

        {error && <div className="error">{error}</div>}
        <div className="actions" style={{ marginTop: 12, justifyContent: 'flex-end' }}>
          <button className="btn" onClick={onClose}>Annuler</button>
          <button className="btn primary" disabled={busy || !name || !!schedErr} onClick={save}>{busy ? 'Enregistrement…' : 'Enregistrer'}</button>
        </div>
      </div>
    </div>
  );
}

function History({ task, onClose }: { task: Task; onClose: () => void }) {
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  useEffect(() => { const l = () => api<Run[]>(`/cron/tasks/${task.id}/runs`).then(setRuns).catch(() => {}); void l(); const t = setInterval(l, 3000); return () => clearInterval(t); }, [task.id]);
  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="card modal" style={{ width: 'min(820px, 100%)' }} onClick={(e) => e.stopPropagation()}>
        <div className="actions" style={{ justifyContent: 'space-between', marginBottom: 10 }}><h2>Historique — {task.name}</h2><button className="btn sm ghost" onClick={onClose}>✕ Fermer</button></div>
        {!runs ? <div className="empty">Chargement…</div> : runs.length === 0 ? <div className="empty">Aucune exécution pour le moment.</div> : (
          <table>
            <thead><tr><th>Date</th><th>Déclenchée par</th><th>Durée</th><th>Résultat</th></tr></thead>
            <tbody>{runs.map((r) => (
              <Fragment key={r.id}>
                <tr className="click" onClick={() => setOpen(open === r.id ? null : r.id)}>
                  <td>{fmt(r.started)}</td><td>{r.trigger === 'manual' ? 'Manuel' : 'Planification'}</td><td>{r.duration_ms} ms</td><td>{statusBadge(r.status)}</td>
                </tr>
                {open === r.id && <tr><td colSpan={4}><pre className="console" style={{ height: 'auto', maxHeight: 260 }}>{r.output || '(aucune sortie)'}</pre></td></tr>}
              </Fragment>
            ))}</tbody>
          </table>
        )}
      </div>
    </div>
  );
}
