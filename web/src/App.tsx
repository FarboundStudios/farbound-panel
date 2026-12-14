import { BrandMark, loadEdition, type EditionInfo } from './brand';
import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { NavLink, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { api, type Me } from './api';
import Login from './pages/Login';
import Dashboard from './pages/Dashboard';
import Sites from './pages/Sites';
import SiteDetail from './pages/SiteDetail';
import Accounts from './pages/Accounts';
import Databases from './pages/Databases';
import DatabaseExplorer from './pages/DatabaseExplorer';
import Runtimes from './pages/Runtimes';
import Ftp from './pages/Ftp';
import Security from './pages/Security';
import Mail from './pages/Mail';
import System from './pages/System';
import Cron from './pages/Cron';
import Account from './pages/Account';
import Activity from './pages/Activity';
import Backups from './pages/Backups';
import Monitor from './pages/Monitor';
import FilesPage from './pages/FilesPage';
import AboutPage from './pages/About';
import ModulesPage from './pages/Modules';

/** Menu latéral par catégories. `admin` : visible des administrateurs seulement. */
const groups: { id: string; label: string | null; admin?: boolean; items: { to: string; label: string; end?: boolean; admin?: boolean; community?: boolean }[] }[] = [
  { id: 'main', label: null, items: [{ to: '/', label: '📊 Tableau de bord', end: true }] },
  { id: 'web', label: 'Web', items: [
    { to: '/sites', label: '🌐 Sites web' }, { to: '/files', label: '🗂️ Fichiers' }, { to: '/ftp', label: '📁 FTP' },
    { to: '/runtimes', label: '📦 Versions PHP / Node', admin: true }, { to: '/cron', label: '⏱️ Tâches planifiées' },
  ] },
  { id: 'data', label: 'Bases de données', items: [{ to: '/databases', label: '🗄️ Bases de données' }] },
  { id: 'mail', label: 'Mail', items: [{ to: '/mail', label: '✉️ Serveurs mail' }] },
  { id: 'security', label: 'Sécurité', items: [{ to: '/security', label: '🛡️ Sécurité & WAF', admin: true }, { to: '/activity', label: '📜 Journal d’activité' }] },
  { id: 'server', label: 'Serveur', admin: true, items: [{ to: '/system', label: '⚙️ Système' }, { to: '/monitor', label: '📈 Surveillance' }, { to: '/backups', label: '💾 Sauvegardes' }, { to: '/modules', label: '🧩 Modules', community: true }] },
  { id: 'admin', label: 'Administration', admin: true, items: [{ to: '/accounts', label: '👥 Comptes & plans' }, { to: '/about', label: 'ℹ️ À propos' }] },
];

const AuthCtx = createContext<{ me: Me; refresh: () => Promise<void> } | null>(null);
export const useMe = () => useContext(AuthCtx)!;

function useTheme() {
  const [theme, setTheme] = useState<string>(document.documentElement.dataset.theme ?? 'dark');
  const toggle = () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('theme', next); } catch { /* stockage indisponible */ }
    setTheme(next);
  };
  return [theme, toggle] as const;
}

export default function App() {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [theme, toggleTheme] = useTheme();
  const navigate = useNavigate();
  const location = useLocation();
  const [updates, setUpdates] = useState(0);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => { try { return new Set(JSON.parse(localStorage.getItem('nav-collapsed') ?? '[]') as string[]); } catch { return new Set(); } });
  const toggleGroup = (id: string) => setCollapsed((c) => { const n = new Set(c); if (n.has(id)) n.delete(id); else n.add(id); try { localStorage.setItem('nav-collapsed', JSON.stringify([...n])); } catch { /* stockage indisponible */ } return n; });
  // Édition (officielle / communautaire) : lue côté serveur, jamais figée dans le code de l'interface.
  const [ed, setEd] = useState<EditionInfo | null>(null);
  const [upd, setUpd] = useState<{ available: boolean; latest: string | null; url: string | null } | null>(null);
  useEffect(() => { void loadEdition().then(setEd).catch(() => {}); }, []);
  useEffect(() => {
    if (me?.role !== 'admin' || !ed?.repo) return;
    api<{ available: boolean; latest: string | null; url: string | null }>('/update').then(setUpd).catch(() => {});
  }, [me?.role, ed?.repo]);
  useEffect(() => {
    if (me?.role !== 'admin') return;
    const check = () => api<{ node: { installed: { update: unknown }[] } | null; php: { installed: { update: unknown }[] } | null }>('/runtimes')
      .then((o) => setUpdates([...(o.node?.installed ?? []), ...(o.php?.installed ?? [])].filter((i) => i.update).length)).catch(() => {});
    void check();
    const t = setInterval(check, 600_000);
    return () => clearInterval(t);
  }, [me?.role]);

  const refresh = useCallback(async () => {
    try {
      setMe(await api<Me>('/auth/me'));
    } catch {
      setMe(null);
    }
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);

  if (me === undefined) return null;
  if (me === null) return <Login onLogin={setMe} />;

  const logout = async () => {
    await api('/auth/logout', 'POST').catch(() => {});
    setMe(null);
    navigate('/');
  };

  return (
    <AuthCtx.Provider value={{ me, refresh }}>
      <div className="app">
        <aside className="sidebar">
          <BrandMark />
          <nav className="nav">
            {groups.filter((g) => g.items.some((i) => (!i.admin || me.role === 'admin') && (!i.community || ed?.edition === 'community')) && (!g.admin || me.role === 'admin')).map((g) => {
              const items = g.items.filter((i) => (!i.admin || me.role === 'admin') && (!i.community || ed?.edition === 'community'));
              const active = items.some((i) => (i.end ? location.pathname === i.to : location.pathname.startsWith(i.to)));
              const closed = !!g.label && collapsed.has(g.id) && !active;
              return (
                <div key={g.id}>
                  {g.label && (
                    <button className="nav-group" onClick={() => toggleGroup(g.id)} aria-expanded={!closed}>
                      <span>{g.label}</span><span aria-hidden>{closed ? '▸' : '▾'}</span>
                    </button>
                  )}
                  {!closed && items.map((i) => (
                    <NavLink key={i.to} to={i.to} end={i.end}>
                      {i.label}{i.to === '/runtimes' && updates > 0 && <span className="soon" style={{ color: 'var(--warn)' }}>{updates}</span>}
                    </NavLink>
                  ))}
                </div>
              );
            })}
          </nav>
          <div className="spacer" />
          {ed?.donate && <a className="btn ghost" href={ed.donate} target="_blank" rel="noopener noreferrer" style={{ justifyContent: 'center' }}>❤ Soutenir le projet</a>}
          <button className="btn ghost" onClick={toggleTheme}>{theme === 'dark' ? '☀️ Thème clair' : '🌙 Thème sombre'}</button>
          <NavLink to="/account" style={{ padding: '8px 10px' }}>
            👤 {me.username} · {me.role === 'admin' ? 'Admin' : me.plan?.name ?? 'Sans plan'}{me.totp ? ' 🔐' : ''}
          </NavLink>
          <button className="btn ghost" onClick={logout}>Déconnexion</button>
        </aside>
        <main className="main">
          {upd?.available && (
            <div className="notice" style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
              <span>🎉 {ed?.brand?.name ?? 'Farbound Panel'} <strong>{upd.latest}</strong> est disponible (vous avez {ed?.version}). Installation automatique dans la nuit (si activée), ou tout de suite : <code>sudo farboundpanel upgrade</code></span>
              {upd.url && <a className="btn sm" href={upd.url} target="_blank" rel="noopener noreferrer">Notes de version</a>}
            </div>
          )}
          <Routes>
            <Route path="/" element={<Dashboard />} />
            <Route path="/sites" element={<Sites />} />
            <Route path="/sites/:id" element={<SiteDetail />} />
            <Route path="/databases" element={<Databases />} />
            <Route path="/databases/:id" element={<DatabaseExplorer />} />
            <Route path="/ftp" element={<Ftp />} />
            <Route path="/mail" element={<Mail />} />
            <Route path="/cron" element={<Cron />} />
            <Route path="/files" element={<FilesPage />} />
            {me.role === 'admin' && <Route path="/monitor" element={<Monitor />} />}
            {me.role === 'admin' && <Route path="/backups" element={<Backups />} />}
            <Route path="/activity" element={<Activity />} />
            <Route path="/account" element={<Account />} />
            {me.role === 'admin' && <Route path="/runtimes" element={<Runtimes />} />}
            {me.role === 'admin' && <Route path="/system" element={<System />} />}
            {me.role === 'admin' && <Route path="/security" element={<Security />} />}
            {me.role === 'admin' && <Route path="/about" element={<AboutPage />} />}
            {me.role === 'admin' && ed?.edition === 'community' && <Route path="/modules" element={<ModulesPage />} />}
            {me.role === 'admin' && <Route path="/accounts" element={<Accounts />} />}
            <Route path="*" element={<Navigate to="/" />} />
          </Routes>
        </main>
      </div>
    </AuthCtx.Provider>
  );
}
