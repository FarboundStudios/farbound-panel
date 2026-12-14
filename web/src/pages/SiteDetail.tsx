import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { api, fmtBytes, fmtDuration, type SiteView } from '../api';
import { FtpAccounts } from './Ftp';
import { SiteSecurity } from './Security';
import { SiteOfflinePage } from './OfflinePage';
import { SiteHttps } from './SiteHttps';
import { SiteDeps } from './SiteDeps';
import { SiteFiles } from './SiteFiles';
import { SiteDisk } from './SiteDisk';
import { SiteGit } from './SiteGit';
import { SiteRedirects } from './SiteRedirects';
import { SitePaths } from './SitePaths';

interface LogLine { t: number; s: 'out' | 'err' | 'sys'; m: string }
interface Stats { ramBytes: number; cpuPercent: number; diskBytes: number }

export default function SiteDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [site, setSite] = useState<SiteView | null>(null);
  const [stats, setStats] = useState<Stats | null>(null);
  const [tab, setTab] = useState<'overview' | 'files' | 'git' | 'console' | 'ftp' | 'redirects' | 'paths' | 'disk' | 'security' | 'settings'>('overview');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = () => api<SiteView>(`/sites/${id}`).then(setSite).catch((e) => setError(e.message));
  useEffect(() => {
    void load();
    const poll = () => {
      api<SiteView>(`/sites/${id}`).then(setSite).catch(() => {});
      api<Stats>(`/sites/${id}/stats`).then(setStats).catch(() => {});
    };
    poll();
    const t = setInterval(poll, 3000);
    return () => clearInterval(t);
  }, [id]);

  if (error && !site) return <div className="card empty">{error}</div>;
  if (!site) return null;

  const act = async (action: 'start' | 'stop' | 'restart') => {
    setBusy(true);
    setError('');
    try { setSite(await api<SiteView>(`/sites/${id}/${action}`, 'POST')); } catch (e) { setError((e as Error).message); }
    setBusy(false);
  };

  const remove = async () => {
    if (!confirm(`Supprimer ${site.domain} ?`)) return;
    const files = confirm('Supprimer aussi les fichiers du site ? (OK = oui, Annuler = les conserver)');
    await api(`/sites/${id}?deleteFiles=${files ? 1 : 0}`, 'DELETE');
    navigate('/sites');
  };

  const isNode = site.type === 'node';
  const running = site.status === 'running';

  return (
    <>
      <div className="topbar">
        <div>
          <h1>{site.domain}</h1>
          <div className="sub">{site.name} · {site.type === 'node' ? `Node.js${site.node_version ? ` v${site.node_version}` : ' (défaut du serveur)'}` : site.type === 'php' ? `PHP ${site.php_version}` : 'Statique'}</div>
        </div>
        {isNode && (
          <div className="actions">
            <button className="btn primary" disabled={busy || running} onClick={() => act('start')}>▶ Démarrer</button>
            <button className="btn" disabled={busy || !running} onClick={() => act('restart')}>↻ Redémarrer</button>
            <button className="btn danger" disabled={busy || !running} onClick={() => act('stop')}>■ Arrêter</button>
          </div>
        )}
      </div>
      {error && <div className="error">{error}</div>}
      <div className="tabs">
        {(['overview', 'files', 'git', 'console', 'ftp', 'redirects', 'paths', 'disk', 'security', 'settings'] as const)
          .filter((t) => isNode || t !== 'console')
          .map((t) => (
            <button key={t} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>
              {t === 'overview' ? 'Aperçu' : t === 'files' ? 'Fichiers' : t === 'git' ? 'Déploiement' : t === 'console' ? 'Console' : t === 'ftp' ? 'FTP' : t === 'redirects' ? 'Redirections' : t === 'paths' ? 'Chemins' : t === 'disk' ? 'Espace disque' : t === 'security' ? 'Sécurité' : 'Paramètres'}
            </button>
          ))}
      </div>

      {tab === 'overview' && (
        <>
        <div className="grid cols-4">
          <div className="card stat"><div className="label">État</div>
            <div className="value">{isNode ? (running ? 'En ligne' : 'Arrêté') : 'nginx'}</div>
            <div className="label">{running && site.startedAt ? `depuis ${fmtDuration((Date.now() - site.startedAt) / 1000)} · PID ${site.pid}` : '—'}</div></div>
          <div className="card stat"><div className="label">Mémoire (RAM)</div><div className="value">{isNode ? fmtBytes(stats?.ramBytes ?? 0) : '—'}</div>
            <div className="label">CPU {isNode ? `${stats?.cpuPercent ?? 0}%` : '—'}</div></div>
          <div className="card stat"><div className="label">Stockage</div><div className="value">{fmtBytes(stats?.diskBytes ?? 0)}</div>
            <div className="label mono" style={{ wordBreak: 'break-all' }}>{site.root_dir}</div></div>
          <div className="card stat"><div className="label">Reverse proxy</div>
            <div className="value" style={{ fontSize: 17 }}>http://{site.domain}</div>
            <div className="label">{isNode ? `→ 127.0.0.1:${site.port}` : 'servi directement par nginx'}</div></div>
        </div>
        <SiteDeps siteId={site.id} />
        </>
      )}
      {tab === 'files' && <SiteFiles siteId={site.id} />}
      {tab === 'git' && <SiteGit siteId={site.id} isNode={isNode} />}
      {tab === 'console' && <Console id={site.id} />}
      {tab === 'ftp' && <FtpAccounts siteId={site.id} />}
      {tab === 'redirects' && <SiteRedirects siteId={site.id} />}
      {tab === 'paths' && <SitePaths siteId={site.id} domain={site.domain} type={site.type} />}
      {tab === 'disk' && <SiteDisk siteId={site.id} />}
      {tab === 'security' && <SiteSecurity site={site} onChanged={setSite} />}
      {tab === 'settings' && <Settings site={site} onSaved={setSite} onDelete={remove} />}
    </>
  );
}

function Console({ id }: { id: number }) {
  const [lines, setLines] = useState<LogLine[]>([]);
  const box = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  useEffect(() => {
    const es = new EventSource(`/api/sites/${id}/logs`);
    es.addEventListener('backlog', (e) => setLines(JSON.parse((e as MessageEvent).data)));
    es.addEventListener('log', (e) => setLines((prev) => [...prev, JSON.parse((e as MessageEvent).data)].slice(-2000)));
    return () => es.close();
  }, [id]);

  useEffect(() => {
    if (stick.current && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [lines]);

  return (
    <div
      ref={box}
      className="console mono"
      onScroll={(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      }}
    >
      {lines.length === 0 && <span className="ts">Aucune sortie pour le moment.</span>}
      {lines.map((l, i) => (
        <div key={i} className={l.s}>
          <span className="ts">{new Date(l.t).toLocaleTimeString()}</span>{l.m}
        </div>
      ))}
    </div>
  );
}

function Settings({ site, onSaved, onDelete }: { site: SiteView; onSaved: (s: SiteView) => void; onDelete: () => void }) {
  const [name, setName] = useState(site.name);
  const [command, setCommand] = useState(site.start_command ?? '');
  const [port, setPort] = useState(String(site.port ?? ''));
  const [env, setEnv] = useState(site.env);
  const [autostart, setAutostart] = useState(site.autostart);
  const [phpVersion, setPhpVersion] = useState(site.php_version ?? '8.3');
  const [nodeVersion, setNodeVersion] = useState(site.node_version ?? '');
  const [installed, setInstalled] = useState<{ node: string[]; php: string[] }>({ node: [], php: [] });
  useEffect(() => { api<{ node: string[]; php: string[] }>('/runtimes/installed').then(setInstalled).catch(() => {}); }, []);
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    setMsg('');
    try {
      const body: Record<string, unknown> = { name };
      if (site.type === 'node') Object.assign(body, { start_command: command, port: Number(port), env, autostart, node_version: nodeVersion || null });
      if (site.type === 'php') body.php_version = phpVersion;
      onSaved(await api<SiteView>(`/sites/${site.id}`, 'PATCH', body));
      setMsg(site.type === 'node' && site.status === 'running' ? 'Enregistré — redémarrez le site pour appliquer.' : 'Enregistré.');
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <>
    <div className="grid cols-2">
      <form className="card" onSubmit={save}>
        <h2 style={{ marginBottom: 14 }}>Configuration</h2>
        <label className="field"><span>Nom</span><input value={name} onChange={(e) => setName(e.target.value)} /></label>
        {site.type === 'node' && (
          <>
            <label className="field"><span>Version de Node.js</span>
              <select value={nodeVersion} onChange={(e) => setNodeVersion(e.target.value)}>
                <option value="">Node.js par défaut du serveur</option>
                {installed.node.map((v) => <option key={v} value={v}>v{v}</option>)}
                {nodeVersion && !installed.node.includes(nodeVersion) && <option value={nodeVersion}>v{nodeVersion} (non installée)</option>}
              </select></label>
            <label className="field"><span>Commande de démarrage</span><input value={command} onChange={(e) => setCommand(e.target.value)} /></label>
            <label className="field"><span>Port interne (proxifié par nginx)</span><input type="number" value={port} onChange={(e) => setPort(e.target.value)} /></label>
            <label className="field"><span>Variables d’environnement (CLE=valeur, une par ligne)</span>
              <textarea value={env} onChange={(e) => setEnv(e.target.value)} spellCheck={false} /></label>
            <label className="check"><input type="checkbox" checked={autostart} onChange={(e) => setAutostart(e.target.checked)} /> Démarrer automatiquement avec le panel</label>
          </>
        )}
        {site.type === 'php' && (
          <label className="field"><span>Version PHP</span>
            <select value={phpVersion} onChange={(e) => setPhpVersion(e.target.value)}>
              {[...new Set([...installed.php, phpVersion])].map((v) => <option key={v} value={v}>PHP {v}{installed.php.includes(v) ? '' : ' (non installée)'}</option>)}
            </select></label>
        )}
        {error && <div className="error">{error}</div>}
        {msg && <div style={{ color: 'var(--ok)', marginBottom: 8 }}>{msg}</div>}
        <button className="btn primary">Enregistrer</button>
      </form>
      <div className="card">
        <h2 style={{ marginBottom: 8 }}>Zone dangereuse</h2>
        <p style={{ color: 'var(--muted)' }}>Supprime le site, sa configuration nginx et arrête son processus.</p>
        <button className="btn danger" onClick={onDelete}>Supprimer ce site</button>
      </div>
    </div>
    <SiteHttps site={site} onChange={onSaved} />
    {site.type !== 'static' && <SiteOfflinePage siteId={site.id} />}
    </>
  );
}
