import { useEffect, useState, type FormEvent } from 'react';
import { api, type SiteView } from '../api';
import { useMe } from '../App';

interface Account { id: number; site_id: number; username: string; domain: string; owner: string; subdir: string; readonly: boolean; enabled: boolean; last_login: number | null }
interface ServerInfo {
  enabled: boolean; running: boolean; port: number; publicIp: string; tlsAvailable: boolean; requireTls: boolean;
  pasvMin?: number; pasvMax?: number; error?: string | null; sessions?: number;
}
interface Created { username: string; password: string; server: ServerInfo }

export default function Ftp() {
  const { me } = useMe();
  return (
    <>
      <div className="topbar"><div><h1>FTP</h1><div className="sub">Un ou plusieurs comptes par projet, cloisonnés dans le dossier du site</div></div></div>
      {me.role === 'admin' && <ServerCard />}
      <FtpAccounts />
    </>
  );
}

function ServerCard() {
  const [info, setInfo] = useState<ServerInfo | null>(null);
  const [f, setF] = useState({ enabled: false, port: 21, pasvMin: 40000, pasvMax: 40100, publicIp: '', requireTls: false });
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);

  const apply = (i: ServerInfo) => {
    setInfo(i);
    setF({ enabled: i.enabled, port: i.port, pasvMin: i.pasvMin ?? 40000, pasvMax: i.pasvMax ?? 40100, publicIp: i.publicIp, requireTls: i.requireTls });
  };
  useEffect(() => { api<ServerInfo>('/ftp/server').then(apply).catch(() => {}); }, []);

  const save = async (e: FormEvent) => {
    e.preventDefault(); setError(''); setSaved(false);
    try { apply(await api<ServerInfo>('/ftp/server', 'PUT', f)); setSaved(true); }
    catch (err) { setError((err as Error).message); api<ServerInfo>('/ftp/server').then(apply).catch(() => {}); }
  };

  return (
    <form className="card" style={{ marginBottom: 16 }} onSubmit={save}>
      <div className="actions" style={{ justifyContent: 'space-between', marginBottom: 12 }}>
        <h2>Serveur FTP</h2>
        {info && <span className={`badge ${info.running ? 'ok' : ''}`}><span className="dot" />{info.running ? `En écoute sur le port ${info.port} · ${info.sessions ?? 0} session(s)` : 'Arrêté'}</span>}
      </div>
      <label className="check"><input type="checkbox" checked={f.enabled} onChange={(e) => setF({ ...f, enabled: e.target.checked })} /> Activer le serveur FTP intégré</label>
      <div className="row">
        <label className="field"><span>Port de contrôle</span><input type="number" value={f.port} onChange={(e) => setF({ ...f, port: Number(e.target.value) })} /></label>
        <label className="field"><span>Ports passifs (début)</span><input type="number" value={f.pasvMin} onChange={(e) => setF({ ...f, pasvMin: Number(e.target.value) })} /></label>
        <label className="field"><span>Ports passifs (fin)</span><input type="number" value={f.pasvMax} onChange={(e) => setF({ ...f, pasvMax: Number(e.target.value) })} /></label>
        <label className="field"><span>IP publique du serveur</span><input value={f.publicIp} onChange={(e) => setF({ ...f, publicIp: e.target.value })} placeholder="203.0.113.10" /></label>
      </div>
      <label className="check">
        <input type="checkbox" checked={f.requireTls} disabled={!info?.tlsAvailable} onChange={(e) => setF({ ...f, requireTls: e.target.checked })} />
        Exiger le chiffrement TLS {info && !info.tlsAvailable && <span style={{ color: 'var(--muted)' }}>(indisponible : définir <code>FTP_TLS_CERT</code> / <code>FTP_TLS_KEY</code>)</span>}
      </label>
      {!f.requireTls && <div className="notice">Sans TLS, le mot de passe FTP circule en clair sur le réseau. Activez TLS dès que possible, ou limitez l’accès au port.</div>}
      {f.enabled && !f.publicIp && <div className="notice">Sans IP publique, le mode passif ne fonctionnera que depuis le serveur lui-même.</div>}
      <p className="sub" style={{ color: 'var(--muted)' }}>Ouvrez dans le pare-feu les ports {f.port} et {f.pasvMin}–{f.pasvMax}. Les ports inférieurs à 1024 (21) demandent des privilèges particuliers.</p>
      {(error || info?.error) && <div className="error">{error || info?.error}</div>}
      {saved && <div style={{ color: 'var(--ok)', marginBottom: 8 }}>Enregistré.</div>}
      <button className="btn primary">Appliquer</button>
    </form>
  );
}

export function FtpAccounts({ siteId }: { siteId?: number }) {
  const { me, refresh } = useMe();
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [server, setServer] = useState<ServerInfo | null>(null);
  const [modal, setModal] = useState(false);
  const [created, setCreated] = useState<Created | null>(null);
  const [error, setError] = useState('');

  const load = () => {
    api<Account[]>(`/ftp/accounts${siteId ? `?site_id=${siteId}` : ''}`).then(setAccounts).catch((e) => setError(e.message));
    api<ServerInfo>('/ftp/server').then(setServer).catch(() => {});
  };
  useEffect(load, [siteId]);

  const patch = async (a: Account, body: Record<string, unknown>) => {
    setError('');
    try {
      const r = await api<{ password?: string }>(`/ftp/accounts/${a.id}`, 'PATCH', body);
      if (r.password && server) setCreated({ username: a.username, password: r.password, server });
      load();
    } catch (e) { setError((e as Error).message); }
  };
  const remove = async (a: Account) => {
    if (!confirm(`Supprimer le compte FTP ${a.username} ?`)) return;
    try { await api(`/ftp/accounts/${a.id}`, 'DELETE'); load(); void refresh(); } catch (e) { setError((e as Error).message); }
  };

  return (
    <div className="card">
      <div className="actions" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
        <h2>Comptes FTP</h2>
        <button className="btn primary" onClick={() => setModal(true)}>+ Nouveau compte</button>
      </div>
      {server && !server.running && (
        <div className="notice">Le serveur FTP est arrêté{me.role === 'admin' ? ' — activez-le ci-dessus.' : ' — contactez l’administrateur.'}</div>
      )}
      {error && <div className="error">{error}</div>}
      {accounts.length === 0 ? <div className="empty">Aucun compte FTP.</div> : (
        <table>
          <thead><tr><th>Identifiant</th>{!siteId && <th>Site</th>}<th>Dossier</th><th>Droits</th><th>Dernière connexion</th><th /></tr></thead>
          <tbody>{accounts.map((a) => (
            <tr key={a.id} style={a.enabled ? undefined : { opacity: 0.55 }}>
              <td className="mono"><strong>{a.username}</strong></td>
              {!siteId && <td>{a.domain}{me.role === 'admin' && <div style={{ color: 'var(--muted)' }}>{a.owner}</div>}</td>}
              <td className="mono">/{a.subdir}</td>
              <td><span className={`badge ${a.readonly ? '' : 'ok'}`}>{a.readonly ? 'Lecture seule' : 'Lecture / écriture'}</span></td>
              <td>{a.last_login ? new Date(a.last_login).toLocaleString() : '—'}</td>
              <td><div className="actions" style={{ justifyContent: 'flex-end' }}>
                {me.role === 'admin' && <button className="btn sm" onClick={() => { const n = prompt(`Nouvel identifiant pour ${a.username} (a-z 0-9 . _ -, sans préfixe) :`, a.username.replace(/^p\d+_/, '')); if (n && n !== a.username) void patch(a, { username: n.trim().toLowerCase() }); }}>Renommer</button>}
                <button className="btn sm" onClick={() => patch(a, { regenerate: true })}>Nouveau mot de passe</button>
                <button className="btn sm" onClick={() => patch(a, { readonly: !a.readonly })}>{a.readonly ? 'Autoriser l’écriture' : 'Passer en lecture seule'}</button>
                <button className="btn sm" onClick={() => patch(a, { enabled: !a.enabled })}>{a.enabled ? 'Désactiver' : 'Activer'}</button>
                <button className="btn sm danger" onClick={() => remove(a)}>Supprimer</button>
              </div></td>
            </tr>
          ))}</tbody>
        </table>
      )}
      {modal && <CreateAccount isAdmin={me.role === 'admin'} siteId={siteId} onClose={() => setModal(false)} onCreated={(c) => { setModal(false); setCreated(c); load(); void refresh(); }} />}
      {created && <CredsDialog c={created} onClose={() => setCreated(null)} />}
    </div>
  );
}

function CredsDialog({ c, onClose }: { c: Created; onClose: () => void }) {
  const rows: [string, string][] = [
    ['Hôte', c.server.publicIp || '(IP du serveur)'], ['Port', String(c.server.port)], ['Utilisateur', c.username], ['Mot de passe', c.password],
    ['Mode', `Passif${c.server.tlsAvailable ? ' · FTP explicite sur TLS (AUTH TLS) recommandé' : ''}`],
  ];
  return (
    <div className="modal-bg">
      <div className="card modal">
        <h2>Identifiants FTP</h2>
        <div className="notice">Le mot de passe n’est affiché qu’une seule fois.</div>
        <table><tbody>{rows.map(([k, v]) => <tr key={k}><td style={{ color: 'var(--muted)', width: 110 }}>{k}</td><td className="mono" style={{ wordBreak: 'break-all' }}>{v}</td></tr>)}</tbody></table>
        <div className="actions" style={{ justifyContent: 'flex-end', marginTop: 14 }}>
          <button className="btn" onClick={() => navigator.clipboard?.writeText(c.password)}>Copier le mot de passe</button>
          <button className="btn primary" onClick={onClose}>J’ai noté</button>
        </div>
      </div>
    </div>
  );
}

function CreateAccount({ isAdmin, siteId, onClose, onCreated }: { isAdmin: boolean; siteId?: number; onClose: () => void; onCreated: (c: Created) => void }) {
  const [sites, setSites] = useState<SiteView[]>([]);
  const [site, setSite] = useState(siteId ? String(siteId) : '');
  const [name, setName] = useState('');
  const [subdir, setSubdir] = useState('');
  const [readonly, setReadonly] = useState(false);
  const [exact, setExact] = useState(false);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    api<SiteView[]>('/sites').then((s) => { setSites(s); if (!siteId && s[0]) setSite(String(s[0].id)); }).catch(() => {});
  }, [siteId]);

  const submit = async (e: FormEvent) => {
    e.preventDefault(); setError('');
    try {
      onCreated(await api<Created>('/ftp/accounts', 'POST', { site_id: Number(site), name, prefix: !exact, subdir, readonly, password: password || undefined }));
    } catch (err) { setError((err as Error).message); }
  };
  return (
    <div className="modal-bg" onMouseDown={onClose}>
      <form className="card modal" onMouseDown={(e) => e.stopPropagation()} onSubmit={submit}>
        <h2>Nouveau compte FTP</h2>
        {!siteId && (
          <label className="field"><span>Projet (site)</span>
            <select value={site} onChange={(e) => setSite(e.target.value)} required>
              {sites.map((s) => <option key={s.id} value={s.id}>{s.domain}</option>)}
            </select></label>
        )}
        <label className="field"><span>{exact ? 'Identifiant exact (2–32 car., a-z 0-9 . _ -)' : 'Identifiant (2–16 car., a-z 0-9) — préfixé automatiquement'}</span>
          <input value={name} onChange={(e) => setName(e.target.value.toLowerCase())} maxLength={exact ? 32 : 16} required autoFocus /></label>
        {isAdmin && <label className="check"><input type="checkbox" checked={exact} onChange={(e) => setExact(e.target.checked)} /> Identifiant exact, sans le préfixe <span className="mono">p&lt;id&gt;_</span></label>}
        <label className="field"><span>Dossier accessible (relatif au site, vide = tout le site)</span>
          <input value={subdir} onChange={(e) => setSubdir(e.target.value)} placeholder="public" /></label>
        <label className="field"><span>Mot de passe (vide = généré)</span>
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" /></label>
        <label className="check"><input type="checkbox" checked={readonly} onChange={(e) => setReadonly(e.target.checked)} /> Lecture seule</label>
        {error && <div className="error">{error}</div>}
        <div className="actions" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={onClose}>Annuler</button>
          <button className="btn primary" disabled={!site}>Créer</button>
        </div>
      </form>
    </div>
  );
}
