import { Fragment, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';

interface Deploy { id: number; started: number; finished: number | null; status: string; trigger: string; commit_info: string; output: string }
interface View {
  gitInstalled: boolean; publicKey: string | null; webhookPath: string | null; deploying: boolean; deploys: Deploy[];
  config: { repo: string; branch: string; auth: 'none' | 'token' | 'key'; hasToken: boolean; post_command: string; auto_deps: boolean; auto_restart: boolean } | null;
}

/** Onglet « Déploiement » : dépôt Git du site, déclenchement manuel ou par webhook, historique. */
export function SiteGit({ siteId, isNode }: { siteId: number; isNode: boolean }) {
  const base = `/sites/${siteId}/git`;
  const [v, setV] = useState<View | null>(null);
  const [repo, setRepo] = useState(''); const [branch, setBranch] = useState('main');
  const [auth, setAuth] = useState<'none' | 'token' | 'key'>('none'); const [token, setToken] = useState('');
  const [post, setPost] = useState(''); const [autoDeps, setAutoDeps] = useState(true); const [autoRestart, setAutoRestart] = useState(true);
  const [open, setOpen] = useState<number | null>(null);
  const [error, setError] = useState(''); const [info, setInfo] = useState('');

  const apply = (r: View) => {
    setV(r);
    if (r.config) { setRepo(r.config.repo); setBranch(r.config.branch); setAuth(r.config.auth); setPost(r.config.post_command); setAutoDeps(r.config.auto_deps); setAutoRestart(r.config.auto_restart); }
  };
  const load = () => api<View>(base).then((r) => { setV((p) => { if (!p) apply(r); return r; }); }).catch((e) => setError(e.message));
  useEffect(() => { api<View>(base).then(apply).catch((e) => setError(e.message)); }, [siteId]);
  useEffect(() => { if (!v?.deploying) return; const t = setInterval(load, 2000); return () => clearInterval(t); }, [v?.deploying]);
  const run = async (fn: () => Promise<View | unknown>, ok = '') => { setError(''); setInfo(''); try { const r = await fn(); if (r && typeof r === 'object' && 'deploys' in r) setV(r as View); setInfo(ok); } catch (e) { setError((e as Error).message); } };

  if (!v) return <div className="empty">{error || 'Chargement…'}</div>;
  const hook = v.webhookPath ? `${location.origin}${v.webhookPath}` : null;
  const badge = (s: string) => s === 'ok' ? <span className="badge ok">Réussi</span> : s === 'running' ? <span className="badge">En cours…</span> : <span className="badge danger">Échec</span>;

  return (
    <>
      {error && <div className="error">{error}</div>}
      {info && <div style={{ color: 'var(--ok)', marginBottom: 10 }}>{info}</div>}
      {!v.gitInstalled && <div className="notice">Git n’est pas installé sur le serveur : <Link to="/system">Système → Serveurs → Git → Installer</Link>.</div>}

      <div className="card" style={{ marginBottom: 16 }}>
        <h2>Dépôt Git</h2>
        <p className="sub" style={{ color: 'var(--muted)', margin: '6px 0 12px' }}>À chaque déploiement, le panel récupère la branche choisie dans le dossier du site. Les fichiers qui ne sont pas dans le dépôt (<span className="mono">.env</span>, envois d’utilisateurs, <span className="mono">node_modules</span>) sont conservés. Les fichiers suivis par Git sont remplacés.</p>
        <div className="row">
          <label className="field"><span>Adresse du dépôt</span><input value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="https://github.com/vous/projet.git  ou  git@github.com:vous/projet.git" /></label>
          <label className="field" style={{ flex: '0 0 180px' }}><span>Branche</span><input value={branch} onChange={(e) => setBranch(e.target.value)} /></label>
        </div>
        <div className="row">
          <label className="field"><span>Accès au dépôt</span>
            <select value={auth} onChange={(e) => setAuth(e.target.value as typeof auth)}>
              <option value="none">Dépôt public (aucun identifiant)</option>
              <option value="token">Dépôt privé — jeton d’accès (HTTPS)</option>
              <option value="key">Dépôt privé — clé de déploiement (SSH)</option>
            </select></label>
          {auth === 'token' && <label className="field"><span>Jeton d’accès {v.config?.hasToken ? '(laissez vide pour garder l’actuel)' : ''}</span><input type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} placeholder="ghp_… / glpat-…" /></label>}
        </div>
        <label className="field"><span>Commande après déploiement (facultatif — ex. <span className="mono">npm run build</span>)</span><input className="mono" value={post} onChange={(e) => setPost(e.target.value)} /></label>
        <div className="actions">
          <label className="check"><input type="checkbox" checked={autoDeps} onChange={(e) => setAutoDeps(e.target.checked)} />Installer les dépendances (npm / Composer)</label>
          {isNode && <label className="check"><input type="checkbox" checked={autoRestart} onChange={(e) => setAutoRestart(e.target.checked)} />Redémarrer le site</label>}
        </div>
        <div className="actions" style={{ marginTop: 6 }}>
          <button className="btn primary" disabled={!repo || !branch} onClick={() => run(() => api<View>(base, 'PUT', { repo, branch, auth, token: token || undefined, post_command: post, auto_deps: autoDeps, auto_restart: autoRestart }).then((r) => { setToken(''); return r; }), 'Enregistré.')}>Enregistrer</button>
          {v.config && <button className="btn danger" onClick={() => confirm('Retirer la configuration Git de ce site ? (les fichiers restent)') && run(async () => { await api(base, 'DELETE'); setV(null); const r = await api<View>(base); apply(r); setRepo(''); return r; })}>Retirer</button>}
        </div>
      </div>

      {v.config?.auth === 'key' && v.publicKey && (
        <div className="card" style={{ marginBottom: 16 }}>
          <h2>Clé de déploiement</h2>
          <p className="sub" style={{ color: 'var(--muted)', margin: '6px 0 8px' }}>Ajoutez cette clé publique au dépôt (GitHub : <em>Settings → Deploy keys → Add deploy key</em>, lecture seule suffit).</p>
          <pre className="console" style={{ height: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>{v.publicKey}</pre>
          <button className="btn sm" style={{ marginTop: 8 }} onClick={() => navigator.clipboard?.writeText(v.publicKey!)}>Copier la clé</button>
        </div>
      )}

      {v.config && (
        <>
          <div className="card" style={{ marginBottom: 16 }}>
            <div className="actions" style={{ justifyContent: 'space-between' }}>
              <h2>Déployer</h2>
              <button className="btn primary" disabled={v.deploying || !v.gitInstalled} onClick={() => run(() => api<View>(`${base}/deploy`, 'POST'))}>{v.deploying ? 'Déploiement en cours…' : '🚀 Déployer maintenant'}</button>
            </div>
            {hook && (
              <>
                <h3 style={{ margin: '14px 0 6px' }}>Déploiement automatique à chaque push (webhook)</h3>
                <p className="sub" style={{ color: 'var(--muted)', marginBottom: 6 }}>Dans GitHub : <em>Settings → Webhooks → Add webhook</em>, <strong>Payload URL</strong> = l’adresse ci-dessous, Content type <span className="mono">application/json</span>, événement « Just the push event ». Seuls les push sur <span className="mono">{v.config.branch}</span> déclenchent un déploiement. Même principe sous GitLab / Gitea.</p>
                <pre className="console" style={{ height: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>{hook}</pre>
                <div className="actions" style={{ marginTop: 8 }}>
                  <button className="btn sm" onClick={() => navigator.clipboard?.writeText(hook)}>Copier l’adresse</button>
                  <button className="btn sm" onClick={() => confirm('Générer une nouvelle adresse ? L’ancienne cessera de fonctionner.') && run(() => api<View>(`${base}/regenerate-secret`, 'POST'), 'Nouvelle adresse générée.')}>Régénérer le secret</button>
                </div>
              </>
            )}
          </div>

          <div className="card">
            <h2 style={{ marginBottom: 8 }}>Historique</h2>
            {v.deploys.length === 0 ? <div className="empty">Aucun déploiement.</div> : (
              <table>
                <thead><tr><th>Date</th><th>Déclenché par</th><th>Version</th><th>Résultat</th></tr></thead>
                <tbody>{v.deploys.map((d) => (
                  <Fragment key={d.id}>
                    <tr className="click" onClick={() => setOpen(open === d.id ? null : d.id)}>
                      <td style={{ whiteSpace: 'nowrap' }}>{new Date(d.started).toLocaleString()}</td><td>{d.trigger === 'webhook' ? 'Webhook' : 'Manuel'}</td><td className="mono">{d.commit_info || '—'}</td><td>{badge(d.status)}</td>
                    </tr>
                    {open === d.id && <tr><td colSpan={4}><pre className="console" style={{ height: 'auto', maxHeight: 300 }}>{d.output || '(en cours…)'}</pre></td></tr>}
                  </Fragment>
                ))}</tbody>
              </table>
            )}
          </div>
        </>
      )}
    </>
  );
}
