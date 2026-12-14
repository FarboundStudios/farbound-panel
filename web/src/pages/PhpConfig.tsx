import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';

interface FnInfo { name: string; why: string }
interface Group { id: string; label: string; risk: 'high' | 'medium' | 'low'; hint: string; functions: FnInfo[] }
interface Preset { id: string; label: string; description: string; disabled: string[] }
interface Flavor { id: 'minimal' | 'common' | 'bulk'; label: string; description: string; extensions: string[] }
interface Config {
  disabled: string[]; memory_limit: string; upload_max_filesize: string; max_execution_time: number;
  max_input_vars: number; display_errors: boolean; timezone: string;
}
interface Data {
  version: string; flavor: Flavor['id'] | 'compiled'; config: Config; loaded: string[]; flavors: Flavor[]; help: Record<string, string>;
  groups: Group[]; presets: Preset[];
}

type Tab = 'ext' | 'fn' | 'ini';
const RISK = { high: 'danger', medium: '', low: '' } as const;

export default function PhpConfigModal({ minor, onClose, onChanged }: { minor: string; onClose: () => void; onChanged: () => void }) {
  const [data, setData] = useState<Data | null>(null);
  const [cfg, setCfg] = useState<Config | null>(null);
  const [tab, setTab] = useState<Tab>('ext');
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState('');
  const [extra, setExtra] = useState('');

  useEffect(() => {
    api<Data>(`/runtimes/php/${minor}/config`).then((d) => {
      setData(d); setCfg(d.config);
      const known = new Set(d.groups.flatMap((g) => g.functions.map((f) => f.name)));
      setExtra(d.config.disabled.filter((f) => !known.has(f)).join(', '));
    }).catch((e) => setError(e.message));
  }, [minor]);

  const known = useMemo(() => new Set(data?.groups.flatMap((g) => g.functions.map((f) => f.name)) ?? []), [data]);
  if (!data || !cfg) return <Shell onClose={onClose} title={`PHP ${minor}`}>{error ? <div className="error">{error}</div> : <div className="empty">Chargement…</div>}</Shell>;

  const disabled = new Set(cfg.disabled);
  const setDisabled = (names: string[]) => setCfg({ ...cfg, disabled: [...new Set(names)].sort() });
  const toggle = (name: string) => { const s = new Set(disabled); if (s.has(name)) s.delete(name); else s.add(name); setDisabled([...s]); };
  const extras = extra.split(/[\s,]+/).filter(Boolean);
  const withExtras = (c: Config): Config => ({ ...c, disabled: [...new Set([...c.disabled.filter((f) => known.has(f)), ...extras])].sort() });

  const save = async () => {
    setBusy(true); setError(''); setSaved('');
    try {
      await api(`/runtimes/php/${minor}/config`, 'PUT', withExtras(cfg));
      setSaved('Enregistré : php-fpm a été relancé avec la nouvelle configuration.');
      onChanged();
    } catch (e) { setError((e as Error).message); }
    setBusy(false);
  };

  const switchFlavor = async (f: Flavor) => {
    if (!confirm(`Passer PHP ${data.version} au paquet « ${f.label} » ?\nLe même build est retéléchargé avec un autre jeu d’extensions, puis php-fpm est relancé.`)) return;
    setBusy(true); setError('');
    try { await api(`/runtimes/php/${data.version}/flavor`, 'POST', { flavor: f.id }); onChanged(); onClose(); } catch (e) { setError((e as Error).message); }
    setBusy(false);
  };

  const q = search.trim().toLowerCase();
  const loadedSet = new Set(data.loaded);
  const current = data.flavors.find((f) => f.id === data.flavor);
  const nDisabled = withExtras(cfg).disabled.length;

  return (
    <Shell onClose={onClose} title={`PHP ${data.version}`}>
      <div className="tabs">
        <button className={tab === 'ext' ? 'active' : ''} onClick={() => setTab('ext')}>Extensions</button>
        <button className={tab === 'fn' ? 'active' : ''} onClick={() => setTab('fn')}>Fonctions ({nDisabled} interdite{nDisabled > 1 ? 's' : ''})</button>
        <button className={tab === 'ini' ? 'active' : ''} onClick={() => setTab('ini')}>Réglages</button>
      </div>
      {error && <div className="error">{error}</div>}

      {tab === 'ext' && (
        <>
          <p className="sub" style={{ color: 'var(--muted)', marginBottom: 12 }}>
            Les extensions sont intégrées au binaire PHP : on les choisit par <strong>paquet</strong>. Changer de paquet retélécharge ce même build avec un autre jeu d’extensions (quelques secondes, sans toucher à vos sites).
          </p>
          <div className="grid" style={{ marginBottom: 14 }}>
            {data.flavors.map((f) => {
              const isCur = f.id === data.flavor;
              const add = f.extensions.filter((e) => !loadedSet.has(e));
              const del = data.loaded.filter((e) => !f.extensions.includes(e) && !['core', 'date', 'hash', 'json', 'pcre', 'random', 'reflection', 'spl', 'standard', 'zend opcache'].includes(e));
              return (
                <div key={f.id} className="card" style={isCur ? { borderColor: 'var(--primary)' } : undefined}>
                  <div className="actions" style={{ justifyContent: 'space-between' }}>
                    <strong>{f.label}</strong>
                    {isCur ? <span className="badge ok">Installé</span> : <button className="btn sm primary" disabled={busy} onClick={() => switchFlavor(f)}>Passer à ce paquet</button>}
                  </div>
                  <div className="sub" style={{ color: 'var(--muted)', margin: '6px 0' }}>{f.description}</div>
                  {!isCur && (add.length > 0 || del.length > 0) && (
                    <div style={{ fontSize: 12.5 }}>
                      {add.length > 0 && <div style={{ color: 'var(--ok)' }}>+ {add.join(', ')}</div>}
                      {del.length > 0 && <div style={{ color: 'var(--danger)' }}>− {del.join(', ')}</div>}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          <h3 style={{ margin: '8px 0' }}>Extensions actives ({data.loaded.length}) — {data.flavor === 'compiled' ? 'compilé sur ce serveur' : `paquet « ${current?.label} »`}</h3>
          <input placeholder="Rechercher une extension…" value={search} onChange={(e) => setSearch(e.target.value)} style={{ marginBottom: 10 }} />
          <div className="grid cols-2" style={{ gap: 6 }}>
            {data.loaded.filter((e) => !q || e.includes(q) || (data.help[e] ?? '').toLowerCase().includes(q)).map((e) => (
              <div key={e} style={{ display: 'flex', gap: 8, alignItems: 'baseline' }}>
                <span className="badge ok mono">{e}</span><span className="sub" style={{ color: 'var(--muted)', fontSize: 12.5 }}>{data.help[e] ?? ''}</span>
              </div>
            ))}
          </div>
        </>
      )}

      {tab === 'fn' && (
        <>
          <p className="sub" style={{ color: 'var(--muted)', marginBottom: 10 }}>
            Cochée = fonction <strong>autorisée</strong>. Décochez celles que vos sites n’ont pas à utiliser : si un site est piraté, il ne pourra pas s’en servir. S’applique à tous les sites PHP {minor}.
          </p>
          <div className="actions" style={{ marginBottom: 12 }}>
            {data.presets.map((p) => (
              <button key={p.id} className="btn sm" title={p.description} onClick={() => { setDisabled(p.disabled); setExtra(''); }}>{p.label}</button>
            ))}
          </div>
          <input placeholder="Rechercher une fonction…" value={search} onChange={(e) => setSearch(e.target.value)} style={{ marginBottom: 12 }} />
          {data.groups.map((g) => {
            const fns = g.functions.filter((f) => !q || f.name.includes(q) || f.why.toLowerCase().includes(q));
            if (fns.length === 0) return null;
            const allowed = g.functions.filter((f) => !disabled.has(f.name)).length;
            return (
              <div key={g.id} className="card" style={{ marginBottom: 10, padding: 12 }}>
                <div className="actions" style={{ justifyContent: 'space-between' }}>
                  <strong>{g.label} <span className={`badge ${RISK[g.risk]}`}>{g.risk === 'high' ? 'risque élevé' : g.risk === 'medium' ? 'risque moyen' : 'risque faible'}</span></strong>
                  <span className="actions">
                    <span className="sub" style={{ color: 'var(--muted)' }}>{allowed}/{g.functions.length} autorisées</span>
                    <button className="btn sm" onClick={() => setDisabled([...disabled, ...g.functions.map((f) => f.name)])}>Tout interdire</button>
                    <button className="btn sm" onClick={() => setDisabled([...disabled].filter((n) => !g.functions.some((f) => f.name === n)))}>Tout autoriser</button>
                  </span>
                </div>
                <div className="sub" style={{ color: 'var(--muted)', margin: '4px 0 8px' }}>{g.hint}</div>
                <div className="grid cols-2" style={{ gap: 2 }}>
                  {fns.map((f) => (
                    <label key={f.name} className="check" style={{ marginBottom: 2 }} title={f.why}>
                      <input type="checkbox" checked={!disabled.has(f.name)} onChange={() => toggle(f.name)} />
                      <span className="mono" style={disabled.has(f.name) ? { color: 'var(--danger)', textDecoration: 'line-through' } : undefined}>{f.name}</span>
                      <span className="sub" style={{ color: 'var(--muted)', fontSize: 12 }}>{f.why}</span>
                    </label>
                  ))}
                </div>
              </div>
            );
          })}
          <label className="field"><span>Autres fonctions à interdire (séparées par des virgules)</span>
            <input value={extra} placeholder="ex. highlight_file, show_source" onChange={(e) => setExtra(e.target.value)} /></label>
          <p className="sub" style={{ color: 'var(--muted)' }}>Si un site affiche « Call to undefined function » ou refuse de s’installer, une fonction nécessaire est interdite : recochez-la ici.</p>
        </>
      )}

      {tab === 'ini' && (
        <div className="grid cols-2">
          <label className="field"><span>memory_limit (mémoire max. par requête)</span><input value={cfg.memory_limit} onChange={(e) => setCfg({ ...cfg, memory_limit: e.target.value })} /></label>
          <label className="field"><span>upload_max_filesize / post_max_size</span><input value={cfg.upload_max_filesize} onChange={(e) => setCfg({ ...cfg, upload_max_filesize: e.target.value })} /></label>
          <label className="field"><span>max_execution_time (secondes, 0 = illimité)</span><input type="number" value={cfg.max_execution_time} onChange={(e) => setCfg({ ...cfg, max_execution_time: Number(e.target.value) })} /></label>
          <label className="field"><span>max_input_vars</span><input type="number" value={cfg.max_input_vars} onChange={(e) => setCfg({ ...cfg, max_input_vars: Number(e.target.value) })} /></label>
          <label className="field"><span>Fuseau horaire</span><input value={cfg.timezone} onChange={(e) => setCfg({ ...cfg, timezone: e.target.value })} /></label>
          <label className="check" style={{ alignSelf: 'end' }}><input type="checkbox" checked={cfg.display_errors} onChange={(e) => setCfg({ ...cfg, display_errors: e.target.checked })} />
            Afficher les erreurs à l’écran (à éviter en production)</label>
        </div>
      )}

      {tab !== 'ext' && (
        <div className="actions" style={{ marginTop: 14, justifyContent: 'flex-end' }}>
          {saved && <span style={{ color: 'var(--ok)' }}>{saved}</span>}
          <button className="btn primary" disabled={busy} onClick={save}>{busy ? 'Enregistrement…' : 'Enregistrer et relancer php-fpm'}</button>
        </div>
      )}
    </Shell>
  );
}

function Shell({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="card modal" style={{ width: 'min(860px, 100%)' }} onClick={(e) => e.stopPropagation()}>
        <div className="actions" style={{ justifyContent: 'space-between', marginBottom: 12 }}>
          <h2>{title} — configuration</h2>
          <button className="btn sm ghost" onClick={onClose}>✕ Fermer</button>
        </div>
        {children}
      </div>
    </div>
  );
}
