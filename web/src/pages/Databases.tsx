import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api';
import { useMe } from '../App';

interface DbRow { id: number; name: string; server: string; engine: string; host: string; port: number; owner: string }
interface ServerRow { id: number; name: string; engine: string; host?: string; port?: number; admin_user?: string; client_host?: string }
export interface Credentials { host: string; port: number; database: string; user: string; password: string }

const ENGINE_LABEL: Record<string, string> = { mariadb: 'MariaDB', mysql: 'MySQL', postgres: 'PostgreSQL' };

export default function Databases() {
  const { me, refresh } = useMe();
  const navigate = useNavigate();
  const [tab, setTab] = useState<'dbs' | 'servers'>('dbs');
  const [dbs, setDbs] = useState<DbRow[]>([]);
  const [servers, setServers] = useState<ServerRow[]>([]);
  const [modal, setModal] = useState<'db' | 'server' | null>(null);
  const [creds, setCreds] = useState<Credentials | null>(null);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');
  const [renaming, setRenaming] = useState<DbRow | null>(null);

  const load = () => {
    api<DbRow[]>('/databases').then(setDbs).catch(() => {});
    api<ServerRow[]>('/db-servers').then(setServers).catch(() => {});
  };
  useEffect(load, []);
  const isAdmin = me.role === 'admin';

  const testServer = async (s: ServerRow) => {
    setError(''); setInfo('');
    try { setInfo(`${s.name} : ${(await api<{ version: string }>(`/db-servers/${s.id}/test`, 'POST')).version}`); }
    catch (e) { setError((e as Error).message); }
  };
  const removeServer = async (s: ServerRow) => {
    if (!confirm(`Retirer le serveur ${s.name} du panel ?`)) return;
    try { await api(`/db-servers/${s.id}`, 'DELETE'); load(); } catch (e) { setError((e as Error).message); }
  };

  return (
    <>
      <div className="topbar">
        <div>
          <h1>Bases de données</h1>
          <div className="sub">{!isAdmin && me.plan ? `${dbs.length} / ${me.plan.max_databases} bases utilisées` : 'MariaDB, MySQL et PostgreSQL — explorateur en lecture seule'}</div>
        </div>
        {tab === 'dbs'
          ? <button className="btn primary" disabled={servers.length === 0} onClick={() => setModal('db')}>+ Nouvelle base</button>
          : <button className="btn primary" onClick={() => setModal('server')}>+ Ajouter un serveur</button>}
      </div>
      {isAdmin && (
        <div className="tabs">
          <button className={tab === 'dbs' ? 'active' : ''} onClick={() => setTab('dbs')}>Bases</button>
          <button className={tab === 'servers' ? 'active' : ''} onClick={() => setTab('servers')}>Serveurs</button>
        </div>
      )}
      {error && <div className="error">{error}</div>}
      {info && <div style={{ color: 'var(--ok)', marginBottom: 10 }}>{info}</div>}

      {tab === 'dbs' && (
        <div className="card">
          {dbs.length === 0 ? (
            <div className="empty">{servers.length === 0 ? 'Aucun serveur de bases configuré' + (isAdmin ? ' — ajoutez-en un dans l’onglet Serveurs.' : '.') : 'Aucune base pour le moment.'}</div>
          ) : (
            <table>
              <thead><tr><th>Base</th><th>Moteur</th><th>Serveur</th>{isAdmin && <th>Propriétaire</th>}<th /></tr></thead>
              <tbody>
                {dbs.map((d) => (
                  <tr key={d.id} className="click" onClick={() => navigate(`/databases/${d.id}`)}>
                    <td><strong className="mono">{d.name}</strong></td>
                    <td>{ENGINE_LABEL[d.engine]}</td>
                    <td>{d.server}</td>
                    {isAdmin && <td>{d.owner}</td>}
                    <td style={{ textAlign: 'right' }}><div className="actions" style={{ justifyContent: 'flex-end' }}>
                      <button className="btn sm" onClick={(e) => { e.stopPropagation(); setRenaming(d); }}>Renommer</button>
                      <span className="btn sm">Explorer →</span></div></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {tab === 'servers' && (
        <div className="card">
          {servers.length === 0 ? <div className="empty">Aucun serveur.</div> : (
            <table>
              <thead><tr><th>Nom</th><th>Moteur</th><th>Adresse</th><th>Compte admin</th><th /></tr></thead>
              <tbody>
                {servers.map((s) => (
                  <tr key={s.id}>
                    <td><strong>{s.name}</strong></td><td>{ENGINE_LABEL[s.engine]}</td>
                    <td className="mono">{s.host}:{s.port}</td><td className="mono">{s.admin_user}</td>
                    <td><div className="actions" style={{ justifyContent: 'flex-end' }}>
                      <button className="btn sm" onClick={() => testServer(s)}>Tester</button>
                      <button className="btn sm danger" onClick={() => removeServer(s)}>Retirer</button>
                    </div></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="sub" style={{ color: 'var(--muted)', padding: '8px 12px 0' }}>
            Le panel utilise ce compte uniquement pour créer/supprimer les bases et comptes SQL. Son mot de passe est chiffré (AES-256-GCM).
          </p>
        </div>
      )}

      {modal === 'db' && (
        <CreateDb servers={servers} isAdmin={isAdmin} onClose={() => setModal(null)}
          onCreated={(c) => { setModal(null); setCreds(c); load(); void refresh(); }} />
      )}
      {renaming && <RenameDb db={renaming} isAdmin={isAdmin} onClose={() => setRenaming(null)} onDone={() => { setRenaming(null); setInfo('Base renommée : pensez à mettre à jour la configuration de vos applications.'); load(); }} />}
      {modal === 'server' && <AddServer onClose={() => setModal(null)} onDone={() => { setModal(null); load(); }} />}
      {creds && <CredsModal creds={creds} onClose={() => setCreds(null)} />}
    </>
  );
}

export function CredsModal({ creds, onClose }: { creds: Credentials; onClose: () => void }) {
  const rows: [string, string][] = [['Hôte', creds.host], ['Port', String(creds.port)], ['Base', creds.database], ['Utilisateur', creds.user], ['Mot de passe', creds.password]];
  return (
    <div className="modal-bg">
      <div className="card modal">
        <h2>Identifiants de la base</h2>
        <div className="notice">Le mot de passe n’est affiché qu’une seule fois. Copiez-le maintenant.</div>
        <table>
          <tbody>{rows.map(([k, v]) => (
            <tr key={k}><td style={{ color: 'var(--muted)', width: 110 }}>{k}</td><td className="mono" style={{ wordBreak: 'break-all' }}>{v}</td></tr>
          ))}</tbody>
        </table>
        <div className="actions" style={{ justifyContent: 'flex-end', marginTop: 14 }}>
          <button className="btn" onClick={() => navigator.clipboard?.writeText(creds.password)}>Copier le mot de passe</button>
          <button className="btn primary" onClick={onClose}>J’ai noté</button>
        </div>
      </div>
    </div>
  );
}

function CreateDb({ servers, isAdmin, onClose, onCreated }: { servers: ServerRow[]; isAdmin: boolean; onClose: () => void; onCreated: (c: Credentials) => void }) {
  const [serverId, setServerId] = useState(String(servers[0]?.id ?? ''));
  const [name, setName] = useState('');
  const [dbUser, setDbUser] = useState('');
  const [exact, setExact] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setError('');
    try { onCreated((await api<{ credentials: Credentials }>('/databases', 'POST', { server_id: Number(serverId), name, user: dbUser || undefined, prefix: !exact })).credentials); }
    catch (err) { setError((err as Error).message); setBusy(false); }
  };
  return (
    <div className="modal-bg" onMouseDown={onClose}>
      <form className="card modal" onMouseDown={(e) => e.stopPropagation()} onSubmit={submit}>
        <h2>Nouvelle base</h2>
        <label className="field"><span>Serveur</span>
          <select value={serverId} onChange={(e) => setServerId(e.target.value)}>
            {servers.map((s) => <option key={s.id} value={s.id}>{s.name} ({ENGINE_LABEL[s.engine]})</option>)}
          </select></label>
        <label className="field"><span>Nom (a-z, 0-9, _)</span>
          <input value={name} onChange={(e) => setName(e.target.value.toLowerCase())} maxLength={32} required autoFocus /></label>
        <label className="field"><span>Utilisateur (facultatif — par défaut : le nom de la base)</span>
          <input value={dbUser} onChange={(e) => setDbUser(e.target.value.toLowerCase())} maxLength={32} placeholder={name || 'identique à la base'} /></label>
        {isAdmin && (
          <label style={{ display: 'flex', gap: 8, alignItems: 'center', margin: '4px 0 10px' }}>
            <input type="checkbox" checked={exact} onChange={(e) => setExact(e.target.checked)} />
            <span>Noms exacts, sans le préfixe <span className="mono">u&lt;id&gt;_</span></span>
          </label>
        )}
        <p className="sub" style={{ color: 'var(--muted)', marginTop: 0 }}>Un compte propriétaire est créé, ainsi qu’un compte en lecture seule utilisé par l’explorateur.</p>
        {error && <div className="error">{error}</div>}
        <div className="actions" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={onClose}>Annuler</button>
          <button className="btn primary" disabled={busy}>{busy ? 'Création…' : 'Créer'}</button>
        </div>
      </form>
    </div>
  );
}

function RenameDb({ db, isAdmin, onClose, onDone }: { db: DbRow; isAdmin: boolean; onClose: () => void; onDone: () => void }) {
  const strip = (v: string) => v.replace(/^u\d+_/, '');
  const [name, setName] = useState(strip(db.name));
  const [dbUser, setDbUser] = useState('');
  const [exact, setExact] = useState(isAdmin);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setError('');
    try { await api(`/databases/${db.id}/rename`, 'POST', { name, user: dbUser || undefined, prefix: !exact }); onDone(); }
    catch (err) { setError((err as Error).message); setBusy(false); }
  };
  return (
    <div className="modal-bg" onMouseDown={onClose}>
      <form className="card modal" onMouseDown={(e) => e.stopPropagation()} onSubmit={submit}>
        <h2>Renommer la base</h2>
        <p className="sub" style={{ marginTop: 0 }}>Actuel : <span className="mono">{db.name}</span></p>
        <label className="field"><span>Nouveau nom (a-z, 0-9, _)</span>
          <input value={name} onChange={(e) => setName(e.target.value.toLowerCase())} maxLength={32} required autoFocus /></label>
        <label className="field"><span>Nouvel utilisateur (facultatif — par défaut : le nom de la base)</span>
          <input value={dbUser} onChange={(e) => setDbUser(e.target.value.toLowerCase())} maxLength={32} placeholder={name || 'identique à la base'} /></label>
        {isAdmin && (
          <label style={{ display: 'flex', gap: 8, alignItems: 'center', margin: '4px 0 10px' }}>
            <input type="checkbox" checked={exact} onChange={(e) => setExact(e.target.checked)} />
            <span>Noms exacts, sans le préfixe <span className="mono">u&lt;id&gt;_</span></span>
          </label>
        )}
        <p className="sub" style={{ color: 'var(--muted)', marginTop: 0 }}>Données, droits et mots de passe sont conservés ; seuls les noms changent (la base et son compte propriétaire). Les applications qui utilisent l’ancien nom devront être mises à jour.</p>
        {error && <div className="error">{error}</div>}
        <div className="actions" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={onClose}>Annuler</button>
          <button className="btn primary" disabled={busy}>{busy ? 'Renommage…' : 'Renommer'}</button>
        </div>
      </form>
    </div>
  );
}

function AddServer({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ name: '', engine: 'mariadb', host: '127.0.0.1', port: 3306, admin_user: 'root', admin_password: '', client_host: 'localhost' });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (k: string, v: string | number) => setF({ ...f, [k]: v });
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setError('');
    try { await api('/db-servers', 'POST', f); onDone(); } catch (err) { setError((err as Error).message); setBusy(false); }
  };
  return (
    <div className="modal-bg" onMouseDown={onClose}>
      <form className="card modal" onMouseDown={(e) => e.stopPropagation()} onSubmit={submit}>
        <h2>Ajouter un serveur de bases</h2>
        <div className="row">
          <label className="field"><span>Nom</span><input value={f.name} onChange={(e) => set('name', e.target.value)} required autoFocus /></label>
          <label className="field"><span>Moteur</span>
            <select value={f.engine} onChange={(e) => setF({ ...f, engine: e.target.value, port: e.target.value === 'postgres' ? 5432 : 3306, admin_user: e.target.value === 'postgres' ? 'postgres' : 'root' })}>
              <option value="mariadb">MariaDB</option><option value="mysql">MySQL</option><option value="postgres">PostgreSQL</option>
            </select></label>
        </div>
        <div className="row">
          <label className="field"><span>Hôte</span><input value={f.host} onChange={(e) => set('host', e.target.value)} required /></label>
          <label className="field"><span>Port</span><input type="number" value={f.port} onChange={(e) => set('port', Number(e.target.value))} required /></label>
        </div>
        <div className="row">
          <label className="field"><span>Compte administrateur</span><input value={f.admin_user} onChange={(e) => set('admin_user', e.target.value)} required /></label>
          <label className="field"><span>Mot de passe</span><input type="password" value={f.admin_password} onChange={(e) => set('admin_password', e.target.value)} /></label>
        </div>
        {f.engine !== 'postgres' && (
          <label className="field"><span>Hôte autorisé pour les comptes créés (MySQL/MariaDB)</span>
            <input value={f.client_host} onChange={(e) => set('client_host', e.target.value)} /></label>
        )}
        {error && <div className="error">{error}</div>}
        <div className="actions" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={onClose}>Annuler</button>
          <button className="btn primary" disabled={busy}>{busy ? 'Test de connexion…' : 'Ajouter'}</button>
        </div>
      </form>
    </div>
  );
}
