import { useEffect, useRef, useState } from 'react';
import { api } from '../api';

interface Manifest { createdAt: number; panel: boolean; trigger: string; panelVersion: string; sites: { domain: string }[]; databases: { id: number; name: string; server: string }[] }
interface Backup { name: string; size: number; createdAt: number; manifest: Manifest | null }
interface State { running: boolean; step: string; ok: boolean | null; name: string | null; lines: string[] }
interface Config { enabled: boolean; schedule: string; keep: number; panel: boolean; sites: 'all' | number[]; databases: 'all' | number[] }
interface Data {
  backups: Backup[]; state: State; config: Config; next: number | null; free: { total: number; free: number } | null;
  sites: { id: number; domain: string }[]; databases: { id: number; name: string; server: string }[];
}
const fmt = (n: number) => (n < 1048576 ? `${(n / 1024).toFixed(0)} Ko` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} Mo` : `${(n / 1073741824).toFixed(2)} Go`);
const SCHEDULES: [string, string][] = [['Tous les jours à 3 h', '0 3 * * *'], ['Toutes les 12 h', '0 */12 * * *'], ['Chaque dimanche à 3 h', '0 3 * * 0'], ['Toutes les heures', '0 * * * *']];

export default function Backups() {
  const [d, setD] = useState<Data | null>(null);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');
  const [restore, setRestore] = useState<Backup | null>(null);
  const [cfg, setCfg] = useState<Config | null>(null);
  const box = useRef<HTMLPreElement>(null);

  const load = () => api<Data>('/backups').then((r) => { setD(r); setCfg((c) => c ?? r.config); }).catch((e) => setError(e.message));
  useEffect(() => { void load(); }, []);
  const running = d?.state.running;
  useEffect(() => { if (!running) return; const t = setInterval(load, 1500); return () => clearInterval(t); }, [running]);
  useEffect(() => { if (box.current) box.current.scrollTop = box.current.scrollHeight; }, [d?.state.lines.length]);

  const run = async (fn: () => Promise<unknown>) => { setError(''); setInfo(''); try { await fn(); await load(); } catch (e) { setError((e as Error).message); } };
  if (!d || !cfg) return <div className="empty">{error || 'Chargement…'}</div>;

  const lowDisk = d.free && d.free.free < 1024 ** 3;
  return (
    <>
      <div className="topbar">
        <div><h1>Sauvegardes</h1><div className="sub">Sites, bases de données et données du panel · stockées sur ce serveur dans <span className="mono">/var/lib/farboundpanel/backups</span></div></div>
        <button className="btn primary" disabled={running} onClick={() => run(() => api('/backups', 'POST', { panel: true, sites: 'all', databases: 'all' }))}>💾 Sauvegarder maintenant</button>
      </div>
      {error && <div className="error">{error}</div>}
      {info && <div style={{ color: 'var(--ok)', marginBottom: 12 }}>{info}</div>}
      <div className="notice">⚠ Une sauvegarde qui reste sur le même serveur ne protège pas d’une panne du serveur : <strong>téléchargez-en régulièrement une copie ailleurs</strong> (ou copiez le dossier avec <code>rsync</code>/<code>scp</code>). Les archives contiennent des secrets : ne les partagez pas.</div>
      {lowDisk && <div className="error">Espace disque faible : {fmt(d.free!.free)} libres.</div>}

      {(running || d.state.lines.length > 0) && (
        <div className="card" style={{ marginBottom: 16 }}>
          <div className="actions" style={{ justifyContent: 'space-between' }}>
            <strong>{d.state.name}</strong>
            <span className={`badge ${d.state.ok === true ? 'ok' : d.state.ok === false ? 'danger' : ''}`}>{running ? `${d.state.step}…` : d.state.ok ? 'Terminée' : 'Échec'}</span>
          </div>
          <pre ref={box} className="console" style={{ height: 150, marginTop: 8 }}>{d.state.lines.join('\n') || '…'}</pre>
        </div>
      )}

      <div className="card" style={{ marginBottom: 16 }}>
        <h2 style={{ marginBottom: 8 }}>Sauvegardes disponibles</h2>
        {d.backups.length === 0 ? <div className="empty">Aucune sauvegarde pour le moment.</div> : (
          <table>
            <thead><tr><th>Date</th><th>Contenu</th><th>Taille</th><th /></tr></thead>
            <tbody>{d.backups.map((b) => (
              <tr key={b.name}>
                <td style={{ whiteSpace: 'nowrap' }}>{new Date(b.createdAt).toLocaleString()}<div className="sub mono" style={{ color: 'var(--muted)' }}>{b.manifest?.trigger === 'schedule' ? 'automatique' : 'manuelle'}</div></td>
                <td>{b.manifest ? `${b.manifest.panel ? 'panel · ' : ''}${b.manifest.sites.length} site(s) · ${b.manifest.databases.length} base(s)` : '—'}</td>
                <td>{fmt(b.size)}</td>
                <td><div className="actions" style={{ justifyContent: 'flex-end' }}>
                  <a className="btn sm" href={`/api/backups/${b.name}/download`}>⬇ Télécharger</a>
                  <button className="btn sm" onClick={() => setRestore(b)}>↩ Restaurer</button>
                  <button className="btn sm danger" onClick={() => confirm('Supprimer cette sauvegarde ?') && run(() => api(`/backups/${b.name}`, 'DELETE'))}>🗑</button>
                </div></td>
              </tr>
            ))}</tbody>
          </table>
        )}
        {d.free && <p className="sub" style={{ color: 'var(--muted)', marginTop: 10 }}>Espace libre : {fmt(d.free.free)} sur {fmt(d.free.total)}.</p>}
      </div>

      <div className="card">
        <h2 style={{ marginBottom: 8 }}>Sauvegarde automatique</h2>
        <label className="check"><input type="checkbox" checked={cfg.enabled} onChange={(e) => setCfg({ ...cfg, enabled: e.target.checked })} />Activer la sauvegarde automatique</label>
        <div className="row">
          <label className="field"><span>Planification (cron, heure du serveur)</span><input className="mono" value={cfg.schedule} onChange={(e) => setCfg({ ...cfg, schedule: e.target.value })} /></label>
          <label className="field" style={{ flex: '0 0 200px' }}><span>Sauvegardes conservées</span><input type="number" min={1} max={60} value={cfg.keep} onChange={(e) => setCfg({ ...cfg, keep: Number(e.target.value) })} /></label>
        </div>
        <div className="actions" style={{ marginBottom: 10 }}>{SCHEDULES.map(([l, e]) => <button key={e} className="btn sm" onClick={() => setCfg({ ...cfg, schedule: e })}>{l}</button>)}</div>
        <label className="check"><input type="checkbox" checked={cfg.panel} onChange={(e) => setCfg({ ...cfg, panel: e.target.checked })} />Données du panel (comptes, réglages, clé secrète)</label>
        <label className="check"><input type="checkbox" checked={cfg.sites === 'all'} onChange={(e) => setCfg({ ...cfg, sites: e.target.checked ? 'all' : [] })} />Tous les sites</label>
        {cfg.sites !== 'all' && <div className="grid cols-4" style={{ marginBottom: 10 }}>{d.sites.map((s) => (
          <label key={s.id} className="check" style={{ marginBottom: 2 }}><input type="checkbox" checked={(cfg.sites as number[]).includes(s.id)}
            onChange={(e) => setCfg({ ...cfg, sites: e.target.checked ? [...(cfg.sites as number[]), s.id] : (cfg.sites as number[]).filter((x) => x !== s.id) })} />{s.domain}</label>))}</div>}
        <label className="check"><input type="checkbox" checked={cfg.databases === 'all'} onChange={(e) => setCfg({ ...cfg, databases: e.target.checked ? 'all' : [] })} />Toutes les bases de données</label>
        {cfg.databases !== 'all' && <div className="grid cols-4" style={{ marginBottom: 10 }}>{d.databases.map((s) => (
          <label key={s.id} className="check" style={{ marginBottom: 2 }}><input type="checkbox" checked={(cfg.databases as number[]).includes(s.id)}
            onChange={(e) => setCfg({ ...cfg, databases: e.target.checked ? [...(cfg.databases as number[]), s.id] : (cfg.databases as number[]).filter((x) => x !== s.id) })} />{s.name}</label>))}</div>}
        <div className="actions" style={{ alignItems: 'center' }}>
          <button className="btn primary" onClick={() => run(async () => { await api('/backups/settings', 'PUT', cfg); setInfo('Réglages enregistrés.'); })}>Enregistrer</button>
          {cfg.enabled && d.next ? <span className="sub" style={{ color: 'var(--muted)' }}>Prochaine sauvegarde : {new Date(d.next).toLocaleString()}</span> : null}
        </div>
      </div>

      {restore && <RestoreModal b={restore} onClose={() => setRestore(null)} onDone={(m) => { setRestore(null); setInfo(m); void load(); }} onError={setError} />}
    </>
  );
}

function RestoreModal({ b, onClose, onDone, onError }: { b: Backup; onClose: () => void; onDone: (m: string) => void; onError: (m: string) => void }) {
  const [busy, setBusy] = useState(false);
  const go = async (body: unknown, label: string) => {
    if (!confirm(`Restaurer ${label} depuis cette sauvegarde ?\nLes fichiers / tables présents dans la sauvegarde seront remplacés.`)) return;
    setBusy(true);
    try { await api(`/backups/${b.name}/restore`, 'POST', body); onDone(`Restauration de ${label} lancée${'database_id' in (body as object) ? ' (suivez-la dans l’explorateur de la base)' : ' : terminée'}.`); } catch (e) { onError((e as Error).message); onClose(); }
    setBusy(false);
  };
  const m = b.manifest;
  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="card modal" style={{ width: 'min(640px, 100%)' }} onClick={(e) => e.stopPropagation()}>
        <h2>Restaurer — {new Date(b.createdAt).toLocaleString()}</h2>
        <p className="sub" style={{ color: 'var(--muted)', margin: '6px 0 12px' }}>Choisissez ce que vous voulez restaurer. Un site ou une base doit déjà exister dans le panel (recréez-le avec le même domaine / nom si besoin). Pensez à redémarrer un site Node après restauration.</p>
        {!m && <div className="error">Manifeste absent : contenu inconnu.</div>}
        {m && m.sites.length > 0 && <><h3 style={{ margin: '8px 0' }}>Fichiers des sites</h3><div className="actions">{m.sites.map((s) => <button key={s.domain} className="btn sm" disabled={busy} onClick={() => go({ type: 'site', domain: s.domain }, `le site ${s.domain}`)}>{s.domain}</button>)}</div></>}
        {m && m.databases.length > 0 && <><h3 style={{ margin: '14px 0 8px' }}>Bases de données</h3><div className="actions">{m.databases.map((x) => <button key={x.id} className="btn sm" disabled={busy} onClick={() => go({ type: 'database', database_id: x.id }, `la base ${x.name}`)}>{x.name}</button>)}</div></>}
        {m?.panel && <><h3 style={{ margin: '14px 0 8px' }}>Données du panel</h3><p className="sub" style={{ color: 'var(--muted)' }}>Se fait en ligne de commande, car le panel doit être arrêté :</p><pre className="console" style={{ height: 'auto' }}>sudo farboundpanel restore-panel /var/lib/farboundpanel/backups/{b.name}</pre></>}
        <div className="actions" style={{ justifyContent: 'flex-end', marginTop: 14 }}><button className="btn" onClick={onClose}>Fermer</button></div>
      </div>
    </div>
  );
}
