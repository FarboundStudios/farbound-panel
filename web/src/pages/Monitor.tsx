import { useEffect, useState } from 'react';
import { api } from '../api';
import { MonitorDetail } from './MonitorDetail';

interface Pt { ts: number; cpu: number; mem: number; disk: number; load1: number }
interface SiteRow { site_id: number; domain: string; type: string; enabled: number; path: string; expect: string; state: string; since: number | null; last_check: number | null; latency: number | null; status: number | null }
interface Ev { id: number; ts: number; domain: string; kind: string; detail: string }
interface Alerts { webhook: string; email: string; disk: number; mem: number; certDays: number; notify: { siteDown: boolean; resources: boolean; certs: boolean; backups: boolean } }
interface Data { now: { cpu: number; mem: number; disk: number; load: number; uptime: number; ramTotal: number; diskTotal: number }; series: Pt[]; sites: SiteRow[]; events: Ev[]; config: Alerts }

/** Courbe SVG simple (0–100 %), sans bibliothèque. */
function Chart({ pts, k, color, label }: { pts: Pt[]; k: 'cpu' | 'mem' | 'disk'; color: string; label: string }) {
  const W = 520, H = 110;
  const xs = pts.length > 1 ? (W - 2) / (pts[pts.length - 1]!.ts - pts[0]!.ts || 1) : 0;
  const path = pts.map((p, i) => `${i ? 'L' : 'M'}${(1 + (p.ts - pts[0]!.ts) * xs).toFixed(1)},${(H - 4 - (Math.min(100, p[k]) / 100) * (H - 8)).toFixed(1)}`).join(' ');
  const last = pts[pts.length - 1]?.[k];
  return (
    <div className="card" style={{ padding: 12 }}>
      <div className="actions" style={{ justifyContent: 'space-between' }}><strong>{label}</strong><span className="mono" style={{ color }}>{last !== undefined ? `${last} %` : '—'}</span></div>
      <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', height: 110, display: 'block' }} role="img" aria-label={label}>
        {[0, 50, 100].map((v) => <line key={v} x1="0" x2={W} y1={H - 4 - (v / 100) * (H - 8)} y2={H - 4 - (v / 100) * (H - 8)} stroke="var(--border)" strokeWidth="1" />)}
        {pts.length > 1 && <path d={path} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" />}
      </svg>
      {pts.length < 2 && <div className="sub" style={{ color: 'var(--muted)' }}>Les mesures s’accumulent (une par minute).</div>}
    </div>
  );
}

const ago = (t: number | null) => { if (!t) return '—'; const s = Math.round((Date.now() - t) / 1000); return s < 90 ? `${s} s` : s < 5400 ? `${Math.round(s / 60)} min` : s < 129600 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} j`; };

export default function Monitor() {
  const [hours, setHours] = useState(24);
  const [d, setD] = useState<Data | null>(null);
  const [cfg, setCfg] = useState<Alerts | null>(null);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');

  const load = () => api<Data>(`/monitor/overview?hours=${hours}`).then((r) => { setD(r); setCfg((c) => c ?? r.config); setError(''); }).catch((e) => setError(e.message));
  useEffect(() => { void load(); const t = setInterval(load, 30_000); return () => clearInterval(t); }, [hours]);
  const run = async (fn: () => Promise<unknown>, ok = '') => { setError(''); setInfo(''); try { await fn(); setInfo(ok); await load(); } catch (e) { setError((e as Error).message); } };
  if (!d || !cfg) return <div className="empty">{error || 'Chargement…'}</div>;

  const badge = (s: string) => s === 'up' ? <span className="badge ok"><span className="dot" />En ligne</span> : s === 'down' ? <span className="badge danger"><span className="dot" />Hors ligne</span> : s === 'stopped' ? <span className="badge">Arrêté</span> : <span className="badge">En attente…</span>;
  return (
    <>
      <div className="topbar">
        <div><h1>Surveillance</h1><div className="sub">Ressources du serveur, disponibilité des sites et alertes · mesure toutes les minutes, conservée 7 jours</div></div>
        <div className="actions">{[1, 6, 24, 168].map((h) => <button key={h} className={`btn sm ${hours === h ? 'primary' : ''}`} onClick={() => setHours(h)}>{h === 168 ? '7 j' : `${h} h`}</button>)}</div>
      </div>
      {error && <div className="error">{error}</div>}
      {info && <div style={{ color: 'var(--ok)', marginBottom: 10 }}>{info}</div>}

      <div className="grid cols-3" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', marginBottom: 16 }}>
        <Chart pts={d.series} k="cpu" color="#6c7bff" label="Processeur" />
        <Chart pts={d.series} k="mem" color="#3ddc97" label="Mémoire" />
        <Chart pts={d.series} k="disk" color="#ffb454" label="Disque" />
      </div>

      <div className="card" style={{ marginBottom: 16 }}>
        <h2 style={{ marginBottom: 8 }}>Sites</h2>
        {d.sites.length === 0 ? <div className="empty">Aucun site.</div> : (
          <table>
            <thead><tr><th>Site</th><th>État</th><th>Depuis</th><th>Réponse</th><th>Dernier test</th><th /></tr></thead>
            <tbody>{d.sites.map((s) => (
              <tr key={s.site_id} style={s.enabled ? undefined : { opacity: 0.55 }}>
                <td><strong>{s.domain}</strong><div className="sub mono" style={{ color: 'var(--muted)' }}>{s.path}{s.expect ? ` · attendu ${s.expect}` : ''}</div></td>
                <td>{s.enabled ? badge(s.state) : <span className="badge">Non surveillé</span>}</td>
                <td>{s.enabled ? ago(s.since) : '—'}</td>
                <td className="mono">{s.latency !== null ? `${s.latency} ms` : s.status ? `HTTP ${s.status}` : '—'}</td>
                <td>{ago(s.last_check)}</td>
                <td><div className="actions" style={{ justifyContent: 'flex-end' }}>
                  <button className="btn sm" onClick={() => { const p = prompt('Chemin à tester', s.path); if (p !== null) void run(() => api(`/monitor/sites/${s.site_id}`, 'PUT', { enabled: !!s.enabled, path: p || '/', expect: s.expect })); }}>Chemin</button>
                  <button className="btn sm" onClick={() => run(() => api(`/monitor/sites/${s.site_id}`, 'PUT', { enabled: !s.enabled, path: s.path, expect: s.expect }))}>{s.enabled ? 'Ne plus surveiller' : 'Surveiller'}</button>
                </div></td>
              </tr>
            ))}</tbody>
          </table>
        )}
        <p className="sub" style={{ color: 'var(--muted)', marginTop: 8 }}>Le test interroge le serveur lui-même (nginx + application), pas le DNS. Alerte après 2 échecs consécutifs. Un site Node arrêté volontairement (sans démarrage automatique) n’est pas compté comme une panne.</p>
      </div>

      <MonitorDetail hours={hours} />

      <h2 style={{ margin: '24px 0 10px' }}>Alertes et événements</h2>
      <div className="grid cols-2" style={{ marginBottom: 16 }}>
        <div className="card">
          <h2 style={{ marginBottom: 8 }}>Alertes</h2>
          <label className="field"><span>Webhook (Discord, Slack ou JSON générique) — https://…</span>
            <input value={cfg.webhook} onChange={(e) => setCfg({ ...cfg, webhook: e.target.value })} placeholder="https://discord.com/api/webhooks/…" /></label>
          <label className="field"><span>E-mail (nécessite le serveur mail du panel)</span>
            <input value={cfg.email} onChange={(e) => setCfg({ ...cfg, email: e.target.value })} placeholder="vous@exemple.com" /></label>
          <div className="row">
            <label className="field"><span>Disque (%)</span><input type="number" min={50} max={99} value={cfg.disk} onChange={(e) => setCfg({ ...cfg, disk: Number(e.target.value) })} /></label>
            <label className="field"><span>Mémoire (%)</span><input type="number" min={50} max={99} value={cfg.mem} onChange={(e) => setCfg({ ...cfg, mem: Number(e.target.value) })} /></label>
            <label className="field"><span>Certificat (jours)</span><input type="number" min={1} max={60} value={cfg.certDays} onChange={(e) => setCfg({ ...cfg, certDays: Number(e.target.value) })} /></label>
          </div>
          {([['siteDown', 'Site hors ligne / rétabli'], ['resources', 'Disque et mémoire'], ['certs', 'Certificat proche de l’expiration'], ['backups', 'Sauvegarde échouée']] as const).map(([k, l]) => (
            <label key={k} className="check" style={{ marginBottom: 4 }}><input type="checkbox" checked={cfg.notify[k]} onChange={(e) => setCfg({ ...cfg, notify: { ...cfg.notify, [k]: e.target.checked } })} />{l}</label>
          ))}
          <div className="actions" style={{ marginTop: 10 }}>
            <button className="btn primary" onClick={() => run(() => api('/monitor/config', 'PUT', cfg), 'Réglages enregistrés.')}>Enregistrer</button>
            <button className="btn" onClick={() => run(() => api('/monitor/test', 'POST'), 'Alerte de test envoyée.')}>Envoyer un test</button>
          </div>
        </div>

        <div className="card">
          <h2 style={{ marginBottom: 8 }}>Événements</h2>
          {d.events.length === 0 ? <div className="empty">Rien à signaler.</div> : (
            <div style={{ maxHeight: 340, overflow: 'auto' }}><table><tbody>{d.events.map((e) => (
              <tr key={e.id}><td style={{ whiteSpace: 'nowrap' }}>{new Date(e.ts).toLocaleString()}</td><td>{e.kind === 'down' ? '🔴' : '🟢'} <strong>{e.domain}</strong> <span className="sub" style={{ color: 'var(--muted)' }}>{e.detail}</span></td></tr>
            ))}</tbody></table></div>
          )}
        </div>
      </div>
    </>
  );
}
