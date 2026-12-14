import { useEffect, useState } from 'react';
import { api } from '../api';
import { useMe } from '../App';

interface Setup { secret: string; uri: string; qr: string }

/** Mon compte : mot de passe et double authentification (TOTP). */
export default function Account() {
  const { me, refresh } = useMe();
  const [st, setSt] = useState<{ enabled: boolean; recoveryLeft: number } | null>(null);
  const [setup, setSetup] = useState<Setup | null>(null);
  const [code, setCode] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null);
  const [cur, setCur] = useState(''); const [next, setNext] = useState('');
  const [offPw, setOffPw] = useState(''); const [offCode, setOffCode] = useState('');
  const [error, setError] = useState(''); const [ok, setOk] = useState('');

  const load = () => api<{ enabled: boolean; recoveryLeft: number }>('/auth/2fa').then(setSt).catch((e) => setError(e.message));
  useEffect(() => { void load(); }, []);
  const run = async (fn: () => Promise<void>) => { setError(''); setOk(''); try { await fn(); } catch (e) { setError((e as Error).message); } };

  return (
    <>
      <div className="topbar"><div><h1>Mon compte</h1><div className="sub">{me.username} · {me.role === 'admin' ? 'Administrateur' : me.plan?.name ?? 'Sans plan'}</div></div></div>
      {error && <div className="error">{error}</div>}
      {ok && <div style={{ color: 'var(--ok)', marginBottom: 12 }}>{ok}</div>}

      <div className="grid cols-2">
        <div className="card">
          <h2>Mot de passe</h2>
          <label className="field"><span>Mot de passe actuel</span><input type="password" value={cur} onChange={(e) => setCur(e.target.value)} autoComplete="current-password" /></label>
          <label className="field"><span>Nouveau mot de passe (10 caractères minimum)</span><input type="password" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" /></label>
          <button className="btn primary" disabled={!cur || next.length < 10}
            onClick={() => run(async () => { await api('/auth/password', 'POST', { current: cur, next }); setCur(''); setNext(''); setOk('Mot de passe modifié.'); })}>Changer le mot de passe</button>
        </div>

        <div className="card">
          <div className="actions" style={{ justifyContent: 'space-between' }}>
            <h2>Double authentification</h2>
            <span className={`badge ${st?.enabled ? 'ok' : ''}`}>{st?.enabled ? 'Activée' : 'Désactivée'}</span>
          </div>

          {codes && (
            <div className="notice" style={{ marginTop: 10 }}>
              <strong>Codes de secours — affichés une seule fois.</strong> Chacun sert une fois si vous perdez votre téléphone. Conservez-les en lieu sûr.
              <pre className="mono" style={{ margin: '8px 0', columns: 2 }}>{codes.join('\n')}</pre>
              <div className="actions">
                <button className="btn sm" onClick={() => navigator.clipboard?.writeText(codes.join('\n'))}>Copier</button>
                <button className="btn sm primary" onClick={() => setCodes(null)}>J’ai noté mes codes</button>
              </div>
            </div>
          )}

          {st && !st.enabled && !setup && !codes && (
            <>
              <p className="sub" style={{ color: 'var(--muted)', margin: '8px 0 12px' }}>Ajoute un code à usage unique (application Google Authenticator, Authy, 1Password, Bitwarden…) à votre mot de passe.</p>
              <button className="btn primary" onClick={() => run(async () => { setSetup(await api<Setup>('/auth/2fa/setup', 'POST')); setCode(''); })}>Activer</button>
            </>
          )}

          {setup && (
            <>
              <p className="sub" style={{ color: 'var(--muted)', margin: '8px 0' }}>1. Scannez ce QR code avec votre application, ou saisissez la clé à la main.</p>
              {/* SVG généré par notre serveur à partir d'une valeur que nous maîtrisons */}
              <div style={{ background: '#fff', padding: 8, borderRadius: 8, width: 'fit-content' }} dangerouslySetInnerHTML={{ __html: setup.qr }} />
              <p className="mono" style={{ wordBreak: 'break-all', margin: '8px 0' }}>{setup.secret}</p>
              <label className="field"><span>2. Entrez le code à 6 chiffres affiché</span><input value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" placeholder="123456" /></label>
              <div className="actions">
                <button className="btn primary" disabled={code.length !== 6}
                  onClick={() => run(async () => { const r = await api<{ recoveryCodes: string[] }>('/auth/2fa/enable', 'POST', { code }); setCodes(r.recoveryCodes); setSetup(null); void load(); void refresh(); })}>Activer la double authentification</button>
                <button className="btn" onClick={() => setSetup(null)}>Annuler</button>
              </div>
            </>
          )}

          {st?.enabled && !codes && (
            <>
              <p className="sub" style={{ color: 'var(--muted)', margin: '8px 0' }}>Codes de secours restants : <strong>{st.recoveryLeft}</strong></p>
              <details>
                <summary style={{ cursor: 'pointer' }}>Désactiver la double authentification</summary>
                <label className="field" style={{ marginTop: 10 }}><span>Mot de passe</span><input type="password" value={offPw} onChange={(e) => setOffPw(e.target.value)} /></label>
                <label className="field"><span>Code actuel (ou code de secours)</span><input value={offCode} onChange={(e) => setOffCode(e.target.value)} /></label>
                <button className="btn danger" disabled={!offPw || !offCode}
                  onClick={() => run(async () => { await api('/auth/2fa/disable', 'POST', { password: offPw, code: offCode }); setOffPw(''); setOffCode(''); setOk('Double authentification désactivée.'); void load(); void refresh(); })}>Désactiver</button>
              </details>
            </>
          )}
        </div>
      </div>
    </>
  );
}
