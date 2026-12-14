import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, type SiteView } from '../api';

interface Cf { configured: boolean; zones: string[] }
interface Job { state: 'running' | 'done' | 'failed'; log: string }

/** Carte « HTTPS » d'un site : certificat Let's Encrypt par validation DNS (API Cloudflare). */
export function SiteHttps({ site, onChange }: { site: SiteView; onChange: (s: SiteView) => void }) {
  const [cf, setCf] = useState<Cf | null>(null);
  const [job, setJob] = useState<string | null>(null);
  const [log, setLog] = useState<Job | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [dnsMsg, setDnsMsg] = useState('');

  useEffect(() => { api<Cf>('/sys/cloudflare').then(setCf).catch(() => setCf({ configured: false, zones: [] })); }, []);

  // Suivi de l'émission : le serveur applique lui-même le résultat, la page ne fait que l'afficher.
  const pending = site.https && !site.cert_expires;
  useEffect(() => {
    if (!pending) return;
    let stop = false;
    const t = setInterval(async () => {
      try {
        const fresh = await api<SiteView>(`/sites/${site.id}`);
        if (!stop) onChange(fresh);
        if (job) { const j = await api<Job>(`/sys/jobs/${job}`); if (!stop) setLog(j); }
      } catch { /* on réessaie */ }
    }, 3000);
    return () => { stop = true; clearInterval(t); };
  }, [pending, site.id, job, onChange]);

  const put = async (body: { enabled?: boolean; force?: boolean }) => {
    setBusy(true); setError('');
    try {
      const r = await api<SiteView & { job: string | null }>(`/sites/${site.id}/https`, 'PUT', body);
      if (r.job) setJob(r.job);
      onChange(r);
    } catch (e) { setError((e as Error).message); }
    setBusy(false);
  };

  const dns = async () => {
    if (!confirm(`Créer / remplacer l’enregistrement A de ${site.domain} vers ce serveur ?\nSi le site tourne encore ailleurs, son trafic arrivera ici.`)) return;
    setBusy(true); setError(''); setDnsMsg('');
    try { setDnsMsg((await api<{ message: string }>(`/sites/${site.id}/dns`, 'POST')).message); } catch (e) { setError((e as Error).message); }
    setBusy(false);
  };

  const exp = site.cert_expires ? new Date(site.cert_expires) : null;
  return (
    <div className="card" style={{ marginTop: 16 }}>
      <div className="actions" style={{ justifyContent: 'space-between' }}>
        <h2>HTTPS</h2>
        {site.https && exp ? <span className="badge ok">Actif · expire le {exp.toLocaleDateString()}</span>
          : pending ? <span className="badge">Émission du certificat…</span> : <span className="badge">HTTP uniquement</span>}
      </div>
      {error && <div className="error">{error}</div>}
      {!site.https && site.https_error && <div className="error">Dernière tentative échouée :<pre className="console" style={{ height: 'auto', maxHeight: 130, marginTop: 6 }}>{site.https_error}</pre></div>}
      {!site.https && (
        <>
          <p className="sub" style={{ color: 'var(--muted)', margin: '8px 0 12px' }}>
            Certificat Let’s Encrypt gratuit, validé par l’API Cloudflare (le domaine peut encore pointer ailleurs) et renouvelé automatiquement. Cloudflare doit être en mode SSL « Full (strict) » pour ce domaine.
          </p>
          {cf && !cf.configured ? (
            <div className="notice">Il faut d’abord un jeton Cloudflare : <Link to="/system">Système → Cloudflare</Link>.</div>
          ) : (
            <button className="btn primary" disabled={busy || !cf} onClick={() => put({ enabled: true })}>Activer le HTTPS</button>
          )}
        </>
      )}
      {pending && (
        <>
          <p className="sub" style={{ color: 'var(--muted)', margin: '8px 0' }}>La validation DNS prend en général une à deux minutes.</p>
          {log && <pre className="console" style={{ height: 140 }}>{log.log}</pre>}
          {log?.state === 'failed' && <div className="error">L’émission a échoué : consultez le journal ci-dessus.</div>}
        </>
      )}
      {site.https && exp && (
        <div className="actions" style={{ marginTop: 10 }}>
          <label className="check" style={{ marginBottom: 0 }}>
            <input type="checkbox" checked={!!site.force_https} disabled={busy} onChange={(e) => put({ force: e.target.checked })} />
            Rediriger automatiquement HTTP vers HTTPS
          </label>
          <button className="btn sm danger" disabled={busy} onClick={() => confirm('Désactiver le HTTPS de ce site ?') && put({ enabled: false })}>Désactiver</button>
        </div>
      )}
      {cf?.configured && (
        <div className="actions" style={{ marginTop: 10 }}>
          <button className="btn sm" disabled={busy} onClick={dns} title="Crée l’enregistrement A dans Cloudflare">☁ Pointer le DNS Cloudflare vers ce serveur</button>
          {dnsMsg && <span style={{ color: 'var(--ok)' }}>{dnsMsg}</span>}
        </div>
      )}
      {site.https && exp && (
        <p className="sub" style={{ color: 'var(--muted)', marginTop: 8 }}>
          Avec la redirection activée, Cloudflare doit être en « Full (strict) » (jamais « Flexible » : boucle de redirections).
        </p>
      )}
    </div>
  );
}
