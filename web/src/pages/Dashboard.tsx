import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, fmtBytes, fmtDuration, type SiteView, type SystemInfo } from '../api';
import { useMe } from '../App';

interface Usage { id: number; ramBytes: number | null; cpuPercent: number | null; diskBytes: number | null }

function Stat({ label, value, pct, sub }: { label: string; value: string; pct?: number; sub?: string }) {
  return (
    <div className="card stat">
      <div className="label">{label}</div>
      <div className="value">{value}</div>
      {pct !== undefined && <div className="bar"><i style={{ width: `${Math.min(100, pct)}%` }} /></div>}
      {sub && <div className="label" style={{ marginTop: 6 }}>{sub}</div>}
    </div>
  );
}

export default function Dashboard() {
  const { me } = useMe();
  const [sys, setSys] = useState<SystemInfo | null>(null);
  const [sites, setSites] = useState<SiteView[]>([]);
  const [usage, setUsage] = useState<Record<number, Usage>>({});

  useEffect(() => {
    const load = () => {
      api<SystemInfo>('/system').then(setSys).catch(() => {});
      api<SiteView[]>('/sites').then(setSites).catch(() => {});
      api<Usage[]>('/sites/usage').then((u) => setUsage(Object.fromEntries(u.map((x) => [x.id, x])))).catch(() => {});
    };
    load();
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
  }, []);

  const ramUsed = sys ? sys.ram.total - sys.ram.free : 0;
  const diskUsed = sys ? sys.disk.total - sys.disk.free : 0;
  const running = sites.filter((s) => s.status === 'running').length;

  return (
    <>
      <div className="topbar">
        <div>
          <h1>Tableau de bord</h1>
          <div className="sub">{sys ? `${sys.hostname} · ${sys.platform} · en ligne depuis ${fmtDuration(sys.uptime)}` : '…'}</div>
        </div>
      </div>
      {sys?.mock && (
        <div className="notice">Mode développement : la configuration nginx est écrite dans <code>{sys.nginxDir}</code> sans rechargement.</div>
      )}
      {sys && (
        <div className="grid cols-4">
          <Stat label="CPU" value={`${sys.cpuPercent}%`} pct={sys.cpuPercent} sub={`${sys.cpuCount} cœurs`} />
          <Stat label="Mémoire" value={fmtBytes(ramUsed)} pct={(ramUsed / sys.ram.total) * 100} sub={`sur ${fmtBytes(sys.ram.total)}`} />
          <Stat label="Disque" value={fmtBytes(diskUsed)} pct={(diskUsed / sys.disk.total) * 100} sub={`sur ${fmtBytes(sys.disk.total)}`} />
          <Stat label="Sites en ligne" value={`${running} / ${sites.length}`} sub={me.plan && me.role !== 'admin' ? `Plan ${me.plan.name} : ${me.usage.sites}/${me.plan.max_sites} sites` : undefined} />
        </div>
      )}
      <div className="card" style={{ marginTop: 16 }}>
        <h2 style={{ marginBottom: 8 }}>Sites</h2>
        {sites.length === 0 ? (
          <div className="empty">Aucun site. <Link to="/sites">Créer le premier</Link></div>
        ) : (
          <table>
            <thead><tr><th>Site</th><th>Type</th><th>État</th><th>Mémoire (RAM)</th><th>CPU</th><th>Espace disque</th></tr></thead>
            <tbody>
              {sites.map((s) => (
                <tr key={s.id}>
                  <td><Link to={`/sites/${s.id}`}>{s.domain}</Link></td>
                  <td>{s.type}</td>
                  <td>{s.type === 'node'
                    ? <span className={`badge ${s.status === 'running' ? 'ok' : ''}`}><span className="dot" />{s.status === 'running' ? 'En ligne' : 'Arrêté'}</span>
                    : <span className="badge ok"><span className="dot" />Servi par nginx</span>}</td>
                  <td>{usage[s.id]?.ramBytes != null ? fmtBytes(usage[s.id]!.ramBytes!) : <span style={{ color: 'var(--muted)' }} title={s.type === 'node' ? 'Site arrêté' : 'Mémoire partagée par php-fpm / nginx'}>—</span>}</td>
                  <td>{usage[s.id]?.cpuPercent != null ? `${usage[s.id]!.cpuPercent} %` : <span style={{ color: 'var(--muted)' }}>—</span>}</td>
                  <td>{usage[s.id]?.diskBytes != null ? fmtBytes(usage[s.id]!.diskBytes!) : <span style={{ color: 'var(--muted)' }}>calcul…</span>}</td>
                </tr>
              ))}
            </tbody>
            <tfoot><tr>
              <td colSpan={3} style={{ color: 'var(--muted)' }}>Total des sites</td>
              <td>{fmtBytes(Object.values(usage).reduce((a, u) => a + (u.ramBytes ?? 0), 0))}</td>
              <td>{Math.round(Object.values(usage).reduce((a, u) => a + (u.cpuPercent ?? 0), 0) * 10) / 10} %</td>
              <td>{fmtBytes(Object.values(usage).reduce((a, u) => a + (u.diskBytes ?? 0), 0))}</td>
            </tr></tfoot>
          </table>
        )}
        <p className="sub" style={{ color: 'var(--muted)', marginBottom: 0 }}>La mémoire et le CPU sont ceux des sites Node.js en cours d’exécution ; les sites PHP et statiques partagent php-fpm et nginx. L’espace disque est recalculé toutes les 5 minutes.</p>
      </div>
    </>
  );
}
