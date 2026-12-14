import { useEdition } from '../brand';
import { useEffect, useState } from 'react';
import { api } from '../api';

interface About {
  version: string; builtAt: number | null; node: string; platform: string; hostname: string;
  panelUptime: number; serverUptime: number; memory: { rss: number; heapLimit: number };
  dataDir: string; dbSize: number;
  counts: { sites: number; accounts: number; databases: number; mailDomains: number; ftp: number; admins2fa: number; admins: number };
  components: Record<string, boolean>; php: { version: string; flavor: string }[]; node_versions: string[];
  certs: { panelExpires: number | null; panelSelfSigned: boolean | null; certbotTimer: boolean } | null;
  siteCerts: { domain: string; expires: number | null }[];
}
const daysLeft = (t: number | null) => (t ? Math.floor((t - Date.now()) / 86400_000) : null);
const certCell = (t: number | null) => {
  const d = daysLeft(t);
  if (d === null) return <span style={{ color: 'var(--muted)' }}>en attente d’émission</span>;
  return <span style={{ color: d < 0 ? 'var(--err)' : d < 15 ? 'var(--warn)' : 'var(--ok)' }}>{d < 0 ? 'expiré' : `${d} j restants`} <span style={{ color: 'var(--muted)' }}>({new Date(t!).toLocaleDateString('fr-FR')})</span></span>;
};

const NAMES: Record<string, string> = {
  nginx: 'Nginx', mariadb: 'MariaDB', postgresql: 'PostgreSQL', mail: 'Serveur mail', ufw: 'Pare-feu (ufw)',
  certbot: 'Certbot (HTTPS)', git: 'Git', java: 'Java (modules)', buildtools: 'Outils de compilation PHP',
};
const dur = (s: number) => { const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60); return d ? `${d} j ${h} h` : h ? `${h} h ${m} min` : `${m} min`; };
const size = (b: number) => (b > 1048576 ? `${(b / 1048576).toFixed(1)} Mo` : `${Math.max(1, Math.round(b / 1024))} Ko`);

/** Fiche d'identité du panel : version et éléments importants de l'installation. */
export default function AboutPage() {
  const edition = useEdition();
  const [a, setA] = useState<About | null>(null);
  const [error, setError] = useState('');
  const [certMsg, setCertMsg] = useState('');   // les hooks restent AVANT tout « return » anticipé
  useEffect(() => { api<About>('/about').then(setA).catch((e) => setError(e.message)); }, []);
  if (error) return <div className="error">{error}</div>;
  if (!a) return null;
  const maintain = async () => {
    setCertMsg('');
    try { await api('/certs/maintain', 'POST'); setCertMsg('Vérification lancée : les certificats à renouveler le seront dans quelques minutes.'); }
    catch (e) { setCertMsg((e as Error).message); }
  };
  const row = (k: string, v: React.ReactNode) => <tr key={k}><td style={{ color: 'var(--muted)', width: 220 }}>{k}</td><td>{v}</td></tr>;
  return (
    <>
      <div className="topbar"><div><h1>À propos</h1><div className="sub">Version et éléments importants de ce panel</div></div></div>
      <div className="grid cols-2" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))' }}>
        <div className="card">
          <h2 style={{ marginBottom: 8 }}>{edition?.brand?.name ?? 'Farbound Panel'} <span className="badge">v{a.version}</span></h2>
          <table><tbody>
            {row('Version du panel', <span className="mono">{a.version}</span>)}
            {row('Compilé le', a.builtAt ? new Date(a.builtAt).toLocaleString('fr-FR') : '—')}
            {row('Node.js (panel)', <span className="mono">{a.node}</span>)}
            {row('Système', a.platform)}
            {row('Serveur', <span className="mono">{a.hostname}</span>)}
            {row('Panel actif depuis', dur(a.panelUptime))}
            {row('Serveur allumé depuis', dur(a.serverUptime))}
            {row('Mémoire du panel', `${Math.round(a.memory.rss / 1048576)} Mo${a.memory.heapLimit ? ` (tas limité à ${a.memory.heapLimit} Mo)` : ''}`)}
            {row('Données', <span className="mono">{a.dataDir}</span>)}
            {row('Base du panel', size(a.dbSize))}
          </tbody></table>
        </div>
        <div className="card">
          <h2 style={{ marginBottom: 8 }}>En chiffres</h2>
          <table><tbody>
            {row('Sites web', a.counts.sites)}
            {row('Comptes', `${a.counts.accounts} (dont ${a.counts.admins} administrateur${a.counts.admins > 1 ? 's' : ''})`)}
            {row('Bases de données', a.counts.databases)}
            {row('Domaines mail', a.counts.mailDomains)}
            {row('Comptes FTP', a.counts.ftp)}
            {row('Double authentification', a.counts.admins2fa >= a.counts.admins && a.counts.admins > 0
              ? <span style={{ color: 'var(--ok)' }}>✔ activée pour tous les administrateurs</span>
              : <span style={{ color: 'var(--warn)' }}>⚠ {a.counts.admins2fa}/{a.counts.admins} administrateur(s) — à activer dans « Mon compte »</span>)}
          </tbody></table>
        </div>
        <div className="card">
          <h2 style={{ marginBottom: 8 }}>Composants du serveur</h2>
          <table><tbody>
            {Object.entries(a.components).map(([k, ok]) => row(NAMES[k] ?? k, ok ? <span style={{ color: 'var(--ok)' }}>✔ installé</span> : <span style={{ color: 'var(--muted)' }}>— non installé</span>))}
          </tbody></table>
        </div>
        {a.certs && (
          <div className="card">
            <h2 style={{ marginBottom: 8 }}>Certificats SSL</h2>
            <table><tbody>
              {row('Renouvellement automatique', <span style={{ color: 'var(--ok)' }}>✔ vérifié chaque jour par le panel{a.certs.certbotTimer ? ' + minuterie certbot' : ''}</span>)}
              {a.certs.panelExpires !== null && row(a.certs.panelSelfSigned ? 'Panel (auto-signé)' : 'Panel', certCell(a.certs.panelExpires))}
              {a.siteCerts.map((s) => row(s.domain, certCell(s.expires)))}
            </tbody></table>
            <div className="actions" style={{ marginTop: 10 }}><button className="btn" onClick={() => void maintain()}>Vérifier / renouveler maintenant</button></div>
            {certMsg && <p className="sub">{certMsg}</p>}
          </div>
        )}
        <div className="card">
          <h2 style={{ marginBottom: 8 }}>Environnements installés</h2>
          <table><tbody>
            {row('PHP', a.php.length ? a.php.map((p) => <div key={p.version}><span className="mono">{p.version}</span> <span className="badge">{p.flavor === 'compiled' ? 'Compilé' : p.flavor}</span></div>) : '—')}
            {row('Node.js', a.node_versions.length ? <span className="mono">{a.node_versions.join(', ')}</span> : '—')}
          </tbody></table>
        </div>
      </div>
    </>
  );
}
