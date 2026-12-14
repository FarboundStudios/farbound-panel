import { useEffect, useState, type FormEvent } from 'react';
import { api, type Plan } from '../api';
import { useMe } from '../App';

interface UserRow {
  id: number; username: string; role: 'admin' | 'user'; plan_id: number | null;
  plan_name: string | null; enabled: number; sites: number; totp?: number;
}

export default function Accounts() {
  const { me } = useMe();
  const [tab, setTab] = useState<'users' | 'plans'>('users');
  const [users, setUsers] = useState<UserRow[]>([]);
  const [plans, setPlans] = useState<Plan[]>([]);
  const [userModal, setUserModal] = useState(false);
  const [planModal, setPlanModal] = useState<Plan | 'new' | null>(null);
  const [error, setError] = useState('');

  const load = () => {
    api<UserRow[]>('/users').then(setUsers).catch((e) => setError(e.message));
    api<Plan[]>('/plans').then(setPlans).catch(() => {});
  };
  useEffect(load, []);

  const patch = async (u: UserRow, body: Record<string, unknown>) => {
    setError('');
    try { await api(`/users/${u.id}`, 'PATCH', body); load(); } catch (e) { setError((e as Error).message); }
  };
  const removeUser = async (u: UserRow) => {
    if (!confirm(`Supprimer ${u.username} et tous ses sites ?`)) return;
    try { await api(`/users/${u.id}`, 'DELETE'); load(); } catch (e) { setError((e as Error).message); }
  };
  const removePlan = async (p: Plan) => {
    if (!confirm(`Supprimer le plan ${p.name} ?`)) return;
    try { await api(`/plans/${p.id}`, 'DELETE'); load(); } catch (e) { setError((e as Error).message); }
  };

  return (
    <>
      <div className="topbar">
        <div><h1>Comptes & plans</h1><div className="sub">Attribuez des services types à chaque compte</div></div>
        {tab === 'users'
          ? <button className="btn primary" onClick={() => setUserModal(true)}>+ Nouveau compte</button>
          : <button className="btn primary" onClick={() => setPlanModal('new')}>+ Nouveau plan</button>}
      </div>
      <div className="tabs">
        <button className={tab === 'users' ? 'active' : ''} onClick={() => setTab('users')}>Comptes</button>
        <button className={tab === 'plans' ? 'active' : ''} onClick={() => setTab('plans')}>Plans</button>
      </div>
      {error && <div className="error">{error}</div>}

      {tab === 'users' && (
        <div className="card">
          <table>
            <thead><tr><th>Utilisateur</th><th>Rôle</th><th>Plan</th><th>Sites</th><th>État</th><th /></tr></thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.id}>
                  <td><strong>{u.username}</strong></td>
                  <td>{u.role === 'admin' ? 'Administrateur' : 'Utilisateur'}</td>
                  <td>
                    {u.role === 'admin' ? <span className="badge">Illimité</span> : (
                      <select value={u.plan_id ?? ''} onChange={(e) => patch(u, { plan_id: e.target.value ? Number(e.target.value) : null })}>
                        <option value="">— aucun —</option>
                        {plans.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                      </select>
                    )}
                  </td>
                  <td>{u.sites}</td>
                  <td><span className={`badge ${u.enabled ? 'ok' : 'danger'}`}><span className="dot" />{u.enabled ? 'Actif' : 'Désactivé'}</span></td>
                  <td>
                    <div className="actions" style={{ justifyContent: 'flex-end' }}>
                      <button className="btn sm" onClick={() => {
                        const pw = prompt(`Nouveau mot de passe pour ${u.username} (10 caractères min.)`);
                        if (pw) void patch(u, { password: pw });
                      }}>Mot de passe</button>
                      {u.totp ? <button className="btn sm" title="Le compte a activé la double authentification" onClick={async () => { if (confirm(`Désactiver la 2FA de ${u.username} ? (compte perdu, téléphone changé…)`)) { await api(`/users/${u.id}/2fa-reset`, 'POST'); load(); } }}>🔐 Réinit. 2FA</button> : null}
                      {u.id !== me.id && (
                        <>
                          <button className="btn sm" onClick={() => patch(u, { enabled: !u.enabled })}>{u.enabled ? 'Désactiver' : 'Activer'}</button>
                          <button className="btn sm danger" onClick={() => removeUser(u)}>Supprimer</button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'plans' && (
        <div className="card">
          <table>
            <thead><tr><th>Plan</th><th>Sites</th><th>Bases</th><th>Mails</th><th>FTP</th><th>RAM</th><th>Types</th><th /></tr></thead>
            <tbody>
              {plans.map((p) => (
                <tr key={p.id}>
                  <td><strong>{p.name}</strong></td>
                  <td>{p.max_sites}</td><td>{p.max_databases}</td><td>{p.max_mailboxes}</td><td>{p.max_ftp}</td>
                  <td>{p.max_ram_mb} Mo</td><td>{p.allowed_types}</td>
                  <td><div className="actions" style={{ justifyContent: 'flex-end' }}>
                    <button className="btn sm" onClick={() => setPlanModal(p)}>Modifier</button>
                    <button className="btn sm danger" onClick={() => removePlan(p)}>Supprimer</button>
                  </div></td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="sub" style={{ color: 'var(--muted)', padding: '0 12px' }}>
            Les quotas de sites et de types sont déjà appliqués. Bases, mails, FTP et RAM seront appliqués avec leurs modules.
          </p>
        </div>
      )}

      {userModal && <UserModal plans={plans} onClose={() => setUserModal(false)} onDone={() => { setUserModal(false); load(); }} />}
      {planModal && <PlanModal plan={planModal === 'new' ? null : planModal} onClose={() => setPlanModal(null)} onDone={() => { setPlanModal(null); load(); }} />}
    </>
  );
}

function UserModal({ plans, onClose, onDone }: { plans: Plan[]; onClose: () => void; onDone: () => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState('user');
  const [planId, setPlanId] = useState(plans[0]?.id ? String(plans[0].id) : '');
  const [error, setError] = useState('');

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      await api('/users', 'POST', { username, password, role, plan_id: planId ? Number(planId) : null });
      onDone();
    } catch (err) { setError((err as Error).message); }
  };
  return (
    <div className="modal-bg" onMouseDown={onClose}>
      <form className="card modal" onMouseDown={(e) => e.stopPropagation()} onSubmit={submit}>
        <h2>Nouveau compte</h2>
        <label className="field"><span>Nom d’utilisateur</span><input value={username} onChange={(e) => setUsername(e.target.value.toLowerCase())} required autoFocus /></label>
        <label className="field"><span>Mot de passe (10 caractères min.)</span><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required /></label>
        <div className="row">
          <label className="field"><span>Rôle</span>
            <select value={role} onChange={(e) => setRole(e.target.value)}><option value="user">Utilisateur</option><option value="admin">Administrateur</option></select></label>
          <label className="field"><span>Plan</span>
            <select value={planId} onChange={(e) => setPlanId(e.target.value)}><option value="">— aucun —</option>{plans.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
        </div>
        {error && <div className="error">{error}</div>}
        <div className="actions" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={onClose}>Annuler</button>
          <button className="btn primary">Créer</button>
        </div>
      </form>
    </div>
  );
}

function PlanModal({ plan, onClose, onDone }: { plan: Plan | null; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({
    name: plan?.name ?? '', max_sites: plan?.max_sites ?? 2, max_databases: plan?.max_databases ?? 1,
    max_mailboxes: plan?.max_mailboxes ?? 0, max_ftp: plan?.max_ftp ?? 1, max_ram_mb: plan?.max_ram_mb ?? 512,
  });
  const [types, setTypes] = useState<string[]>(plan?.allowed_types.split(',') ?? ['static', 'php', 'node']);
  const [error, setError] = useState('');
  const num = (k: keyof typeof f, label: string) => (
    <label className="field"><span>{label}</span>
      <input type="number" min={0} value={f[k]} onChange={(e) => setF({ ...f, [k]: Number(e.target.value) })} /></label>
  );

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      const body = { ...f, allowed_types: types };
      if (plan) await api(`/plans/${plan.id}`, 'PATCH', body); else await api('/plans', 'POST', body);
      onDone();
    } catch (err) { setError((err as Error).message); }
  };
  return (
    <div className="modal-bg" onMouseDown={onClose}>
      <form className="card modal" onMouseDown={(e) => e.stopPropagation()} onSubmit={submit}>
        <h2>{plan ? `Modifier ${plan.name}` : 'Nouveau plan'}</h2>
        <label className="field"><span>Nom</span><input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required autoFocus /></label>
        <div className="row">{num('max_sites', 'Sites max')}{num('max_databases', 'Bases max')}</div>
        <div className="row">{num('max_mailboxes', 'Boîtes mail max')}{num('max_ftp', 'Comptes FTP max')}</div>
        {num('max_ram_mb', 'RAM par site (Mo)')}
        <div className="field"><span>Types de sites autorisés</span>
          <div className="actions">
            {['static', 'php', 'node'].map((t) => (
              <label key={t} className="check" style={{ margin: 0 }}>
                <input type="checkbox" checked={types.includes(t)} onChange={(e) => setTypes(e.target.checked ? [...types, t] : types.filter((x) => x !== t))} /> {t}
              </label>
            ))}
          </div>
        </div>
        {error && <div className="error">{error}</div>}
        <div className="actions" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={onClose}>Annuler</button>
          <button className="btn primary" disabled={types.length === 0}>Enregistrer</button>
        </div>
      </form>
    </div>
  );
}
