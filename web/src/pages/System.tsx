import { Fragment, useEffect, useRef, useState } from 'react';
import { api } from '../api';

interface Job { id: string; state: 'running' | 'done' | 'failed'; code?: number; command: string; log: string; note?: string | null }
interface Status { available: boolean; components: Record<string, boolean> }
interface Ext { name: string; installed: boolean; available: boolean }
interface PhpVer { minor: string; installed: boolean; version: string | null; candidate: string | null; upgradable: boolean; managed: boolean; sites: number; extensions: Ext[] }
interface PhpData { versions: PhpVer[]; os: { id: string; codename: string }; repo: { supported: boolean; added: boolean; publishes: boolean; url: string } }
interface FwRule { n: number; target: string; from: string | null }
interface Firewall { installed: boolean; active: boolean; defaultIncoming: string | null; rules: FwRule[]; pending: { deadline: number } | null }
interface Ssh { ports: number[]; socketActivated: boolean; firewallActive: boolean; pending: { newPort: number; oldPorts: number[]; deadline: number } | null }

type Tab = 'servers' | 'php' | 'firewall' | 'ssh' | 'panel' | 'cloudflare';

const COMPONENTS: { key: string; title: string; text: string }[] = [
  { key: 'mariadb', title: 'MariaDB', text: 'Serveur de bases MySQL. Un compte « panel » est créé et ajouté à la page Bases de données.' },
  { key: 'postgresql', title: 'PostgreSQL', text: 'Serveur de bases PostgreSQL. Un rôle « panel » est créé et ajouté à la page Bases de données.' },
  { key: 'mail', title: 'Serveur mail', text: 'Postfix + Dovecot + OpenDKIM, configurés pour la page Serveurs mail.' },
  { key: 'ufw', title: 'Pare-feu (ufw)', text: 'Nécessaire à l’onglet Pare-feu.' },
  { key: 'certbot', title: 'Certbot', text: 'Certificats Let’s Encrypt.' },
  { key: 'buildtools', title: 'Outils de compilation PHP', text: 'Compilateur, static-php-cli et toolchain : pour compiler PHP depuis les sources (Versions PHP / Node → Compiler). Environ 1 Go de disque.' },
  { key: 'git', title: 'Git', text: 'Nécessaire au déploiement depuis un dépôt Git (onglet Déploiement d’un site).' },
];

const countdown = (deadline: number) => {
  const s = Math.max(0, Math.round((deadline - Date.now()) / 1000));
  return `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`;
};

export default function System() {
  const [tab, setTab] = useState<Tab>('servers');
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState('');
  const [jobId, setJobId] = useState<string | null>(null);
  const [job, setJob] = useState<Job | null>(null);
  const [, tick] = useState(0);
  const logRef = useRef<HTMLPreElement>(null);

  const loadStatus = () => api<Status>('/sys/status').then(setStatus).catch((e) => setError(e.message));
  useEffect(() => { void loadStatus(); const t = setInterval(() => tick((n) => n + 1), 1000); return () => clearInterval(t); }, []);

  // Suivi de la tâche en cours.
  const [refreshKey, setRefreshKey] = useState(0);
  useEffect(() => {
    if (!jobId) return;
    let stop = false;
    const poll = async () => {
      try {
        const j = await api<Job>(`/sys/jobs/${jobId}`);
        if (stop) return;
        setJob(j);
        if (j.state === 'running') setTimeout(poll, 1500);
        else { void loadStatus(); setRefreshKey((k) => k + 1); }
      } catch (e) { if (!stop) setError((e as Error).message); }
    };
    void poll();
    return () => { stop = true; };
  }, [jobId]);
  useEffect(() => { if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight; }, [job?.log]);

  const startJob = async (path: string, body?: unknown) => {
    setError(''); setJob(null);
    try { setJobId((await api<{ job: string }>(path, 'POST', body)).job); } catch (e) { setError((e as Error).message); }
  };
  const running = job?.state === 'running';

  if (status && !status.available) {
    return <><div className="topbar"><div><h1>Système</h1></div></div>
      <div className="notice">L’assistant root du module Système n’est pas installé. Réexécutez <code>install.sh</code> (ou <code>farboundpanel update</code>) pour l’activer.</div></>;
  }

  return (
    <>
      <div className="topbar"><div><h1>Système</h1><div className="sub">Installation de services, versions PHP et extensions, pare-feu, port SSH</div></div></div>
      {error && <div className="error">{error}</div>}

      {job && (
        <div className="card" style={{ marginBottom: 16 }}>
          <div className="actions" style={{ justifyContent: 'space-between' }}>
            <strong className="mono">{job.command}</strong>
            <span className={`badge ${job.state === 'done' ? 'ok' : job.state === 'failed' ? 'danger' : ''}`}>
              {job.state === 'running' ? 'En cours…' : job.state === 'done' ? 'Terminé' : `Échec (code ${job.code})`}
            </span>
          </div>
          {job.note && <div className="notice" style={{ marginTop: 10 }}>{job.note}</div>}
          <pre ref={logRef} className="console" style={{ height: 220, marginTop: 10 }}>{job.log || 'Démarrage…'}</pre>
        </div>
      )}

      <div className="tabs">
        {(['servers', 'php', 'firewall', 'ssh', 'panel', 'cloudflare'] as Tab[]).map((t) => (
          <button key={t} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>
            {{ servers: 'Serveurs', php: 'PHP', firewall: 'Pare-feu', ssh: 'SSH', panel: 'Port du panel', cloudflare: 'Cloudflare' }[t]}
          </button>
        ))}
      </div>

      {tab === 'servers' && <Servers status={status} running={running} start={startJob} />}
      {tab === 'php' && <Php key={refreshKey} running={running} start={startJob} setError={setError} />}
      {tab === 'firewall' && <FirewallTab key={refreshKey} setError={setError} installed={status?.components.ufw ?? false} />}
      {tab === 'ssh' && <SshTab setError={setError} />}
      {tab === 'panel' && <PanelPortTab setError={setError} />}
      {tab === 'cloudflare' && <CloudflareTab setError={setError} />}
    </>
  );
}

function CloudflareTab({ setError }: { setError: (e: string) => void }) {
  type CfS = { configured: boolean; zones: string[]; options: { autoHttps: boolean; autoDns: boolean; proxied: boolean } };
  const [cf, setCf] = useState<CfS | null>(null);
  const [bulk, setBulk] = useState('');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { api<CfS>('/sys/cloudflare').then(setCf).catch((e) => setError(e.message)); }, [setError]);
  const save = async () => {
    setBusy(true); setError('');
    try { setCf(await api('/sys/cloudflare', 'PUT', { token })); setToken(''); } catch (e) { setError((e as Error).message); }
    setBusy(false);
  };
  return (
    <div className="card">
      <div className="actions" style={{ justifyContent: 'space-between' }}>
        <h2>Cloudflare</h2>
        <span className={`badge ${cf?.configured ? 'ok' : ''}`}>{cf?.configured ? 'Jeton enregistré' : 'Non configuré'}</span>
      </div>
      <p className="sub" style={{ color: 'var(--muted)', margin: '8px 0 12px' }}>
        Sert à obtenir les certificats HTTPS de vos sites par validation DNS (aucun port à ouvrir, fonctionne même si le domaine pointe encore ailleurs).
        Le jeton est transmis à l’assistant root par l’entrée standard et stocké en lecture réservée à root ; le panel ne le conserve pas.
      </p>
      {cf?.configured && <p>Zones accessibles : {cf.zones.map((z) => <span key={z} className="badge ok mono" style={{ marginRight: 6 }}>{z}</span>)}</p>}
      <ol style={{ color: 'var(--muted)', margin: '8px 0 12px 20px' }}>
        <li>Cloudflare → Mon profil → Jetons d’API → <strong>Créer un jeton</strong> → « Modifier le DNS de la zone » (modèle).</li>
        <li>Permissions : <strong>Zone → DNS → Modifier</strong> et <strong>Zone → Zone → Lire</strong>. Ressources de zone : votre domaine.</li>
        <li>Collez le jeton ci-dessous (il n’est affiché qu’une fois par Cloudflare).</li>
      </ol>
      {cf?.configured && (
        <div className="card" style={{ marginBottom: 14, padding: 12 }}>
          <strong>Automatisation à la création d’un site</strong>
          {([['autoHttps', 'Demander le certificat HTTPS automatiquement'], ['autoDns', 'Créer l’enregistrement DNS (A) dans Cloudflare — sans jamais écraser un enregistrement existant'], ['proxied', 'Enregistrements proxifiés (nuage orange)']] as const).map(([k, label]) => (
            <label key={k} className="check" style={{ margin: '8px 0 0' }}>
              <input type="checkbox" checked={cf.options[k]} onChange={async (e) => { try { setCf(await api<CfS>('/sys/cloudflare/options', 'PUT', { ...cf.options, [k]: e.target.checked })); } catch (er) { setError((er as Error).message); } }} />{label}
            </label>
          ))}
          <div className="actions" style={{ marginTop: 10 }}>
            <button className="btn sm" onClick={async () => { try { const r = await api<{ queued: string[]; skipped: string[] }>('/sys/cloudflare/enable-all', 'POST'); setBulk(`${r.queued.length} certificat(s) en file : ${r.queued.join(', ') || '—'}${r.skipped.length ? ` · ignorés (hors zone) : ${r.skipped.join(', ')}` : ''}`); } catch (er) { setError((er as Error).message); } }}>Activer le HTTPS sur tous les sites</button>
            {bulk && <span className="sub" style={{ color: 'var(--ok)' }}>{bulk}</span>}
          </div>
        </div>
      )}
      <label className="field"><span>Jeton d’API Cloudflare</span>
        <input type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} placeholder={cf?.configured ? 'Remplacer le jeton…' : 'Collez le jeton'} /></label>
      <div className="actions">
        <button className="btn primary" disabled={busy || token.length < 20} onClick={save}>{busy ? 'Vérification…' : 'Vérifier et enregistrer'}</button>
        {cf?.configured && <button className="btn danger" disabled={busy} onClick={async () => { try { setCf(await api('/sys/cloudflare', 'DELETE')); } catch (e) { setError((e as Error).message); } }}>Supprimer le jeton</button>}
      </div>
    </div>
  );
}

function Servers({ status, running, start }: { status: Status | null; running: boolean; start: (p: string, b?: unknown) => void }) {
  const [host, setHost] = useState('');
  return (
    <div className="grid cols-2">
      {COMPONENTS.map((c) => {
        const done = status?.components[c.key];
        return (
          <div key={c.key} className="card">
            <div className="actions" style={{ justifyContent: 'space-between' }}>
              <h2>{c.title}</h2>
              <span className={`badge ${done ? 'ok' : ''}`}>{done ? 'Installé' : 'Non installé'}</span>
            </div>
            <p className="sub" style={{ color: 'var(--muted)', margin: '8px 0 12px' }}>{c.text}</p>
            {c.key === 'mail' && !done && (
              <label className="field"><span>Nom d’hôte du serveur mail</span>
                <input value={host} placeholder="mail.exemple.com" onChange={(e) => setHost(e.target.value)} /></label>
            )}
            <button className="btn primary" disabled={running || !!done || (c.key === 'mail' && !host)}
              onClick={() => start('/sys/install', { component: c.key, hostname: c.key === 'mail' ? host : undefined })}>
              {done ? 'Déjà installé' : 'Installer'}
            </button>
          </div>
        );
      })}
    </div>
  );
}

function Php({ running, start, setError }: { running: boolean; start: (p: string, b?: unknown) => void; setError: (e: string) => void }) {
  const [data, setData] = useState<PhpData | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => { api<PhpData>('/sys/php').then(setData).catch((e) => setError(e.message)); }, [setError]);
  if (!data) return <div className="empty">Chargement…</div>;
  const { repo, os } = data;
  return (
    <>
      <div className="card" style={{ marginBottom: 16 }}>
        <h2>Source des paquets PHP</h2>
        {repo.added ? <p className="sub" style={{ color: 'var(--ok)' }}>Dépôt Ondřej Surý actif : dernières versions de PHP (clé vérifiée par empreinte).</p>
          : repo.supported && repo.publishes ? (
            <>
              <p className="sub" style={{ color: 'var(--muted)', margin: '8px 0 12px' }}>Le dépôt Ondřej Surý propose plusieurs versions de PHP en parallèle pour {os.id} {os.codename}.</p>
              <button className="btn primary" disabled={running} onClick={() => start('/sys/php/repo')}>Ajouter le dépôt Ondřej Surý</button>
            </>
          ) : (
            <p className="notice" style={{ marginTop: 10 }}>
              Le dépôt Ondřej Surý ne publie pas de paquets pour {os.id || 'cette distribution'} {os.codename}. Seules les versions fournies par la distribution sont proposées ci-dessous
              (les builds statiques de l’onglet « Versions PHP / Node » restent disponibles pour d’autres versions).
            </p>
          )}
      </div>

      {data.versions.length === 0 ? <div className="card"><div className="empty">Aucune version de PHP disponible dans les dépôts.</div></div> : (
        <div className="card">
          <table>
            <thead><tr><th>Version</th><th>Paquet</th><th>Sites</th><th>État</th><th /></tr></thead>
            <tbody>{data.versions.map((v) => (
              <Fragment key={v.minor}>
                <tr>
                  <td><strong className="mono">PHP {v.minor}</strong></td>
                  <td className="mono">{v.version ?? v.candidate}</td>
                  <td>{v.sites}</td>
                  <td>{v.installed ? (v.upgradable ? <span className="badge" style={{ color: 'var(--warn)' }}>{v.candidate} disponible</span> : <span className="badge ok">Installé</span>) : <span className="badge">Non installé</span>}</td>
                  <td><div className="actions" style={{ justifyContent: 'flex-end' }}>
                    {!v.installed && <button className="btn sm primary" disabled={running} onClick={() => start('/sys/php/install', { version: v.minor })}>Installer</button>}
                    {v.upgradable && <button className="btn sm primary" disabled={running} onClick={() => start('/sys/php/upgrade', { version: v.minor })}>Mettre à jour</button>}
                    {v.installed && <button className="btn sm" onClick={() => setOpen(open === v.minor ? null : v.minor)}>Extensions</button>}
                    {v.installed && <button className="btn sm danger" disabled={running || v.sites > 0} title={v.sites > 0 ? 'Utilisée par des sites' : ''}
                      onClick={() => confirm(`Désinstaller PHP ${v.minor} ?`) && start('/sys/php/uninstall', { version: v.minor })}>Désinstaller</button>}
                  </div></td>
                </tr>
                {open === v.minor && (
                  <tr><td colSpan={5}>
                    <div className="grid cols-4">{v.extensions.filter((e) => e.available).map((e) => (
                      <label key={e.name} className="check" style={{ marginBottom: 4 }}>
                        <input type="checkbox" checked={e.installed} disabled={running}
                          onChange={() => start('/sys/php/extension', { version: v.minor, action: e.installed ? 'remove' : 'add', name: e.name })} />
                        <span className="mono">{e.name}</span>
                      </label>
                    ))}</div>
                    <p className="sub" style={{ color: 'var(--muted)' }}>Cocher installe le paquet <code>php{v.minor}-extension</code> puis relance php{v.minor}-fpm. Les extensions absentes de la liste ne sont pas dans les dépôts configurés.</p>
                  </td></tr>
                )}
              </Fragment>
            ))}</tbody>
          </table>
          <p className="sub" style={{ color: 'var(--muted)', padding: '8px 12px 0' }}>Après installation, la version apparaît dans la création de site PHP. Les sites utilisent un pool PHP-FPM dédié « farboundpanel » (même utilisateur que le panel).</p>
        </div>
      )}
    </>
  );
}

const PRESETS = [
  { label: 'HTTP (80)', target: '80/tcp' }, { label: 'HTTPS (443)', target: '443/tcp' }, { label: 'Panel (8443)', target: '8443/tcp' },
  { label: 'FTP (21)', target: '21/tcp' }, { label: 'FTP passif (40000-40100)', target: '40000:40100/tcp' },
  { label: 'SMTP (25)', target: '25/tcp' }, { label: 'Soumission (587)', target: '587/tcp' }, { label: 'IMAPS (993)', target: '993/tcp' },
];

function FirewallTab({ setError, installed }: { setError: (e: string) => void; installed: boolean }) {
  const [fw, setFw] = useState<Firewall | null>(null);
  const [sel, setSel] = useState<Set<string>>(new Set(['80/tcp', '443/tcp', '8443/tcp']));
  const [port, setPort] = useState('');
  const [proto, setProto] = useState('tcp');
  const [from, setFrom] = useState('');
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 1000); return () => clearInterval(t); }, []);
  const call = async (path: string, method = 'POST', body?: unknown) => {
    setError('');
    try { setFw(await api<Firewall>(path, method, body)); } catch (e) { setError((e as Error).message); }
  };
  useEffect(() => { void call('/sys/firewall', 'GET'); /* eslint-disable-next-line */ }, []);
  if (!installed && fw && !fw.installed) return <div className="card"><div className="empty">ufw n’est pas installé. Installez-le dans l’onglet « Serveurs ».</div></div>;
  if (!fw) return <div className="empty">Chargement…</div>;
  const toggle = (t: string) => setSel((s) => { const n = new Set(s); if (n.has(t)) n.delete(t); else n.add(t); return n; });
  return (
    <>
      {fw.pending && (
        <div className="notice">
          Pare-feu activé il y a peu : si vous voyez cette page, vous avez gardé l’accès. <strong>Confirmez</strong> sous {countdown(fw.pending.deadline)}, sinon il sera désactivé automatiquement.
          <div className="actions" style={{ marginTop: 8 }}><button className="btn primary sm" onClick={() => call('/sys/firewall/confirm')}>Confirmer, tout va bien</button></div>
        </div>
      )}
      <div className="card" style={{ marginBottom: 16 }}>
        <div className="actions" style={{ justifyContent: 'space-between' }}>
          <h2>Pare-feu</h2>
          <span className={`badge ${fw.active ? 'ok' : ''}`}>{fw.active ? 'Actif' : 'Inactif'}</span>
        </div>
        {!fw.active ? (
          <>
            <p className="sub" style={{ color: 'var(--muted)', margin: '8px 0' }}>Tout le trafic entrant sera bloqué sauf SSH (toujours autorisé automatiquement) et les ports cochés. Un retour automatique désactive le pare-feu si vous ne confirmez pas sous 5 minutes.</p>
            <div className="grid cols-4" style={{ marginBottom: 12 }}>{PRESETS.map((p) => (
              <label key={p.target} className="check" style={{ marginBottom: 2 }}><input type="checkbox" checked={sel.has(p.target)} onChange={() => toggle(p.target)} />{p.label}</label>
            ))}</div>
            <button className="btn primary" onClick={() => confirm('Activer le pare-feu ?') && call('/sys/firewall/enable', 'POST', { targets: [...sel] })}>Activer le pare-feu</button>
          </>
        ) : (
          <div className="actions" style={{ marginTop: 8 }}><button className="btn danger" onClick={() => call('/sys/firewall/disable')}>Désactiver</button></div>
        )}
      </div>
      <div className="card">
        <h2 style={{ marginBottom: 8 }}>Règles d’autorisation</h2>
        <table>
          <thead><tr><th>Port</th><th>Depuis</th><th /></tr></thead>
          <tbody>
            {fw.rules.map((r) => (
              <tr key={`${r.target}-${r.from}`}>
                <td className="mono">{r.target}</td><td>{r.from ?? 'Partout'}</td>
                <td><div className="actions" style={{ justifyContent: 'flex-end' }}>
                  <button className="btn sm danger" onClick={() => call('/sys/firewall/rules', 'DELETE', { target: r.target, from: r.from ?? undefined })}>Supprimer</button>
                </div></td>
              </tr>
            ))}
            {fw.rules.length === 0 && <tr><td colSpan={3} className="empty">Aucune règle.</td></tr>}
          </tbody>
        </table>
        <div className="row" style={{ marginTop: 14, alignItems: 'end' }}>
          <label className="field"><span>Port ou plage (ex. 8080 ou 40000:40100)</span><input value={port} onChange={(e) => setPort(e.target.value)} /></label>
          <label className="field"><span>Protocole</span><select value={proto} onChange={(e) => setProto(e.target.value)}><option>tcp</option><option>udp</option></select></label>
          <label className="field"><span>Depuis (IP/CIDR, facultatif)</span><input value={from} onChange={(e) => setFrom(e.target.value)} /></label>
          <button className="btn primary" style={{ flex: 'none', marginBottom: 12 }} disabled={!port}
            onClick={async () => { await call('/sys/firewall/rules', 'POST', { target: `${port}/${proto}`, from: from || undefined }); setPort(''); setFrom(''); }}>Ajouter</button>
        </div>
      </div>
    </>
  );
}

interface PanelInfo { mode: 'selfsigned' | 'domain'; ports: number[]; firewallActive: boolean; pending: { newPort: number; oldPort: number; deadline: number } | null }
function PanelPortTab({ setError }: { setError: (e: string) => void }) {
  const [p, setP] = useState<PanelInfo | null>(null);
  const [port, setPort] = useState('');
  const [busy, setBusy] = useState(false);
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 1000); return () => clearInterval(t); }, []);
  const call = async (path: string, method = 'POST', body?: unknown) => { setError(''); setBusy(true); try { setP(await api<PanelInfo>(path, method, body)); } catch (e) { setError((e as Error).message); } setBusy(false); };
  useEffect(() => { void call('/sys/panel', 'GET'); /* eslint-disable-next-line */ }, []);
  if (!p) return <div className="empty">Chargement…</div>;
  const host = location.hostname;
  const random = () => setPort(String(20000 + Math.floor(Math.random() * 40000)));
  return (
    <>
      {p.pending && (
        <div className="notice">
          <strong>Le panel écoute maintenant aussi sur le port {p.pending.newPort}</strong> (l’ancien port {p.pending.oldPort} reste ouvert).
          Ouvrez-le dans un <em>nouvel onglet</em> : <a href={`https://${host}:${p.pending.newPort}/`} target="_blank" rel="noopener noreferrer"><code>https://{host}:{p.pending.newPort}/</code></a>.
          Si la page s’affiche et que vous restez connecté, confirmez sous {countdown(p.pending.deadline)} ; sinon le retour à l’ancien port est automatique.
          <div className="actions" style={{ marginTop: 8 }}>
            <button className="btn primary sm" disabled={busy} onClick={() => confirm(`Ne garder que le port ${p.pending!.newPort} ? L’adresse du panel changera.`) && call('/sys/panel/confirm')}>Ça marche : ne garder que le port {p.pending.newPort}</button>
            <button className="btn sm" disabled={busy} onClick={() => call('/sys/panel/revert')}>Annuler</button>
          </div>
        </div>
      )}
      <div className="card">
        <h2>Port du panel</h2>
        <p style={{ margin: '8px 0' }}>Adresse actuelle : <span className="badge ok mono">https://{host}{location.port ? `:${location.port}` : ''}/</span></p>
        {p.mode === 'domain' ? (
          <p className="sub" style={{ color: 'var(--muted)' }}>Le panel est publié sur votre nom de domaine en HTTPS (port 443), comme vos sites : il n’a pas de port à changer. Pour un port personnalisé, utilisez l’accès par IP (réinstallation avec <span className="mono">--panel-port</span> et sans domaine).</p>
        ) : !p.pending && (
          <>
            <p className="sub" style={{ color: 'var(--muted)', marginBottom: 12 }}>
              Utiliser un port peu courant que 8443 évite une partie des scans automatiques. Le changement se fait en deux temps : le nouveau port est ajouté <em>à côté</em> de l’ancien, vous l’ouvrez pour vérifier, puis vous confirmez. Sans confirmation sous 10 minutes, tout revient en arrière.
              {p.firewallActive ? ' Le nouveau port est ouvert automatiquement dans le pare-feu.' : ''} Si votre hébergeur a un pare-feu externe, ouvrez-y le nouveau port avant de tester.
            </p>
            <div className="row" style={{ alignItems: 'end', maxWidth: 560 }}>
              <label className="field"><span>Nouveau port (1024–65535)</span><input value={port} inputMode="numeric" onChange={(e) => setPort(e.target.value.replace(/\D/g, ''))} placeholder={String(p.ports[0] ?? 8443)} /></label>
              <button className="btn" style={{ flex: 'none', marginBottom: 12 }} onClick={random}>🎲 Au hasard</button>
              <button className="btn primary" style={{ flex: 'none', marginBottom: 12 }} disabled={busy || !port} onClick={() => confirm(`Ajouter le port ${port} pour le panel ?`) && call('/sys/panel/port', 'POST', { port: Number(port) })}>Changer</button>
            </div>
          </>
        )}
      </div>
    </>
  );
}

function SshTab({ setError }: { setError: (e: string) => void }) {
  const [ssh, setSsh] = useState<Ssh | null>(null);
  const [port, setPort] = useState('');
  const [busy, setBusy] = useState(false);
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 1000); return () => clearInterval(t); }, []);
  const call = async (path: string, method = 'POST', body?: unknown) => {
    setError(''); setBusy(true);
    try { setSsh(await api<Ssh>(path, method, body)); } catch (e) { setError((e as Error).message); }
    setBusy(false);
  };
  useEffect(() => { void call('/sys/ssh', 'GET'); /* eslint-disable-next-line */ }, []);
  if (!ssh) return <div className="empty">Chargement…</div>;
  return (
    <>
      {ssh.pending && (
        <div className="notice">
          <strong>Port {ssh.pending.newPort} ajouté</strong> (l’ancien port {ssh.pending.oldPorts.join(', ')} reste ouvert). Ouvrez un NOUVEAU terminal et testez :
          <pre className="mono" style={{ margin: '6px 0' }}>ssh -p {ssh.pending.newPort} utilisateur@votre-serveur</pre>
          Si la connexion fonctionne, confirmez sous {countdown(ssh.pending.deadline)} ; sinon le retour à l’ancien port est automatique.
          <div className="actions" style={{ marginTop: 8 }}>
            <button className="btn primary sm" disabled={busy} onClick={() => call('/sys/ssh/confirm')}>Ça marche : ne garder que le port {ssh.pending.newPort}</button>
            <button className="btn sm" disabled={busy} onClick={() => call('/sys/ssh/revert')}>Annuler</button>
          </div>
        </div>
      )}
      <div className="card">
        <h2>Port SSH</h2>
        <p style={{ margin: '8px 0' }}>Port(s) actuel(s) : {ssh.ports.map((p) => <span key={p} className="badge ok mono" style={{ marginRight: 6 }}>{p}</span>)}
          <span className="sub" style={{ color: 'var(--muted)' }}> · {ssh.socketActivated ? 'activation par socket systemd' : 'sshd classique'} · pare-feu {ssh.firewallActive ? 'actif' : 'inactif'}</span></p>
        {!ssh.pending && (
          <>
            <p className="sub" style={{ color: 'var(--muted)', marginBottom: 12 }}>
              Le changement se fait en deux temps : le nouveau port est ajouté <em>à côté</em> de l’ancien, vous le testez, puis vous confirmez. Sans confirmation sous 10 minutes, tout revient en arrière automatiquement.
              Si le pare-feu est actif, le nouveau port y est ouvert. Si votre hébergeur a un pare-feu externe, ouvrez-y aussi le nouveau port avant de tester.
            </p>
            <div className="row" style={{ alignItems: 'end', maxWidth: 420 }}>
              <label className="field"><span>Nouveau port (22 ou 1024–65535)</span><input value={port} inputMode="numeric" onChange={(e) => setPort(e.target.value.replace(/\D/g, ''))} /></label>
              <button className="btn primary" style={{ flex: 'none', marginBottom: 12 }} disabled={busy || !port}
                onClick={() => confirm(`Ajouter le port SSH ${port} ?`) && call('/sys/ssh/port', 'POST', { port: Number(port) })}>Ajouter</button>
            </div>
          </>
        )}
      </div>
      <SshKeys setError={setError} />
    </>
  );
}

interface SshKey { bits: number; fingerprint: string; comment: string; type: string }
interface Generated { privateKey: string; publicKey: string; fingerprint: string; comment: string }

/** Clés SSH autorisées (compte root) : ajouter une clé publique, en générer une, retirer. */
function SshKeys({ setError }: { setError: (e: string) => void }) {
  const [keys, setKeys] = useState<SshKey[] | null>(null);
  const [pub, setPub] = useState('');
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [gen, setGen] = useState<Generated | null>(null);
  const run = async (fn: () => Promise<{ keys: SshKey[] } & Partial<Generated>>) => {
    setError(''); setBusy(true);
    try { const r = await fn(); setKeys(r.keys); return r; } catch (e) { setError((e as Error).message); return null; } finally { setBusy(false); }
  };
  useEffect(() => { void run(() => api<{ keys: SshKey[] }>('/sys/ssh/keys')); /* eslint-disable-next-line */ }, []);
  const fileName = (g: Generated) => `id_ed25519_${(g.comment || 'panel').replace(/[^A-Za-z0-9_-]/g, '_')}`;
  const download = (g: Generated) => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([g.privateKey], { type: 'text/plain' }));
    a.download = fileName(g);
    a.click(); URL.revokeObjectURL(a.href);
  };
  return (
    <div className="card" style={{ marginTop: 16 }}>
      <h2>Clés SSH</h2>
      <p className="sub" style={{ color: 'var(--muted)', margin: '4px 0 12px' }}>Clés autorisées à se connecter en <span className="mono">root</span> (fichier <span className="mono">authorized_keys</span>). Avec une clé, plus besoin du mot de passe.</p>
      {!keys ? <div className="empty">Chargement…</div> : keys.length === 0 ? <div className="empty">Aucune clé autorisée.</div> : (
        <table>
          <thead><tr><th>Commentaire</th><th>Type</th><th>Empreinte</th><th /></tr></thead>
          <tbody>{keys.map((k) => (
            <tr key={k.fingerprint}>
              <td>{k.comment || '—'}</td><td>{k.type} {k.bits}</td><td className="mono" style={{ wordBreak: 'break-all' }}>{k.fingerprint}</td>
              <td style={{ textAlign: 'right' }}><button className="btn sm danger" disabled={busy}
                onClick={() => confirm(`Retirer la clé « ${k.comment || k.fingerprint} » ?\nElle ne pourra plus se connecter.`) && run(() => api('/sys/ssh/keys', 'DELETE', { fingerprint: k.fingerprint }))}>Retirer</button></td>
            </tr>
          ))}</tbody>
        </table>
      )}
      <h3 style={{ marginTop: 18 }}>Ajouter une clé publique</h3>
      <textarea className="mono" rows={3} style={{ width: '100%' }} value={pub} onChange={(e) => setPub(e.target.value)} placeholder="ssh-ed25519 AAAAC3Nza… moi@pc" />
      <div className="actions" style={{ marginTop: 8 }}>
        <button className="btn primary" disabled={busy || pub.trim().length < 40} onClick={async () => { if (await run(() => api('/sys/ssh/keys', 'POST', { key: pub.trim() }))) setPub(''); }}>Ajouter la clé</button>
      </div>
      <h3 style={{ marginTop: 18 }}>Générer une paire de clés</h3>
      <p className="sub" style={{ color: 'var(--muted)', margin: '0 0 8px' }}>Crée une clé ed25519, autorise la partie publique et vous donne la clé privée <strong>une seule fois</strong> : le panel ne la conserve pas.</p>
      <div className="row" style={{ alignItems: 'end', maxWidth: 520 }}>
        <label className="field"><span>Nom (commentaire)</span><input value={comment} maxLength={60} onChange={(e) => setComment(e.target.value)} placeholder="mon-pc" /></label>
        <button className="btn" style={{ flex: 'none', marginBottom: 12 }} disabled={busy}
          onClick={async () => { const r = await run(() => api('/sys/ssh/keys/generate', 'POST', { comment })); if (r?.privateKey) setGen(r as Generated); }}>Générer</button>
      </div>
      {gen && (
        <div className="modal-bg">
          <div className="card modal" onMouseDown={(e) => e.stopPropagation()}>
            <h2>Clé générée</h2>
            <div className="notice" style={{ marginBottom: 8 }}>Copiez ou téléchargez la clé privée <strong>maintenant</strong> : elle ne sera plus jamais affichée. Ne la partagez avec personne.</div>
            <textarea className="mono" readOnly rows={10} style={{ width: '100%' }} value={gen.privateKey} onFocus={(e) => e.currentTarget.select()} />
            <p className="sub mono" style={{ margin: '6px 0', wordBreak: 'break-all' }}>{gen.fingerprint}</p>
            <p className="sub" style={{ color: 'var(--muted)' }}>Utilisation : <span className="mono">ssh -i {fileName(gen)} root@votre-serveur</span> (Linux / macOS : <span className="mono">chmod 600</span> sur le fichier d’abord).</p>
            <div className="actions" style={{ justifyContent: 'flex-end' }}>
              <button className="btn" onClick={() => void navigator.clipboard?.writeText(gen.privateKey)}>Copier</button>
              <button className="btn primary" onClick={() => download(gen)}>Télécharger</button>
              <button className="btn" onClick={() => confirm('Avez-vous bien enregistré la clé privée ? Elle ne sera plus affichée.') && setGen(null)}>Fermer</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
