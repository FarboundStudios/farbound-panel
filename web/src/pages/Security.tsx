import { useEffect, useState, type FormEvent } from 'react';
import { api, type SiteView } from '../api';

interface Finding { level: 'high' | 'warn' | 'info' | 'ok'; title: string; detail: string }
interface Port { proto: string; port: number; addresses: string[]; scope: 'public' | 'local'; pid: number | null; process: string | null; label: string | null; managed: boolean; risk: 'high' | 'warn' | null; riskReason?: string }
interface Rule { id: number; site_id: number | null; action: 'allow' | 'deny'; cidr: string; note: string; created_at: number }
interface Ban { ip: string; until: number; reason: string }
interface Category { id: string; label: string; description: string; enabled: boolean }
interface WafInfo { categories: Category[]; sites: { id: number; domain: string; owner: string; waf_mode: 'off' | 'detect' | 'block'; rate_limit: number }[]; logPath: string; active: boolean }
interface WafEvent { time: string; ip: string; request: string; categories: string[]; ua: string }

const LEVEL: Record<Finding['level'], { icon: string; color: string }> = {
  high: { icon: '⛔', color: 'var(--danger)' }, warn: { icon: '⚠️', color: 'var(--warn)' }, info: { icon: 'ℹ️', color: 'var(--primary)' }, ok: { icon: '✅', color: 'var(--ok)' },
};
const MODE_LABEL = { off: 'Désactivé', detect: 'Détection seule', block: 'Blocage' } as const;

export default function Security() {
  const [tab, setTab] = useState<'audit' | 'ports' | 'ips' | 'waf'>('audit');
  return (
    <>
      <div className="topbar"><div><h1>Sécurité</h1><div className="sub">Audit, ports ouverts, règles IP et pare-feu applicatif (WAF)</div></div></div>
      <div className="tabs">
        {([['audit', 'Audit'], ['ports', 'Ports ouverts'], ['ips', 'Règles IP'], ['waf', 'WAF']] as const).map(([k, l]) => (
          <button key={k} className={tab === k ? 'active' : ''} onClick={() => setTab(k)}>{l}</button>
        ))}
      </div>
      {tab === 'audit' && <Audit />}
      {tab === 'ports' && <Ports />}
      {tab === 'ips' && <IpRules />}
      {tab === 'waf' && <Waf />}
    </>
  );
}

function Audit() {
  const [f, setF] = useState<Finding[] | null>(null);
  useEffect(() => { api<Finding[]>('/security/audit').then(setF).catch(() => setF([])); }, []);
  if (!f) return <div className="card empty">Analyse…</div>;
  const order = { high: 0, warn: 1, info: 2, ok: 3 };
  return (
    <div className="grid">
      {[...f].sort((a, b) => order[a.level] - order[b.level]).map((x, i) => (
        <div key={i} className="card" style={{ borderLeft: `4px solid ${LEVEL[x.level].color}` }}>
          <strong>{LEVEL[x.level].icon} {x.title}</strong>
          <div style={{ color: 'var(--muted)', marginTop: 4 }}>{x.detail}</div>
        </div>
      ))}
    </div>
  );
}

function Ports() {
  const [data, setData] = useState<{ supported: boolean; ports: Port[]; error?: string } | null>(null);
  const [filter, setFilter] = useState<'all' | 'public'>('all');
  const load = () => api<{ supported: boolean; ports: Port[]; error?: string }>('/security/ports').then(setData).catch(() => {});
  useEffect(() => { void load(); const t = setInterval(load, 10000); return () => clearInterval(t); }, []);
  if (!data) return <div className="card empty">Chargement…</div>;
  if (!data.supported) return <div className="notice">Lecture des ports non supportée sur cette plateforme.</div>;
  const rows = data.ports.filter((p) => filter === 'all' || p.scope === 'public');
  return (
    <div className="card">
      <div className="actions" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
        <h2>{data.ports.length} port(s) en écoute</h2>
        <div className="actions">
          <button className={`btn sm ${filter === 'all' ? 'primary' : ''}`} onClick={() => setFilter('all')}>Tous</button>
          <button className={`btn sm ${filter === 'public' ? 'primary' : ''}`} onClick={() => setFilter('public')}>Exposés au réseau</button>
        </div>
      </div>
      {data.error && <div className="error">{data.error}</div>}
      <table>
        <thead><tr><th>Port</th><th>Portée</th><th>Service</th><th>Processus</th><th>Adresses</th></tr></thead>
        <tbody>{rows.map((p) => (
          <tr key={`${p.proto}${p.port}`}>
            <td className="mono"><strong>{p.port}</strong>/{p.proto}</td>
            <td><span className={`badge ${p.scope === 'local' ? 'ok' : p.risk ? 'danger' : ''}`}>{p.scope === 'local' ? 'Local uniquement' : 'Public'}</span></td>
            <td>{p.label ?? '—'}{p.managed && <span className="badge" style={{ marginLeft: 6 }}>géré</span>}
              {p.risk && <div style={{ color: p.risk === 'high' ? 'var(--danger)' : 'var(--warn)', fontSize: 12 }}>{p.riskReason}</div>}</td>
            <td className="mono">{p.process ?? '—'}{p.pid ? ` (${p.pid})` : ''}</td>
            <td className="mono" style={{ color: 'var(--muted)', maxWidth: 240, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={p.addresses.join(', ')}>{p.addresses.join(', ')}</td>
          </tr>
        ))}</tbody>
      </table>
      <p className="sub" style={{ color: 'var(--muted)', padding: '8px 12px 0' }}>
        Liste en lecture seule : le panel ne modifie pas le pare-feu du système. Sans droits root, le nom du processus de certains services peut rester masqué.
      </p>
    </div>
  );
}

function RuleForm({ siteId, onAdded }: { siteId: number | null; onAdded: () => void }) {
  const [cidr, setCidr] = useState('');
  const [action, setAction] = useState<'allow' | 'deny'>('deny');
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setError('');
    try { await api('/security/ip-rules', 'POST', { site_id: siteId, action, cidr, note }); setCidr(''); setNote(''); onAdded(); }
    catch (err) { setError((err as Error).message); }
  };
  return (
    <form onSubmit={submit} style={{ marginBottom: 12 }}>
      <div className="row" style={{ alignItems: 'end' }}>
        {siteId !== null && (
          <label className="field" style={{ maxWidth: 190 }}><span>Action</span>
            <select value={action} onChange={(e) => setAction(e.target.value as 'allow' | 'deny')}>
              <option value="deny">Bloquer</option><option value="allow">Autoriser (liste blanche)</option>
            </select></label>
        )}
        <label className="field"><span>IP ou CIDR (IPv4 / IPv6)</span><input value={cidr} onChange={(e) => setCidr(e.target.value)} placeholder="203.0.113.0/24" required /></label>
        <label className="field"><span>Note</span><input value={note} onChange={(e) => setNote(e.target.value)} maxLength={100} /></label>
        <button className="btn primary" style={{ marginBottom: 12, flex: '0 0 auto' }}>Ajouter</button>
      </div>
      {error && <div className="error">{error}</div>}
    </form>
  );
}

function RuleTable({ rules, onChange }: { rules: Rule[]; onChange: () => void }) {
  const [error, setError] = useState('');
  const remove = async (r: Rule) => {
    try { await api(`/security/ip-rules/${r.id}`, 'DELETE'); onChange(); } catch (e) { setError((e as Error).message); }
  };
  if (rules.length === 0) return <div className="empty">Aucune règle.</div>;
  return (
    <>
      {error && <div className="error">{error}</div>}
      <table>
        <thead><tr><th>Action</th><th>Adresse</th><th>Note</th><th /></tr></thead>
        <tbody>{rules.map((r) => (
          <tr key={r.id}>
            <td><span className={`badge ${r.action === 'allow' ? 'ok' : 'danger'}`}>{r.action === 'allow' ? 'Autoriser' : 'Bloquer'}</span></td>
            <td className="mono">{r.cidr}</td><td>{r.note}</td>
            <td style={{ textAlign: 'right' }}><button className="btn sm danger" onClick={() => remove(r)}>Supprimer</button></td>
          </tr>
        ))}</tbody>
      </table>
    </>
  );
}

function IpRules() {
  const [rules, setRules] = useState<Rule[]>([]);
  const [bans, setBans] = useState<Ban[]>([]);
  const load = () => {
    api<Rule[]>('/security/ip-rules').then(setRules).catch(() => {});
    api<Ban[]>('/security/bans').then(setBans).catch(() => {});
  };
  useEffect(load, []);
  const unban = async (ip: string) => { await api(`/security/bans/${encodeURIComponent(ip)}`, 'DELETE'); load(); };
  return (
    <>
      <div className="card" style={{ marginBottom: 16 }}>
        <h2 style={{ marginBottom: 4 }}>Liste de blocage globale</h2>
        <p className="sub" style={{ color: 'var(--muted)', marginTop: 0 }}>Appliquée à tous les sites (nginx), au panel et au FTP. Une règle qui bloquerait votre propre adresse est refusée.</p>
        <RuleForm siteId={null} onAdded={load} />
        <RuleTable rules={rules} onChange={load} />
      </div>
      <div className="card">
        <h2 style={{ marginBottom: 4 }}>Bannissements automatiques</h2>
        <p className="sub" style={{ color: 'var(--muted)', marginTop: 0 }}>20 échecs de connexion en 15 min (panel ou FTP) = 1 h de blocage. Les adresses locales ne sont jamais bannies. Liste conservée en mémoire (perdue au redémarrage).</p>
        {bans.length === 0 ? <div className="empty">Aucune IP bannie.</div> : (
          <table>
            <thead><tr><th>IP</th><th>Motif</th><th>Jusqu’à</th><th /></tr></thead>
            <tbody>{bans.map((b) => (
              <tr key={b.ip}><td className="mono">{b.ip}</td><td>{b.reason}</td><td>{new Date(b.until).toLocaleTimeString()}</td>
                <td style={{ textAlign: 'right' }}><button className="btn sm" onClick={() => unban(b.ip)}>Débannir</button></td></tr>
            ))}</tbody>
          </table>
        )}
      </div>
    </>
  );
}

function Waf() {
  const [info, setInfo] = useState<WafInfo | null>(null);
  const [events, setEvents] = useState<{ events: WafEvent[]; note: string | null } | null>(null);
  const [error, setError] = useState('');
  const load = () => {
    api<WafInfo>('/security/waf').then(setInfo).catch((e) => setError(e.message));
    api<{ events: WafEvent[]; note: string | null }>('/security/waf/events').then(setEvents).catch(() => {});
  };
  useEffect(load, []);

  const toggle = async (id: string, on: boolean) => {
    if (!info) return;
    setError('');
    const next = info.categories.filter((c) => (c.id === id ? on : c.enabled)).map((c) => c.id);
    try { await api('/security/waf', 'PUT', { categories: next }); load(); } catch (e) { setError((e as Error).message); }
  };
  const setSite = async (id: number, body: Record<string, unknown>) => {
    setError('');
    try { await api(`/sites/${id}`, 'PATCH', body); load(); } catch (e) { setError((e as Error).message); }
  };
  if (!info) return <div className="card empty">Chargement…</div>;

  return (
    <>
      {!info.active && <div className="notice">Mode développement : la configuration nginx est générée mais pas rechargée, le WAF n’est pas actif.</div>}
      {error && <div className="error">{error}</div>}
      <div className="card" style={{ marginBottom: 16 }}>
        <h2 style={{ marginBottom: 4 }}>Règles d’inspection</h2>
        <p className="sub" style={{ color: 'var(--muted)', marginTop: 0 }}>
          WAF léger exécuté par nginx : il inspecte l’URL, l’User-Agent et la méthode HTTP. <strong>Le corps des requêtes (POST) n’est pas inspecté</strong> : ce n’est pas un remplacement de ModSecurity. Commencez par « Détection seule ».
        </p>
        <table>
          <tbody>{info.categories.map((c) => (
            <tr key={c.id}>
              <td style={{ width: 40 }}><input type="checkbox" checked={c.enabled} onChange={(e) => toggle(c.id, e.target.checked)} /></td>
              <td><strong>{c.label}</strong><div style={{ color: 'var(--muted)', fontSize: 12.5 }}>{c.description}</div></td>
            </tr>
          ))}</tbody>
        </table>
      </div>

      <div className="card" style={{ marginBottom: 16 }}>
        <h2 style={{ marginBottom: 8 }}>Protection par site</h2>
        {info.sites.length === 0 ? <div className="empty">Aucun site.</div> : (
          <table>
            <thead><tr><th>Site</th><th>Mode WAF</th><th>Limite de requêtes / IP</th></tr></thead>
            <tbody>{info.sites.map((s) => (
              <tr key={s.id}>
                <td><strong>{s.domain}</strong><div style={{ color: 'var(--muted)' }}>{s.owner}</div></td>
                <td><select value={s.waf_mode} onChange={(e) => setSite(s.id, { waf_mode: e.target.value })}>
                  {(Object.keys(MODE_LABEL) as (keyof typeof MODE_LABEL)[]).map((m) => <option key={m} value={m}>{MODE_LABEL[m]}</option>)}</select></td>
                <td><select value={s.rate_limit} onChange={(e) => setSite(s.id, { rate_limit: Number(e.target.value) })}>
                  <option value={0}>Illimitée</option>{[2, 5, 10, 20, 50, 100].map((n) => <option key={n} value={n}>{n} req/s</option>)}</select></td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </div>

      <div className="card">
        <div className="actions" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
          <h2>Derniers événements</h2><button className="btn sm" onClick={load}>↻ Actualiser</button>
        </div>
        {events?.note && <div className="empty">{events.note}<div className="mono" style={{ marginTop: 4 }}>{info.logPath}</div></div>}
        {events && events.events.length > 0 && (
          <table>
            <thead><tr><th>Date</th><th>IP</th><th>Requête</th><th>Catégories</th></tr></thead>
            <tbody>{events.events.map((e, i) => (
              <tr key={i}><td className="mono">{new Date(e.time).toLocaleString()}</td><td className="mono">{e.ip}</td>
                <td className="mono" style={{ maxWidth: 360, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={`${e.request}\n${e.ua}`}>{e.request}</td>
                <td>{e.categories.map((c) => <span key={c} className="badge danger" style={{ marginRight: 4 }}>{c}</span>)}</td></tr>
            ))}</tbody>
          </table>
        )}
      </div>
    </>
  );
}

/** Onglet « Sécurité » d'un site : WAF, limite de débit et règles IP propres au site. */
export function SiteSecurity({ site, onChanged }: { site: SiteView & { waf_mode?: string; rate_limit?: number }; onChanged: (s: SiteView) => void }) {
  const [rules, setRules] = useState<Rule[]>([]);
  const [error, setError] = useState('');
  const load = () => api<Rule[]>(`/security/ip-rules?site_id=${site.id}`).then(setRules).catch(() => {});
  useEffect(() => { void load(); }, [site.id]);
  const patch = async (body: Record<string, unknown>) => {
    setError('');
    try { onChanged(await api<SiteView>(`/sites/${site.id}`, 'PATCH', body)); } catch (e) { setError((e as Error).message); }
  };
  const hasAllow = rules.some((r) => r.action === 'allow');
  return (
    <div className="grid cols-2">
      <div className="card">
        <h2 style={{ marginBottom: 12 }}>WAF et limitation de débit</h2>
        <label className="field"><span>Mode WAF</span>
          <select value={site.waf_mode ?? 'off'} onChange={(e) => patch({ waf_mode: e.target.value })}>
            {(Object.keys(MODE_LABEL) as (keyof typeof MODE_LABEL)[]).map((m) => <option key={m} value={m}>{MODE_LABEL[m]}</option>)}
          </select></label>
        <label className="field"><span>Requêtes maximum par seconde et par IP</span>
          <select value={site.rate_limit ?? 0} onChange={(e) => patch({ rate_limit: Number(e.target.value) })}>
            <option value={0}>Illimitée</option>{[2, 5, 10, 20, 50, 100].map((n) => <option key={n} value={n}>{n} req/s</option>)}
          </select></label>
        <p className="sub" style={{ color: 'var(--muted)' }}>Les catégories inspectées se règlent dans Sécurité › WAF (administrateur). Au-delà de la limite : réponse 429.</p>
        {error && <div className="error">{error}</div>}
      </div>
      <div className="card">
        <h2 style={{ marginBottom: 4 }}>Règles IP du site</h2>
        <p className="sub" style={{ color: 'var(--muted)', marginTop: 0 }}>
          {hasAllow ? '⚠ Liste blanche active : seules les adresses autorisées peuvent accéder au site (y compris les validations Let’s Encrypt).' : 'Bloquez des adresses, ou ajoutez une règle « Autoriser » pour restreindre l’accès à une liste blanche.'}
        </p>
        <RuleForm siteId={site.id} onAdded={load} />
        <RuleTable rules={rules} onChange={load} />
      </div>
    </div>
  );
}
