import { useEffect, useState } from 'react';
import { api } from '../api';
import PhpConfigModal from './PhpConfig';
import { PhpCompile } from './PhpCompile';

interface Update { version: string; security: boolean }
interface NodeInst { version: string; major: number; lts: string | false; installedAt: number; sites: number; update: Update | null }
interface NodeAvail { major: number; version: string; date: string; lts: string | false; installed: boolean }
interface PhpInst { version: string; minor: string; flavor?: 'minimal' | 'common' | 'bulk' | 'compiled'; installedAt: number; sites: number; update: Update | null; eol: boolean; upstream: string | null; fpm?: boolean }
interface PhpAvail { minor: string; version: string; installed: boolean; upstream: string | null; eol: boolean }
interface Overview {
  checkedAt: number;
  node: { supported: boolean; installed: NodeInst[]; available: NodeAvail[]; latestLts: string | null; latestCurrent: string | null } | null;
  php: { supported: boolean; installed: PhpInst[]; available: PhpAvail[] } | null;
  errors: { node: string | null; php: string | null };
}
interface Job { id: string; kind: 'node' | 'php'; version: string; state: 'running' | 'done' | 'error'; step: string; pct: number; error?: string; note?: string; startedAt: number }

const fmtDate = (t: number) => new Date(t).toLocaleDateString();

export default function Runtimes() {
  const [tab, setTab] = useState<'node' | 'php'>('node');
  const [data, setData] = useState<Overview | null>(null);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [flavor, setFlavor] = useState<'minimal' | 'common' | 'bulk'>('common');
  const [configMinor, setConfigMinor] = useState<string | null>(null);
  const [compile, setCompile] = useState<{ version: string; flavor?: string } | null>(null);

  const load = () => api<Overview>('/runtimes').then(setData).catch((e) => setError(e.message));
  const loadJobs = () => api<Job[]>('/runtimes/jobs').then((j) => {
    setJobs((prev) => {
      if (prev.some((p) => p.state === 'running') && !j.some((x) => x.state === 'running')) void load();
      return j;
    });
  }).catch(() => {});

  useEffect(() => { void load(); void loadJobs(); }, []);
  const active = jobs.some((j) => j.state === 'running');
  useEffect(() => {
    const t = setInterval(loadJobs, active ? 1000 : 5000);
    return () => clearInterval(t);
  }, [active]);

  const refresh = async () => {
    setBusy(true); setError('');
    try { setData(await api<Overview>('/runtimes/refresh', 'POST')); } catch (e) { setError((e as Error).message); }
    setBusy(false);
  };
  const act = async (fn: () => Promise<unknown>) => {
    setError('');
    try { await fn(); await loadJobs(); await load(); } catch (e) { setError((e as Error).message); }
  };
  const install = (kind: string, version: string) => act(() => api(`/runtimes/${kind}/install`, 'POST', kind === 'php' ? { version, flavor } : { version }));
  const upgrade = (kind: string, from: string, to: string) => act(() => api(`/runtimes/${kind}/upgrade`, 'POST', { from, to }));
  const remove = (kind: string, version: string) => {
    if (!confirm(`Désinstaller ${kind === 'node' ? 'Node.js' : 'PHP'} ${version} ?`)) return;
    void act(() => api(`/runtimes/${kind}/${version}`, 'DELETE'));
  };

  // Jobs en cours, ou terminés en erreur / avec remarque depuis moins de 5 minutes.
  const shown = jobs.filter((j) => j.state === 'running' || ((j.state === 'error' || j.note) && Date.now() - j.startedAt < 300_000)).slice(0, 4);
  const node = data?.node;
  const php = data?.php;
  const updates = (node?.installed.filter((i) => i.update).length ?? 0) + (php?.installed.filter((i) => i.update).length ?? 0);

  return (
    <>
      <div className="topbar">
        <div>
          <h1>Versions PHP / Node.js</h1>
          <div className="sub">
            {data?.checkedAt ? `Dernière vérification : ${new Date(data.checkedAt).toLocaleString()}` : '…'}
            {updates > 0 && <> · <strong style={{ color: 'var(--warn)' }}>{updates} mise(s) à jour disponible(s)</strong></>}
          </div>
        </div>
        <button className="btn" disabled={busy} onClick={refresh}>{busy ? 'Vérification…' : '↻ Vérifier les mises à jour'}</button>
      </div>
      {error && <div className="error">{error}</div>}

      {shown.map((j) => (
        <div key={j.id} className="card" style={{ marginBottom: 12 }}>
          <div className="actions" style={{ justifyContent: 'space-between' }}>
            <strong>{j.kind === 'node' ? 'Node.js' : 'PHP'} {j.version}</strong>
            <span style={{ color: j.state === 'error' ? 'var(--danger)' : 'var(--muted)' }}>{j.state === 'error' ? j.error : j.note ?? `${j.step}… ${j.pct}%`}</span>
          </div>
          {j.state === 'running' && <div className="bar" style={{ marginTop: 8 }}><i style={{ width: `${j.pct}%` }} /></div>}
        </div>
      ))}

      <div className="tabs">
        <button className={tab === 'node' ? 'active' : ''} onClick={() => setTab('node')}>Node.js</button>
        <button className={tab === 'php' ? 'active' : ''} onClick={() => setTab('php')}>PHP</button>
      </div>

      {tab === 'node' && (
        <>
          {data?.errors.node && <div className="notice">{data.errors.node}</div>}
          {node && !node.supported && <div className="notice">Cette plateforme n’est pas supportée pour l’installation de Node.js.</div>}
          {node && (
            <div className="actions" style={{ marginBottom: 14 }}>
              {node.latestLts && (
                <button className="btn primary" disabled={node.installed.some((i) => i.version === node.latestLts)} onClick={() => install('node', node.latestLts!)}>
                  Installer la dernière version stable (LTS) — {node.latestLts}
                </button>
              )}
              {node.latestCurrent && node.latestCurrent !== node.latestLts && (
                <button className="btn" disabled={node.installed.some((i) => i.version === node.latestCurrent)} onClick={() => install('node', node.latestCurrent!)}>
                  Dernière « Current » — {node.latestCurrent}
                </button>
              )}
            </div>
          )}
          <div className="card" style={{ marginBottom: 16 }}>
            <h2 style={{ marginBottom: 8 }}>Installées</h2>
            {!node || node.installed.length === 0 ? <div className="empty">Aucune version installée. Les sites utilisent le Node.js par défaut du serveur.</div> : (
              <table>
                <thead><tr><th>Version</th><th>Canal</th><th>Installée le</th><th>Sites</th><th>État</th><th /></tr></thead>
                <tbody>{node.installed.map((i) => (
                  <tr key={i.version}>
                    <td><strong className="mono">v{i.version}</strong></td>
                    <td>{i.lts ? <span className="badge ok">LTS « {i.lts} »</span> : <span className="badge">Current</span>}</td>
                    <td>{fmtDate(i.installedAt)}</td><td>{i.sites}</td>
                    <td>{i.update
                      ? <span className="badge" style={{ color: 'var(--warn)' }}>{i.update.security ? '⚠ Sécurité · ' : ''}v{i.update.version} disponible</span>
                      : <span className="badge ok">À jour</span>}</td>
                    <td><div className="actions" style={{ justifyContent: 'flex-end' }}>
                      {i.update && <button className="btn sm primary" onClick={() => upgrade('node', i.version, i.update!.version)}>Mettre à jour</button>}
                      <button className="btn sm danger" disabled={i.sites > 0} title={i.sites > 0 ? 'Utilisée par des sites' : ''} onClick={() => remove('node', i.version)}>Supprimer</button>
                    </div></td>
                  </tr>
                ))}</tbody>
              </table>
            )}
            <p className="sub" style={{ color: 'var(--muted)', padding: '8px 12px 0' }}>
              « Mettre à jour » installe le correctif, bascule les sites concernés puis retire l’ancienne version. Un site en cours d’exécution garde l’ancien binaire jusqu’à son redémarrage (l’ancienne version est alors conservée).
            </p>
          </div>
          <div className="card">
            <h2 style={{ marginBottom: 8 }}>Disponibles</h2>
            <table>
              <thead><tr><th>Branche</th><th>Dernière version</th><th>Canal</th><th>Publiée</th><th /></tr></thead>
              <tbody>{node?.available.map((a) => (
                <tr key={a.major}>
                  <td>Node {a.major}</td><td className="mono">v{a.version}</td>
                  <td>{a.lts ? <span className="badge ok">LTS « {a.lts} »</span> : <span className="badge">Current</span>}</td>
                  <td>{a.date}</td>
                  <td style={{ textAlign: 'right' }}>{a.installed ? <span className="badge ok">Installée</span> : <button className="btn sm" onClick={() => install('node', a.version)}>Installer</button>}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        </>
      )}

      {tab === 'php' && (
        <>
          {data?.errors.php && <div className="notice">{data.errors.php}</div>}
          {php && !php.supported && (
            <div className="notice">La gestion de PHP par le panel nécessite Linux (x86_64 ou aarch64). Sur cette machine, seules les versions Node.js sont gérées.</div>
          )}
          <div className="card" style={{ marginBottom: 16 }}>
            <h2 style={{ marginBottom: 8 }}>Installées</h2>
            {!php || php.installed.length === 0 ? <div className="empty">Aucune version PHP installée.</div> : (
              <table>
                <thead><tr><th>Version</th><th>Paquet</th><th>Installée le</th><th>Sites</th><th>php-fpm</th><th>État</th><th /></tr></thead>
                <tbody>{php.installed.map((i) => (
                  <tr key={i.version}>
                    <td><strong className="mono">{i.version}</strong>{i.eol && <span className="badge danger" style={{ marginLeft: 8 }}>fin de support</span>}</td>
                    <td><span className="badge">{{ minimal: 'Minimal', common: 'Standard', bulk: 'Complet', compiled: 'Compilé' }[i.flavor ?? 'common']}</span></td>
                    <td>{fmtDate(i.installedAt)}</td><td>{i.sites}</td>
                    <td><span className={`badge ${i.fpm ? 'ok' : ''}`}><span className="dot" />{i.fpm ? 'actif' : 'arrêté'}</span></td>
                    <td>{i.update
                      ? <span className="badge" style={{ color: 'var(--warn)' }}>{i.update.security ? '⚠ Sécurité · ' : ''}{i.update.version} disponible</span>
                      : i.upstream && i.upstream !== i.version
                        ? <span className="badge" title="php.net a publié une version plus récente dont le build téléchargeable n’est pas encore disponible : vous pouvez la compiler">build en retard sur {i.upstream}</span>
                        : <span className="badge ok">À jour</span>}</td>
                    <td><div className="actions" style={{ justifyContent: 'flex-end' }}>
                      <button className="btn sm" onClick={() => setConfigMinor(i.minor)}>⚙ Configurer</button>
                      {i.update && <button className="btn sm primary" onClick={() => upgrade('php', i.version, i.update!.version)}>Mettre à jour</button>}
                      {!i.update && i.upstream && i.upstream !== i.version && <button className="btn sm primary" onClick={() => { setCompile({ version: i.upstream!, flavor: i.flavor }); setTimeout(() => document.getElementById('compiler')?.scrollIntoView({ behavior: 'smooth' }), 50); }}>🛠 Compiler {i.upstream}</button>}
                      <button className="btn sm danger" onClick={() => remove('php', i.version)}>Supprimer</button>
                    </div></td>
                  </tr>
                ))}</tbody>
              </table>
            )}
          </div>
          <div className="card">
            <div className="actions" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
              <h2>Disponibles</h2>
              <label className="actions" style={{ gap: 8 }}>Paquet d’extensions
                <select value={flavor} onChange={(e) => setFlavor(e.target.value as typeof flavor)} style={{ width: 'auto' }}>
                  <option value="minimal">Minimal</option><option value="common">Standard</option><option value="bulk">Complet (WordPress, intl, opcache…)</option>
                </select>
              </label>
            </div>
            <table>
              <thead><tr><th>Branche</th><th>Build installable</th><th>Dernière sur php.net</th><th /></tr></thead>
              <tbody>{php?.available.map((a) => (
                <tr key={a.minor}>
                  <td>PHP {a.minor}{a.eol && <span className="badge danger" style={{ marginLeft: 8 }}>fin de support</span>}</td>
                  <td className="mono">{a.version}</td>
                  <td className="mono">{a.upstream ?? '—'}</td>
                  <td style={{ textAlign: 'right' }}>{a.installed ? <span className="badge ok">Installée</span> : <button className="btn sm" onClick={() => install('php', a.version)}>Installer</button>}</td>
                </tr>
              ))}</tbody>
            </table>
            <p className="sub" style={{ color: 'var(--muted)', padding: '8px 12px 0' }}>
              Builds statiques (CLI + FPM) de static-php-cli : aucun accès root requis. Ils peuvent avoir quelques versions de retard sur php.net, et leur intégrité repose sur HTTPS (pas de somme de contrôle publiée).
            </p>
          </div>
        </>
      )}
      {tab === 'php' && php?.supported !== false && <PhpCompile prefillVersion={compile?.version} prefillFlavor={compile?.flavor} onDone={() => { void load(); void loadJobs(); }} />}
      {configMinor && <PhpConfigModal minor={configMinor} onClose={() => setConfigMinor(null)} onChanged={() => { void load(); void loadJobs(); }} />}
    </>
  );
}
