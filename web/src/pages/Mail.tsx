import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../api';
import { useMe } from '../App';

interface Domain { id: number; domain: string; enabled: boolean; verified: boolean; selector: string; owner?: string; mailboxes: number; aliases: number }
interface Box { id: number; address: string; quota_mb: number; enabled: boolean }
interface Alias { id: number; source: string; catch_all: boolean; destinations: string[] }
interface Rec { key: string; label: string; type: string; name: string; value: string; note?: string; status?: 'ok' | 'missing' | 'mismatch'; found?: string[] }
interface Status {
  mock: boolean; mailDir: string; hostname: string; publicIp: string; postfix: string | null; dovecot: string | null; postfixConfigured: boolean | null;
  ports: { port: number; label: string; listening: boolean; scope: string | null; process: string | null }[]; portsKnown: boolean;
}
interface Snippet { title: string; file: string; content: string }

const VERDICT = { ok: ['✅ OK', 'ok'], missing: ['Absent', 'danger'], mismatch: ['Différent', 'danger'] } as const;
const copy = (t: string) => navigator.clipboard?.writeText(t);

export default function Mail() {
  const { me } = useMe();
  const [tab, setTab] = useState<'domains' | 'boxes' | 'server'>('domains');
  const [domains, setDomains] = useState<Domain[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [error, setError] = useState('');

  const load = () => api<Domain[]>('/mail/domains').then((d) => { setDomains(d); setSelected((s) => s ?? d[0]?.id ?? null); }).catch((e) => setError(e.message));
  useEffect(() => { void load(); }, []);
  const note = (w?: string[]) => setWarnings(w ?? []);

  return (
    <>
      <div className="topbar"><div><h1>Serveurs mail</h1><div className="sub">Domaines, boîtes, alias et DNS — pour Postfix, Dovecot et OpenDKIM</div></div></div>
      <div className="tabs">
        <button className={tab === 'domains' ? 'active' : ''} onClick={() => setTab('domains')}>Domaines</button>
        <button className={tab === 'boxes' ? 'active' : ''} onClick={() => setTab('boxes')}>Boîtes & alias</button>
        {me.role === 'admin' && <button className={tab === 'server' ? 'active' : ''} onClick={() => setTab('server')}>Serveur</button>}
      </div>
      {error && <div className="error">{error}</div>}
      {warnings.length > 0 && <div className="notice">{warnings.map((w, i) => <div key={i}>⚠ {w}</div>)}</div>}
      {tab === 'domains' && <Domains domains={domains} reload={load} note={note} onOpen={(id) => { setSelected(id); setTab('boxes'); }} />}
      {tab === 'boxes' && <Boxes domains={domains} selected={selected} setSelected={setSelected} reload={load} note={note} />}
      {tab === 'server' && me.role === 'admin' && <ServerTab note={note} />}
    </>
  );
}

function Domains({ domains, reload, note, onOpen }: { domains: Domain[]; reload: () => void; note: (w?: string[]) => void; onOpen: (id: number) => void }) {
  const { me } = useMe();
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [dns, setDns] = useState<{ id: number; records: Rec[]; checked: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [info, setInfo] = useState('');

  const add = async (e: FormEvent) => {
    e.preventDefault(); setError('');
    try { const r = await api<{ id: number; warnings: string[] }>('/mail/domains', 'POST', { domain: name }); setName(''); note(r.warnings); reload(); void showDns(r.id, false); }
    catch (err) { setError((err as Error).message); }
  };
  const showDns = async (id: number, check: boolean) => {
    setBusy(true); setError('');
    try { const r = await api<{ records: Rec[] }>(`/mail/domains/${id}/dns${check ? '?check=1' : ''}`); setDns({ id, records: r.records, checked: check }); }
    catch (err) { setError((err as Error).message); }
    setBusy(false);
  };
  const act = async (fn: () => Promise<{ warnings?: string[] } | unknown>) => {
    setError(''); setInfo('');
    try { const r = (await fn()) as { warnings?: string[] }; note(r?.warnings); reload(); } catch (err) { setError((err as Error).message); }
  };

  return (
    <>
      <form className="card" style={{ marginBottom: 16 }} onSubmit={add}>
        <div className="row" style={{ alignItems: 'end' }}>
          <label className="field"><span>Ajouter un domaine</span><input value={name} onChange={(e) => setName(e.target.value)} placeholder="exemple.com" required /></label>
          <button className="btn primary" style={{ flex: '0 0 auto', marginBottom: 12 }}>Ajouter</button>
        </div>
        {me.role !== 'admin' && <p className="sub" style={{ color: 'var(--muted)', margin: 0 }}>Vous devrez prouver que vous possédez le domaine avec un enregistrement DNS TXT avant son activation.</p>}
        {error && <div className="error">{error}</div>}
      </form>
      <div className="card">
        {info && <div style={{ color: 'var(--ok)' }}>{info}</div>}
        {domains.length === 0 ? <div className="empty">Aucun domaine mail.</div> : (
          <table>
            <thead><tr><th>Domaine</th>{me.role === 'admin' && <th>Propriétaire</th>}<th>Boîtes</th><th>Alias</th><th>État</th><th /></tr></thead>
            <tbody>{domains.map((d) => (
              <tr key={d.id} style={d.enabled ? undefined : { opacity: 0.55 }}>
                <td><strong>{d.domain}</strong></td>{me.role === 'admin' && <td>{d.owner}</td>}
                <td>{d.mailboxes}</td><td>{d.aliases}</td>
                <td>{!d.verified ? <span className="badge" style={{ color: 'var(--warn)' }}>À vérifier</span> : d.enabled ? <span className="badge ok"><span className="dot" />Actif</span> : <span className="badge">Désactivé</span>}</td>
                <td><div className="actions" style={{ justifyContent: 'flex-end' }}>
                  <button className="btn sm" onClick={() => onOpen(d.id)}>Boîtes</button>
                  <button className="btn sm" onClick={() => showDns(d.id, false)}>DNS</button>
                  {!d.verified && <button className="btn sm primary" onClick={() => act(() => api(`/mail/domains/${d.id}/verify`, 'POST').then((r) => { setInfo(`${d.domain} vérifié.`); return r; }))}>Vérifier la propriété</button>}
                  <button className="btn sm" onClick={() => act(() => api(`/mail/domains/${d.id}`, 'PATCH', { enabled: !d.enabled }))}>{d.enabled ? 'Désactiver' : 'Activer'}</button>
                  <button className="btn sm danger" onClick={() => confirm(`Supprimer ${d.domain}, ses boîtes et ses alias ? (les messages restent sur le disque)`) && act(() => api(`/mail/domains/${d.id}`, 'DELETE'))}>Supprimer</button>
                </div></td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </div>
      {dns && (
        <div className="card" style={{ marginTop: 16 }}>
          <div className="actions" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
            <h2>Enregistrements DNS · {domains.find((d) => d.id === dns.id)?.domain}</h2>
            <div className="actions">
              <button className="btn sm primary" disabled={busy} onClick={() => showDns(dns.id, true)}>{busy ? 'Vérification…' : '↻ Vérifier le DNS'}</button>
              <button className="btn sm" onClick={() => act(() => api<{ records: Rec[] }>(`/mail/domains/${dns.id}/dkim/rotate`, 'POST').then(async (r) => { await showDns(dns.id, false); return r; }))}>Renouveler la clé DKIM</button>
              <button className="btn sm" onClick={() => setDns(null)}>Fermer</button>
            </div>
          </div>
          <table>
            <thead><tr><th>Type</th><th>Nom</th><th>Valeur à publier</th>{dns.checked && <th>État</th>}</tr></thead>
            <tbody>{dns.records.map((r) => (
              <tr key={r.key}>
                <td><strong>{r.type}</strong><div style={{ color: 'var(--muted)', fontSize: 12 }}>{r.label}</div></td>
                <td className="mono" style={{ wordBreak: 'break-all' }}>{r.name}</td>
                <td className="mono" style={{ wordBreak: 'break-all', maxWidth: 420 }}>{r.value}
                  <div><button className="btn sm ghost" onClick={() => copy(r.value)}>Copier</button></div>
                  {r.note && <div style={{ color: 'var(--muted)', fontFamily: 'inherit', fontSize: 12 }}>{r.note}</div>}</td>
                {dns.checked && <td>{r.status && <span className={`badge ${VERDICT[r.status][1]}`}>{VERDICT[r.status][0]}</span>}
                  {r.status !== 'ok' && r.found && r.found.length > 0 && <div className="mono" style={{ color: 'var(--muted)', fontSize: 11, maxWidth: 220, wordBreak: 'break-all' }}>trouvé : {r.found.join(' | ').slice(0, 160)}</div>}</td>}
              </tr>
            ))}</tbody>
          </table>
          <p className="sub" style={{ color: 'var(--muted)', padding: '8px 12px 0' }}>Pensez aussi à l’enregistrement inverse (PTR) de l’IP du serveur : il doit pointer vers le nom d’hôte du serveur mail.</p>
        </div>
      )}
    </>
  );
}

function Boxes({ domains, selected, setSelected, reload, note }: { domains: Domain[]; selected: number | null; setSelected: (id: number) => void; reload: () => void; note: (w?: string[]) => void }) {
  const [boxes, setBoxes] = useState<Box[]>([]);
  const [aliases, setAliases] = useState<Alias[]>([]);
  const [error, setError] = useState('');
  const [secret, setSecret] = useState<{ title: string; address: string; password: string } | null>(null);
  const [f, setF] = useState({ local: '', password: '', quota: 1024 });
  const [al, setAl] = useState({ source: '', dest: '' });
  const dom = domains.find((d) => d.id === selected);

  const load = () => {
    if (!selected) return;
    api<Box[]>(`/mail/mailboxes?domain_id=${selected}`).then(setBoxes).catch((e) => setError(e.message));
    api<Alias[]>(`/mail/aliases?domain_id=${selected}`).then(setAliases).catch(() => {});
  };
  useEffect(load, [selected]);

  const run = async (fn: () => Promise<{ warnings?: string[]; password?: string; address?: string } | unknown>, secretTitle?: string, address?: string) => {
    setError('');
    try {
      const r = (await fn()) as { warnings?: string[]; password?: string; address?: string };
      note(r?.warnings);
      if (secretTitle && r?.password) setSecret({ title: secretTitle, address: r.address ?? address ?? '', password: r.password });
      load(); reload();
    } catch (e) { setError((e as Error).message); }
  };

  if (domains.length === 0) return <div className="card empty">Ajoutez d’abord un domaine.</div>;
  return (
    <>
      <div className="card" style={{ marginBottom: 16 }}>
        <label className="field" style={{ maxWidth: 320, marginBottom: 0 }}><span>Domaine</span>
          <select value={selected ?? ''} onChange={(e) => setSelected(Number(e.target.value))}>
            {domains.map((d) => <option key={d.id} value={d.id}>{d.domain}{d.verified ? '' : ' (non vérifié)'}</option>)}</select></label>
        {dom && !dom.verified && <div className="notice" style={{ marginTop: 12, marginBottom: 0 }}>Domaine non vérifié : les boîtes ne seront actives qu’après la preuve de propriété (onglet Domaines).</div>}
      </div>
      {error && <div className="error">{error}</div>}
      <div className="card" style={{ marginBottom: 16 }}>
        <h2 style={{ marginBottom: 8 }}>Boîtes mail</h2>
        <form onSubmit={(e) => { e.preventDefault(); void run(() => api('/mail/mailboxes', 'POST', { domain_id: selected, local: f.local, password: f.password || undefined, quota_mb: f.quota }).then((r) => { setF({ local: '', password: '', quota: 1024 }); return r; }), 'Nouvelle boîte'); }}>
          <div className="row" style={{ alignItems: 'end' }}>
            <label className="field"><span>Adresse</span><div style={{ display: 'flex', alignItems: 'center', gap: 6 }}><input value={f.local} onChange={(e) => setF({ ...f, local: e.target.value.toLowerCase() })} required placeholder="contact" /><span className="mono">@{dom?.domain}</span></div></label>
            <label className="field"><span>Mot de passe (vide = généré)</span><input type="password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} autoComplete="new-password" /></label>
            <label className="field" style={{ maxWidth: 130 }}><span>Quota (Mo)</span><input type="number" min={10} value={f.quota} onChange={(e) => setF({ ...f, quota: Number(e.target.value) })} /></label>
            <button className="btn primary" style={{ flex: '0 0 auto', marginBottom: 12 }}>Créer</button>
          </div>
        </form>
        {boxes.length === 0 ? <div className="empty">Aucune boîte.</div> : (
          <table>
            <thead><tr><th>Adresse</th><th>Quota</th><th>Connexion</th><th /></tr></thead>
            <tbody>{boxes.map((b) => (
              <tr key={b.id}>
                <td className="mono"><strong>{b.address}</strong></td>
                <td>{b.quota_mb} Mo</td>
                <td><span className={`badge ${b.enabled ? 'ok' : ''}`}>{b.enabled ? 'Autorisée' : 'Bloquée'}</span></td>
                <td><div className="actions" style={{ justifyContent: 'flex-end' }}>
                  <button className="btn sm" onClick={() => run(() => api(`/mail/mailboxes/${b.id}`, 'PATCH', { regenerate: true }), 'Nouveau mot de passe', b.address)}>Nouveau mot de passe</button>
                  <button className="btn sm" onClick={() => { const q = prompt('Quota en Mo', String(b.quota_mb)); if (q) void run(() => api(`/mail/mailboxes/${b.id}`, 'PATCH', { quota_mb: Number(q) })); }}>Quota</button>
                  <button className="btn sm" onClick={() => run(() => api(`/mail/mailboxes/${b.id}`, 'PATCH', { enabled: !b.enabled }))}>{b.enabled ? 'Bloquer' : 'Autoriser'}</button>
                  <button className="btn sm danger" onClick={() => confirm(`Supprimer ${b.address} ? Les messages restent sur le disque du serveur.`) && run(() => api(`/mail/mailboxes/${b.id}`, 'DELETE'))}>Supprimer</button>
                </div></td>
              </tr>
            ))}</tbody>
          </table>
        )}
        <p className="sub" style={{ color: 'var(--muted)', padding: '8px 12px 0' }}>
          Réglages des clients mail — IMAP : <span className="mono">{dom ? `mail.${dom.domain}` : ''}</span> port 993 (SSL/TLS) · SMTP : port 587 (STARTTLS) · identifiant : l’adresse complète.
        </p>
      </div>
      <div className="card">
        <h2 style={{ marginBottom: 8 }}>Alias et redirections</h2>
        <form onSubmit={(e) => { e.preventDefault(); void run(() => api('/mail/aliases', 'POST', { domain_id: selected, source: al.source.trim() || '*', destinations: al.dest.split(/[\s,;]+/).filter(Boolean) }).then((r) => { setAl({ source: '', dest: '' }); return r; })); }}>
          <div className="row" style={{ alignItems: 'end' }}>
            <label className="field" style={{ maxWidth: 280 }}><span>Source (vide ou * = tout le domaine)</span><div style={{ display: 'flex', alignItems: 'center', gap: 6 }}><input value={al.source} onChange={(e) => setAl({ ...al, source: e.target.value.toLowerCase() })} placeholder="info" /><span className="mono">@{dom?.domain}</span></div></label>
            <label className="field"><span>Destinations (séparées par des virgules, 10 max)</span><input value={al.dest} onChange={(e) => setAl({ ...al, dest: e.target.value })} required placeholder={`contact@${dom?.domain ?? ''}, moi@gmail.com`} /></label>
            <button className="btn primary" style={{ flex: '0 0 auto', marginBottom: 12 }}>Ajouter</button>
          </div>
        </form>
        {aliases.length === 0 ? <div className="empty">Aucun alias.</div> : (
          <table>
            <thead><tr><th>Source</th><th>Destinations</th><th /></tr></thead>
            <tbody>{aliases.map((a) => (
              <tr key={a.id}><td className="mono"><strong>{a.source}</strong>{a.catch_all && <span className="badge" style={{ marginLeft: 6 }}>catch-all</span>}</td>
                <td className="mono">{a.destinations.join(', ')}</td>
                <td style={{ textAlign: 'right' }}><button className="btn sm danger" onClick={() => run(() => api(`/mail/aliases/${a.id}`, 'DELETE'))}>Supprimer</button></td></tr>
            ))}</tbody>
          </table>
        )}
      </div>
      {secret && (
        <div className="modal-bg">
          <div className="card modal">
            <h2>{secret.title}</h2>
            <div className="notice">Le mot de passe n’est affiché qu’une seule fois.</div>
            <table><tbody>
              <tr><td style={{ color: 'var(--muted)', width: 110 }}>Adresse</td><td className="mono">{secret.address}</td></tr>
              <tr><td style={{ color: 'var(--muted)' }}>Mot de passe</td><td className="mono" style={{ wordBreak: 'break-all' }}>{secret.password}</td></tr>
            </tbody></table>
            <div className="actions" style={{ justifyContent: 'flex-end', marginTop: 14 }}>
              <button className="btn" onClick={() => copy(secret.password)}>Copier</button>
              <button className="btn primary" onClick={() => setSecret(null)}>J’ai noté</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function ServerTab({ note }: { note: (w?: string[]) => void }) {
  const [data, setData] = useState<{ status: Status; snippets: Snippet[] } | null>(null);
  const [f, setF] = useState({ hostname: '', publicIp: '' });
  const [hostCheck, setHostCheck] = useState<{ status: 'ok' | 'missing' | 'mismatch'; found: string[] } | null>(null);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const apply = (d: { status: Status; snippets: Snippet[] }) => { setData(d); setF({ hostname: d.status.hostname, publicIp: d.status.publicIp }); };
  useEffect(() => { api<{ status: Status; snippets: Snippet[] }>('/mail/server').then(apply).catch((e) => setError(e.message)); }, []);

  const save = async (e: FormEvent) => {
    e.preventDefault(); setError(''); setSaved(false);
    try { const r = await api<{ status: Status; snippets: Snippet[]; warnings: string[] }>('/mail/server', 'PUT', f); apply(r); note(r.warnings); setSaved(true); }
    catch (err) { setError((err as Error).message); }
  };
  if (!data) return <div className="card empty">{error || 'Chargement…'}</div>;
  const s = data.status;
  return (
    <>
      {s.mock && <div className="notice">Mode développement : les fichiers sont écrits dans <code>{s.mailDir}</code> et aucun service n’est rechargé.</div>}
      <div className="grid cols-2" style={{ marginBottom: 16 }}>
        <form className="card" onSubmit={save}>
          <h2 style={{ marginBottom: 12 }}>Identité du serveur</h2>
          <label className="field"><span>Nom d’hôte (celui des enregistrements MX)</span><input value={f.hostname} onChange={(e) => setF({ ...f, hostname: e.target.value })} required /></label>
          <label className="field"><span>IP publique</span><input value={f.publicIp} onChange={(e) => setF({ ...f, publicIp: e.target.value })} placeholder="203.0.113.10" /></label>
          {error && <div className="error">{error}</div>}{saved && <div style={{ color: 'var(--ok)', marginBottom: 8 }}>Enregistré.</div>}
          <div className="actions">
            <button className="btn primary">Enregistrer</button>
            <button type="button" className="btn" onClick={() => api<{ status: 'ok' | 'missing' | 'mismatch'; found: string[] }>('/mail/server/hostname-check').then(setHostCheck)}>Vérifier le DNS de l’hôte</button>
          </div>
          {hostCheck && <div style={{ marginTop: 10 }}><span className={`badge ${VERDICT[hostCheck.status][1]}`}>{VERDICT[hostCheck.status][0]}</span> <span className="mono" style={{ color: 'var(--muted)' }}>{hostCheck.found.join(', ')}</span></div>}
        </form>
        <div className="card">
          <h2 style={{ marginBottom: 12 }}>État des services</h2>
          <table><tbody>
            <tr><td>Postfix</td><td>{s.postfix ? <span className="badge ok">v{s.postfix}</span> : <span className="badge">non détecté</span>}</td></tr>
            <tr><td>Dovecot</td><td>{s.dovecot ? <span className="badge ok">v{s.dovecot}</span> : <span className="badge">non détecté</span>}</td></tr>
            <tr><td>Postfix lit les fichiers du panel</td><td>{s.postfixConfigured === null ? <span className="badge">inconnu</span> : s.postfixConfigured ? <span className="badge ok">oui</span> : <span className="badge danger">non — appliquer l’extrait 2</span>}</td></tr>
            {s.ports.map((p) => (
              <tr key={p.port}><td>Port {p.port} <span style={{ color: 'var(--muted)' }}>{p.label}</span></td>
                <td>{!s.portsKnown ? <span className="badge">inconnu</span> : p.listening ? <span className={`badge ${p.scope === 'public' ? 'ok' : ''}`}>{p.scope === 'public' ? 'ouvert' : 'local seulement'}</span> : <span className="badge">fermé</span>}</td></tr>
            ))}
          </tbody></table>
        </div>
      </div>
      <div className="card">
        <h2 style={{ marginBottom: 4 }}>Configuration à appliquer une fois</h2>
        <p className="sub" style={{ color: 'var(--muted)', marginTop: 0 }}>
          Le panel écrit les fichiers de domaines, boîtes, alias et clés DKIM dans <code>{s.mailDir}</code>. Postfix, Dovecot et OpenDKIM doivent être installés puis pointés vers ces fichiers avec les extraits ci-dessous (certificats TLS à adapter).
        </p>
        {data.snippets.map((sn) => (
          <div key={sn.title} style={{ marginBottom: 14 }}>
            <div className="actions" style={{ justifyContent: 'space-between' }}><strong>{sn.title}</strong><span className="mono" style={{ color: 'var(--muted)' }}>{sn.file}</span></div>
            <textarea readOnly value={sn.content} style={{ minHeight: 140 }} onFocus={(e) => e.currentTarget.select()} />
          </div>
        ))}
      </div>
    </>
  );
}
