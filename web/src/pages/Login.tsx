import { BrandMark } from '../brand';
import { useState, type FormEvent } from 'react';
import { api, type Me } from '../api';

export default function Login({ onLogin }: { onLogin: (me: Me) => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [ticket, setTicket] = useState<string | null>(null);   // étape 2 : double authentification
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      if (ticket) {
        onLogin(await api<Me>('/auth/login/2fa', 'POST', { ticket, code }));
      } else {
        const r = await api<Me & { needs_2fa?: boolean; ticket?: string }>('/auth/login', 'POST', { username, password });
        if (r.needs_2fa && r.ticket) { setTicket(r.ticket); setCode(''); } else onLogin(r);
      }
    } catch (err) {
      setError((err as Error).message);
      if (ticket && /expirée/.test((err as Error).message)) { setTicket(null); setPassword(''); }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login">
      <form className="card" onSubmit={submit}>
        <BrandMark style={{ paddingBottom: 6 }} />
        {!ticket ? (
          <>
            <p style={{ color: 'var(--muted)', marginTop: 0 }}>Connectez-vous pour gérer vos services.</p>
            <label className="field"><span>Utilisateur</span>
              <input value={username} onChange={(e) => setUsername(e.target.value)} autoFocus autoComplete="username" />
            </label>
            <label className="field"><span>Mot de passe</span>
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
            </label>
          </>
        ) : (
          <>
            <p style={{ color: 'var(--muted)', marginTop: 0 }}>🔐 Double authentification : entrez le code à 6 chiffres de votre application, ou un code de secours.</p>
            <label className="field"><span>Code</span>
              <input value={code} onChange={(e) => setCode(e.target.value)} autoFocus inputMode="numeric" autoComplete="one-time-code" placeholder="123456" />
            </label>
          </>
        )}
        {error && <div className="error">{error}</div>}
        <button className="btn primary" style={{ width: '100%', justifyContent: 'center' }} disabled={busy || (ticket ? !code : !username || !password)}>
          {busy ? 'Vérification…' : ticket ? 'Valider' : 'Se connecter'}
        </button>
        {ticket && <button type="button" className="btn ghost" style={{ width: '100%', justifyContent: 'center', marginTop: 8 }} onClick={() => { setTicket(null); setPassword(''); setError(''); }}>← Retour</button>}
      </form>
    </div>
  );
}
