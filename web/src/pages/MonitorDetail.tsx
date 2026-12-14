import { useEffect, useState } from 'react';
import { api, fmtBytes } from '../api';

interface Host { ts: number; swap: number; net_rx: number; net_tx: number; procs: number; load5: number; load15: number }
interface PanelPt { ts: number; rss: number; heap: number; lag: number; cpu: number }
interface SiteAgg { site_id: number; domain: string; type: string; cpu_avg: number | null; cpu_max: number | null; mem_avg: number | null; mem_max: number | null; req: number | null; e4: number | null; e5: number | null; bytes: number | null }
interface Detail {
  host: Host[]; panel: PanelPt[]; sites: SiteAgg[];
  services: { unit: string; state: string; sub: string }[];
  top: { pid: number; user: string; cpu: number; mem: number; rss: number; name: string }[];
  panelNow: { rss: number; heap: number; heapTotal: number; uptime: number; node: string; lag: number; lagMax: number };
}
interface SitePt { ts: number; cpu: number | null; mem: number | null; req: number | null; e4: number | null; e5: number | null; bytes: number | null }

/** Courbe SVG à une ou deux séries (échelle automatique). */
function Lines({ title, series, fmt }: { title: string; series: { name: string; color: string; pts: { ts: number; v: number }[] }[]; fmt: (n: number) => string }) {
  const W = 520, H = 110;
  const all = series.flatMap((s) => s.pts);
  const max = Math.max(1e-9, ...all.map((p) => p.v));
  const t0 = Math.min(...all.map((p) => p.ts)), t1 = Math.max(...all.map((p) => p.ts));
  const x = (t: number) => 1 + ((t - t0) / (t1 - t0 || 1)) * (W - 2);
  const y = (v: number) => H - 4 - (v / max) * (H - 8);
  return (
    <div className="card" style={{ padding: 12 }}>
      <div className="actions" style={{ justifyContent: 'space-between' }}>
        <strong>{title}</strong>
        <span className="mono" style={{ fontSize: 12 }}>
          {series.map((s) => <span key={s.name} style={{ color: s.color, marginLeft: 8 }}>{s.name} {s.pts.length ? fmt(s.pts[s.pts.length - 1]!.v) : '—'}</span>)}
        </span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', height: 110, display: 'block' }} role="img" aria-label={title}>
        {[0, 0.5, 1].map((f) => <line key={f} x1="0" x2={W} y1={H - 4 - f * (H - 8)} y2={H - 4 - f * (H - 8)} stroke="var(--border)" />)}
        {series.map((s) => s.pts.length > 1 && <path key={s.name} d={s.pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.ts).toFixed(1)},${y(p.v).toFixed(1)}`).join(' ')} fill="none" stroke={s.color} strokeWidth="2" strokeLinejoin="round" />)}
      </svg>
      <div className="sub" style={{ color: 'var(--muted)' }}>max de l’échelle : {fmt(max)}</div>
    </div>
  );
}

const rate = (n: number) => `${fmtBytes(n)}/s`;
const pct = (n: number) => `${Math.round(n * 10) / 10} %`;
const dur = (s: number) => { const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60); return d ? `${d} j ${h} h` : h ? `${h} h ${m} min` : `${m} min`; };

/** Surveillance détaillée : serveur, panel, et chaque projet (processeur, mémoire, trafic, erreurs). */
export function MonitorDetail({ hours }: { hours: number }) {
  const [d, setD] = useState<Detail | null>(null);
  const [error, setError] = useState('');
  const [pick, setPick] = useState<number | null>(null);
  const [sp, setSp] = useState<SitePt[]>([]);

  useEffect(() => {
    const load = () => api<Detail>(`/monitor/detail?hours=${hours}`).then((r) => { setD(r); setError(''); }).catch((e) => setError(e.message));
    void load(); const t = setInterval(load, 30_000); return () => clearInterval(t);
  }, [hours]);
  useEffect(() => {
    if (pick === null) { setSp([]); return; }
    api<{ series: SitePt[] }>(`/monitor/sites/${pick}/series?hours=${hours}`).then((r) => setSp(r.series)).catch(() => setSp([]));
  }, [pick, hours]);

  if (error) return <div className="error">{error}</div>;
  if (!d) return null;
  const pts = <K extends keyof Host>(k: K) => d.host.map((h) => ({ ts: h.ts, v: h[k] as number }));
  const bad = d.services.filter((s) => s.state !== 'active' && !s.unit.endsWith('.timer'));
  const sel = d.sites.find((s) => s.site_id === pick);
  const sPts = (k: 'cpu' | 'mem' | 'req' | 'e4' | 'e5') => sp.filter((p) => p[k] !== null).map((p) => ({ ts: p.ts, v: p[k] as number }));

  return (
    <>
      <h2 style={{ margin: '24px 0 10px' }}>Serveur</h2>
      <div className="grid cols-3" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', marginBottom: 16 }}>
        <Lines title="Réseau" series={[{ name: '↓', color: '#3ddc97', pts: pts('net_rx') }, { name: '↑', color: '#6c7bff', pts: pts('net_tx') }]} fmt={rate} />
        <Lines title="Charge (5 / 15 min)" series={[{ name: '5 min', color: '#ffb454', pts: pts('load5') }, { name: '15 min', color: '#c58bff', pts: pts('load15') }]} fmt={(n) => n.toFixed(2)} />
        <Lines title="Mémoire d’échange (swap)" series={[{ name: 'swap', color: '#ff6b81', pts: pts('swap') }]} fmt={pct} />
      </div>

      <div className="grid cols-2" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))', marginBottom: 16 }}>
        <div className="card">
          <h3 style={{ marginTop: 0 }}>Services {bad.length > 0 && <span className="badge danger">{bad.length} arrêté{bad.length > 1 ? 's' : ''}</span>}</h3>
          <table><tbody>
            {d.services.map((s) => (
              <tr key={s.unit}>
                <td className="mono">{s.unit}</td>
                <td>{s.state === 'active' ? <span className="badge ok"><span className="dot" />actif</span> : <span className={`badge ${s.unit.endsWith('.timer') ? '' : 'danger'}`}>{s.state}{s.sub ? ` / ${s.sub}` : ''}</span>}</td>
              </tr>
            ))}
          </tbody></table>
        </div>
        <div className="card">
          <h3 style={{ marginTop: 0 }}>Processus les plus gourmands</h3>
          <table>
            <thead><tr><th>Processus</th><th>Utilisateur</th><th>CPU</th><th>Mémoire</th></tr></thead>
            <tbody>{d.top.map((p) => <tr key={p.pid}><td className="mono">{p.name} <span style={{ color: 'var(--muted)' }}>#{p.pid}</span></td><td>{p.user}</td><td>{p.cpu} %</td><td>{fmtBytes(p.rss)}</td></tr>)}</tbody>
          </table>
        </div>
      </div>

      <h2 style={{ margin: '24px 0 10px' }}>Panel</h2>
      <div className="grid cols-3" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', marginBottom: 8 }}>
        <Lines title="Mémoire du panel" series={[{ name: 'RSS', color: '#3ddc97', pts: d.panel.map((p) => ({ ts: p.ts, v: p.rss })) }, { name: 'tas', color: '#6c7bff', pts: d.panel.map((p) => ({ ts: p.ts, v: p.heap })) }]} fmt={fmtBytes} />
        <Lines title="Processeur du panel (% d’un cœur)" series={[{ name: 'CPU', color: '#ffb454', pts: d.panel.map((p) => ({ ts: p.ts, v: p.cpu })) }]} fmt={pct} />
        <Lines title="Retard de la boucle d’événements" series={[{ name: 'moy.', color: '#ff6b81', pts: d.panel.map((p) => ({ ts: p.ts, v: p.lag })) }]} fmt={(n) => `${n.toFixed(1)} ms`} />
      </div>
      <p className="sub" style={{ color: 'var(--muted)' }}>
        Panel actif depuis {dur(d.panelNow.uptime)} · Node.js {d.panelNow.node} · mémoire {fmtBytes(d.panelNow.rss)} · retard actuel {d.panelNow.lag} ms (pic {d.panelNow.lagMax} ms).
        Un retard qui dépasse régulièrement 100 ms indique un panel surchargé.
      </p>

      <h2 style={{ margin: '24px 0 10px' }}>Projets</h2>
      <div className="card">
        <table>
          <thead><tr><th>Site</th><th>CPU moy. / pic</th><th>Mémoire moy. / pic</th><th>Requêtes</th><th>4xx</th><th>5xx</th><th>Trafic sortant</th></tr></thead>
          <tbody>
            {d.sites.map((s) => (
              <tr key={s.site_id} onClick={() => setPick(pick === s.site_id ? null : s.site_id)} style={{ cursor: 'pointer', background: pick === s.site_id ? 'var(--hover, rgba(127,127,127,.12))' : undefined }}>
                <td><strong>{s.domain}</strong> <span className="badge">{s.type}</span></td>
                <td>{s.cpu_avg === null ? <span style={{ color: 'var(--muted)' }}>—</span> : `${s.cpu_avg.toFixed(1)} % / ${s.cpu_max!.toFixed(0)} %`}</td>
                <td>{s.mem_avg === null ? <span style={{ color: 'var(--muted)' }}>—</span> : `${fmtBytes(s.mem_avg)} / ${fmtBytes(s.mem_max!)}`}</td>
                <td>{s.req === null ? '—' : s.req.toLocaleString('fr-FR')}</td>
                <td>{s.e4 === null ? '—' : s.e4.toLocaleString('fr-FR')}</td>
                <td style={s.e5 ? { color: 'var(--err)', fontWeight: 600 } : undefined}>{s.e5 === null ? '—' : s.e5.toLocaleString('fr-FR')}</td>
                <td>{s.bytes === null ? '—' : fmtBytes(s.bytes)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="sub" style={{ color: 'var(--muted)', marginTop: 8 }}>
          CPU et mémoire : sites Node.js (le processus et ses enfants). PHP et sites statiques n’ont pas de processus dédié : leur activité se lit dans les requêtes.
          Trafic issu des journaux nginx, relevé toutes les 5 minutes. Cliquez sur un site pour ses courbes.
        </p>
      </div>
      {sel && (
        <div className="grid cols-3" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', marginTop: 12 }}>
          <Lines title={`${sel.domain} — processeur`} series={[{ name: 'CPU', color: '#ffb454', pts: sPts('cpu') }]} fmt={pct} />
          <Lines title={`${sel.domain} — mémoire`} series={[{ name: 'RAM', color: '#3ddc97', pts: sPts('mem') }]} fmt={fmtBytes} />
          <Lines title={`${sel.domain} — requêtes / 5 min`} series={[{ name: 'req.', color: '#6c7bff', pts: sPts('req') }, { name: '5xx', color: '#ff6b81', pts: sPts('e5') }]} fmt={(n) => String(Math.round(n))} />
        </div>
      )}
    </>
  );
}
