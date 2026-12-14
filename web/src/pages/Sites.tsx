import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, type SiteView } from '../api';
import { useMe } from '../App';
import { DefaultOfflinePage } from './OfflinePage';

export default function Sites() {
  const { me, refresh } = useMe();
  const navigate = useNavigate();
  const [sites, setSites] = useState<SiteView[]>([]);
  const [open, setOpen] = useState(false);
  const [offlineOpen, setOfflineOpen] = useState(false);

  const load = () => api<SiteView[]>('/sites').then(setSites).catch(() => {});
  useEffect(() => { void load(); const t = setInterval(load, 5000); return () => clearInterval(t); }, []);

  return (
    <>
      <div className="topbar">
        <div>
          <h1>Sites web</h1>
          <div className="sub">
            {me.role !== 'admin' && me.plan ? `${me.usage.sites} / ${me.plan.max_sites} sites utilisés` : 'Node.js, PHP et sites statiques'}
          </div>
        </div>
        <div className="actions">
          {me.role === 'admin' && <button className="btn" onClick={() => setOfflineOpen(true)}>Page hors ligne par défaut</button>}
          <button className="btn primary" onClick={() => setOpen(true)}>+ Nouveau site</button>
        </div>
      </div>
      <div className="card">
        {sites.length === 0 ? (
          <div className="empty">Aucun site pour le moment.</div>
        ) : (
          <table>
            <thead><tr><th>Domaine</th><th>Type</th><th>Port interne</th>{me.role === 'admin' && <th>Propriétaire</th>}<th>État</th></tr></thead>
            <tbody>
              {sites.map((s) => (
                <tr key={s.id} className="click" onClick={() => navigate(`/sites/${s.id}`)}>
                  <td><strong>{s.domain}</strong><div className="sub" style={{ color: 'var(--muted)' }}>{s.name}</div></td>
                  <td>{s.type === 'node' ? `Node.js${s.node_version ? ` ${s.node_version}` : ''}` : s.type === 'php' ? `PHP ${s.php_version}` : 'Statique'}</td>
                  <td className="mono">{s.port ?? '—'}</td>
                  {me.role === 'admin' && <td>{s.owner}</td>}
                  <td>{s.type === 'node'
                    ? <span className={`badge ${s.status === 'running' ? 'ok' : ''}`}><span className="dot" />{s.status === 'running' ? 'En ligne' : 'Arrêté'}</span>
                    : <span className="badge ok"><span className="dot" />nginx</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {offlineOpen && <DefaultOfflinePage onClose={() => setOfflineOpen(false)} />}
      {open && <CreateSite onClose={() => setOpen(false)} onCreated={(s) => { void refresh(); navigate(`/sites/${s.id}`); }} />}
    </>
  );
}

function CreateSite({ onClose, onCreated }: { onClose: () => void; onCreated: (s: SiteView) => void }) {
  const { me } = useMe();
  const allowed = me.role === 'admin' ? ['node', 'php', 'static'] : (me.plan?.allowed_types.split(',') ?? []);
  const [type, setType] = useState(allowed[0] ?? 'static');
  const [name, setName] = useState('');
  const [domain, setDomain] = useState('');
  const [port, setPort] = useState('');
  const [command, setCommand] = useState('npm start');
  const [installed, setInstalled] = useState<{ node: string[]; php: string[] }>({ node: [], php: [] });
  const [nodeVersion, setNodeVersion] = useState('');
  const [phpVersion, setPhpVersion] = useState('');
  const [www, setWww] = useState(true);
  useEffect(() => {
    api<{ node: string[]; php: string[] }>('/runtimes/installed').then((r) => { setInstalled(r); setPhpVersion(r.php[0] ?? ''); }).catch(() => {});
  }, []);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const site = await api<SiteView>('/sites', 'POST', {
        name: name || domain, domain, type,
        port: type === 'node' && port ? Number(port) : null,
        start_command: type === 'node' ? command : null,
        node_version: type === 'node' && nodeVersion ? nodeVersion : null,
        php_version: type === 'php' && phpVersion ? phpVersion : null,
        www,
      });
      onCreated(site);
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <div className="modal-bg" onMouseDown={onClose}>
      <form className="card modal" onMouseDown={(e) => e.stopPropagation()} onSubmit={submit}>
        <h2>Nouveau site</h2>
        <label className="field"><span>Type</span>
          <select value={type} onChange={(e) => setType(e.target.value)}>
            {allowed.map((t) => <option key={t} value={t}>{t === 'node' ? 'Node.js (reverse proxy)' : t === 'php' ? 'PHP (php-fpm)' : 'Statique'}</option>)}
          </select>
        </label>
        <label className="field"><span>Nom de domaine</span>
          <input value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="monsite.com" required autoFocus />
        </label>
        {/^[a-z0-9-]+\.[a-z]{2,}$/i.test(domain.trim()) && (
          <label className="field" style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <input type="checkbox" checked={www} onChange={(e) => setWww(e.target.checked)} style={{ width: 'auto' }} />
            <span>Rediriger <span className="mono">www.{domain.trim().toLowerCase()}</span> vers <span className="mono">{domain.trim().toLowerCase()}</span></span>
          </label>
        )}
        <label className="field"><span>Nom du projet (optionnel)</span>
          <input value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        {type === 'node' && (
          <>
            <div className="row">
              <label className="field"><span>Port interne (auto si vide)</span>
                <input type="number" value={port} onChange={(e) => setPort(e.target.value)} placeholder="3100–3999" />
              </label>
              <label className="field"><span>Commande de démarrage</span>
                <input value={command} onChange={(e) => setCommand(e.target.value)} required />
              </label>
            </div>
            <label className="field"><span>Version de Node.js</span>
              <select value={nodeVersion} onChange={(e) => setNodeVersion(e.target.value)}>
                <option value="">Node.js par défaut du serveur</option>
                {installed.node.map((v) => <option key={v} value={v}>v{v}</option>)}
              </select></label>
            <p className="sub" style={{ color: 'var(--muted)', marginTop: 0 }}>
              Votre application doit écouter sur <code>process.env.PORT</code>. nginx la publie sur le domaine, sans <code>:port</code>.
            </p>
          </>
        )}
        {type === 'php' && (
          <label className="field"><span>Version de PHP</span>
            <select value={phpVersion} onChange={(e) => setPhpVersion(e.target.value)}>
              {installed.php.length === 0 && <option value="">Aucune version installée</option>}
              {installed.php.map((v) => <option key={v} value={v}>PHP {v}</option>)}
            </select></label>
        )}
        {error && <div className="error">{error}</div>}
        <div className="actions" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={onClose}>Annuler</button>
          <button className="btn primary" disabled={busy}>{busy ? 'Création…' : 'Créer'}</button>
        </div>
      </form>
    </div>
  );
}
