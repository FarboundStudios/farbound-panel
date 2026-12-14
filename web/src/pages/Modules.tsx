import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, fmtBytes } from '../api';

type Field =
  | { key: string; type: 'select'; label: string; default?: string; options: { value: string; label?: string }[] }
  | { key: string; type: 'number'; label: string; default: number; min?: number; max?: number }
  | { key: string; type: 'port'; label: string; default: number; protocol: string }
  | { key: string; type: 'string'; label: string; default: string }
  | { key: string; type: 'boolean'; label: string; default: boolean };
interface Req { bin: string; hint: string; installer: string | null; present: boolean }
interface ModuleInfo { id: string; name: string; version: string; author: string; description: string; icon: string; homepage: string; fields: Field[]; requires: Req[]; commands: string[]; source?: string; instances?: number }
interface Catalog { installed: ModuleInfo[]; available: ModuleInfo[]; systemAvailable: boolean }
interface Inst {
  id: number; name: string; module_id: string; module: { name: string; icon: string; fields: Field[] } | null; values: Record<string, string>;
  autostart: boolean; install_state: string; error: string; ports: string[]; running: boolean; startedAt: number | null; usage: { ramBytes: number; cpuPercent: number } | null;
}
interface Line { t: number; s: 'out' | 'err' | 'sys'; m: string }
interface Entry { name: string; type: 'dir' | 'file' | 'link'; size: number }

const dur = (ms: number) => { const s = Math.floor(ms / 1000), d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60); return d ? `${d} j ${h} h` : h ? `${h} h ${m} min` : `${m} min`; };

/** Modules : serveurs de jeu et applications installables, développés par la communauté (édition GitHub). */
export default function ModulesPage() {
  const [cat, setCat] = useState<Catalog | null>(null);
  const [insts, setInsts] = useState<Inst[]>([]);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');
  const [open, setOpen] = useState<number | null>(null);
  const [creating, setCreating] = useState<ModuleInfo | null>(null);
  const [url, setUrl] = useState('');
  const [sha, setSha] = useState('');
  const [busy, setBusy] = useState('');

  const load = async () => {
    try { const [c, i] = await Promise.all([api<Catalog>('/modules'), api<Inst[]>('/modules/instances')]); setCat(c); setInsts(i); setError(''); }
    catch (e) { setError((e as Error).message); }
  };
  useEffect(() => { void load(); const t = setInterval(load, 5000); return () => clearInterval(t); }, []);

  const act = async (label: string, fn: () => Promise<unknown>, ok = '') => {
    setBusy(label); setError(''); setInfo('');
    try { await fn(); if (ok) setInfo(ok); await load(); } catch (e) { setError((e as Error).message); }
    setBusy('');
  };

  if (!cat) return <div className="empty">{error || 'Chargement…'}</div>;
  const current = insts.find((i) => i.id === open) ?? null;

  return (
    <>
      <div className="topbar"><div><h1>Modules</h1><div className="sub">Serveurs de jeu et applications créés par la communauté : Minecraft, Garry’s Mod…</div></div></div>
      {error && <div className="error">{error}</div>}
      {info && <div style={{ color: 'var(--ok)', marginBottom: 10 }}>{info}</div>}

      {current ? (
        <InstancePanel inst={current} onBack={() => setOpen(null)} reload={load} act={act} />
      ) : (
        <>
          <div className="card" style={{ marginBottom: 16 }}>
            <h2 style={{ marginBottom: 8 }}>Mes instances</h2>
            {insts.length === 0 ? <div className="empty">Aucune instance. Installez un module ci-dessous, puis créez-en une.</div> : (
              <table>
                <thead><tr><th>Instance</th><th>Module</th><th>État</th><th>Ressources</th><th>Ports</th><th /></tr></thead>
                <tbody>{insts.map((i) => (
                  <tr key={i.id}>
                    <td><strong>{i.name}</strong></td>
                    <td>{i.module?.icon} {i.module?.name ?? i.module_id}</td>
                    <td>{i.install_state === 'installing' ? <span className="badge">Installation…</span> : i.install_state === 'failed' ? <span className="badge danger" title={i.error}>Échec</span> : i.running ? <span className="badge ok"><span className="dot" />En marche {i.startedAt ? dur(Date.now() - i.startedAt) : ''}</span> : <span className="badge">Arrêté</span>}</td>
                    <td className="mono">{i.usage ? `${i.usage.cpuPercent} % · ${fmtBytes(i.usage.ramBytes)}` : '—'}</td>
                    <td className="mono">{i.ports.join(', ') || '—'}</td>
                    <td><div className="actions" style={{ justifyContent: 'flex-end' }}>
                      {i.install_state === 'ready' && (i.running
                        ? <button className="btn sm" disabled={!!busy} onClick={() => act('stop', () => api(`/modules/instances/${i.id}/stop`, 'POST'))}>Arrêter</button>
                        : <button className="btn sm primary" disabled={!!busy} onClick={() => act('start', () => api(`/modules/instances/${i.id}/start`, 'POST'))}>Démarrer</button>)}
                      <button className="btn sm" onClick={() => setOpen(i.id)}>Gérer</button>
                    </div></td>
                  </tr>
                ))}</tbody>
              </table>
            )}
          </div>

          <div className="card" style={{ marginBottom: 16 }}>
            <h2 style={{ marginBottom: 8 }}>Modules installés</h2>
            {cat.installed.length === 0 ? <div className="empty">Aucun module installé.</div> : (
              <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))' }}>
                {cat.installed.map((m) => <ModuleCard key={m.id} m={m}
                  action={<><button className="btn sm primary" onClick={() => setCreating(m)}>Créer une instance</button>
                    <button className="btn sm danger" disabled={!!m.instances} title={m.instances ? 'Supprimez d’abord ses instances' : ''} onClick={() => confirm(`Retirer le module « ${m.name} » ?`) && act('rm', () => api(`/modules/${m.id}`, 'DELETE'))}>Retirer</button></>} />)}
              </div>
            )}
          </div>

          <div className="card" style={{ marginBottom: 16 }}>
            <h2 style={{ marginBottom: 8 }}>Ajouter un module</h2>
            {cat.available.length > 0 && (
              <>
                <h3 style={{ marginTop: 0 }}>Fournis avec le panel</h3>
                <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', marginBottom: 16 }}>
                  {cat.available.map((m) => <ModuleCard key={m.id} m={m}
                    action={<button className="btn sm primary" disabled={!!busy} onClick={() => act('inst', () => api('/modules/install-bundled', 'POST', { id: m.id }), `Module « ${m.name} » installé.`)}>Installer</button>} />)}
                </div>
              </>
            )}
            <h3 style={{ marginTop: 0 }}>Depuis une adresse (archive .zip ou .tar.gz)</h3>
            <p className="sub" style={{ color: 'var(--warn)' }}>⚠ Un module exécute des commandes sur votre serveur avec les droits du panel, comme un site. N’installez que des modules dont vous faites confiance à l’auteur : lisez son <span className="mono">module.json</span> avant (les commandes sont affichées sur sa carte une fois installé).</p>
            <form onSubmit={(e: FormEvent) => { e.preventDefault(); void act('url', () => api('/modules/install-url', 'POST', { url, sha256: sha || undefined }), 'Module installé.').then(() => { setUrl(''); setSha(''); }); }}>
              <div className="row">
                <label className="field" style={{ flex: 3 }}><span>Adresse https://… (ex. archive d’un dépôt GitHub)</span><input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://github.com/utilisateur/mon-module/archive/refs/heads/main.zip" required /></label>
                <label className="field" style={{ flex: 2 }}><span>SHA-256 de l’archive (conseillé)</span><input value={sha} onChange={(e) => setSha(e.target.value)} maxLength={64} className="mono" /></label>
              </div>
              <button className="btn" disabled={!!busy}>{busy === 'url' ? 'Téléchargement…' : 'Installer le module'}</button>
            </form>
            <p className="sub" style={{ color: 'var(--muted)', marginTop: 10 }}>Vous voulez créer votre propre module ? Un simple fichier <span className="mono">module.json</span> suffit — voir <span className="mono">docs/MODULES.md</span> et le module d’exemple « Exemple minimal ».</p>
          </div>
        </>
      )}

      {creating && <CreateInstance m={creating} onClose={() => setCreating(null)} onCreated={(i, notes) => { setCreating(null); setOpen(i.id); setInfo(notes.join(' ')); void load(); }} reload={load} />}
    </>
  );
}

function ModuleCard({ m, action }: { m: ModuleInfo; action: React.ReactNode }) {
  const [show, setShow] = useState(false);
  return (
    <div className="card" style={{ padding: 14 }}>
      <div style={{ fontSize: 28 }}>{m.icon}</div>
      <strong>{m.name}</strong> <span className="badge">v{m.version}</span>
      <div className="sub" style={{ color: 'var(--muted)', margin: '4px 0 8px' }}>{m.description}{m.author && ` — ${m.author}`}</div>
      {m.requires.map((r) => <div key={r.bin} className="sub" style={{ color: r.present ? 'var(--ok)' : 'var(--warn)' }}>{r.present ? '✔' : '⚠'} {r.bin}{!r.present && r.hint ? ` — ${r.hint}` : ''}</div>)}
      <div className="actions" style={{ marginTop: 10 }}>{action}<button className="btn sm" onClick={() => setShow(!show)}>{show ? 'Masquer' : 'Commandes'}</button></div>
      {show && <pre className="mono" style={{ whiteSpace: 'pre-wrap', fontSize: 12, marginTop: 8 }}>{m.commands.join('\n')}</pre>}
    </div>
  );
}

function FieldInput({ f, value, onChange }: { f: Field; value: string; onChange: (v: string) => void }) {
  if (f.type === 'select') return <select value={value} onChange={(e) => onChange(e.target.value)}>{f.options.map((o) => <option key={o.value} value={o.value}>{o.label ?? o.value}</option>)}</select>;
  if (f.type === 'boolean') return <label className="check"><input type="checkbox" checked={value === 'true'} onChange={(e) => onChange(String(e.target.checked))} />{f.label}</label>;
  return <input type={f.type === 'string' ? 'text' : 'number'} value={value} min={'min' in f ? f.min : undefined} max={'max' in f ? f.max : undefined} onChange={(e) => onChange(e.target.value)} />;
}
const defaults = (fields: Field[]) => Object.fromEntries(fields.map((f) => [f.key, f.type === 'select' ? (f.default ?? f.options[0]!.value) : String(f.default)]));

function CreateInstance({ m, onClose, onCreated, reload }: { m: ModuleInfo; onClose: () => void; onCreated: (i: Inst, notes: string[]) => void; reload: () => Promise<void> }) {
  const [name, setName] = useState(m.name);
  const [values, setValues] = useState<Record<string, string>>(defaults(m.fields));
  const [autostart, setAutostart] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const missing = m.requires.filter((r) => !r.present);
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setError('');
    try { const r = await api<Inst & { notes: string[] }>('/modules/instances', 'POST', { module_id: m.id, name, values, autostart }); onCreated(r, r.notes); }
    catch (er) { setError((er as Error).message); setBusy(false); }
  };
  const installDep = async (r: Req) => {
    setMsg(`Installation de ${r.bin}… (quelques minutes)`);
    try { await api('/sys/install', 'POST', { component: r.installer }); setMsg('Installation lancée : suivez-la dans Système → Tâches. Revenez ici ensuite.'); void reload(); }
    catch (er) { setMsg((er as Error).message); }
  };
  return (
    <div className="modal-bg" onMouseDown={onClose}>
      <form className="card modal" onMouseDown={(e) => e.stopPropagation()} onSubmit={submit} style={{ maxHeight: '90vh', overflow: 'auto' }}>
        <h2>{m.icon} Nouvelle instance — {m.name}</h2>
        {missing.map((r) => (
          <div key={r.bin} className="error" style={{ marginBottom: 8 }}>« {r.bin} » est introuvable sur le serveur. {r.hint}
            {r.installer && <> <button type="button" className="btn sm" onClick={() => void installDep(r)}>Installer {r.bin}</button></>}</div>
        ))}
        {msg && <div className="sub">{msg}</div>}
        <label className="field"><span>Nom de l’instance</span><input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} required /></label>
        {m.fields.map((f) => f.type === 'boolean'
          ? <div key={f.key} style={{ margin: '6px 0' }}><FieldInput f={f} value={values[f.key]!} onChange={(v) => setValues({ ...values, [f.key]: v })} /></div>
          : <label key={f.key} className="field"><span>{f.label}{f.type === 'port' ? ` (${f.protocol})` : ''}</span><FieldInput f={f} value={values[f.key]!} onChange={(v) => setValues({ ...values, [f.key]: v })} /></label>)}
        <label className="check"><input type="checkbox" checked={autostart} onChange={(e) => setAutostart(e.target.checked)} />Démarrer automatiquement avec le panel</label>
        {error && <div className="error">{error}</div>}
        <div className="actions" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={onClose}>Annuler</button>
          <button className="btn primary" disabled={busy || missing.length > 0}>{busy ? 'Création…' : 'Créer et installer'}</button>
        </div>
      </form>
    </div>
  );
}

function InstancePanel({ inst, onBack, reload, act }: { inst: Inst; onBack: () => void; reload: () => Promise<void>; act: (l: string, fn: () => Promise<unknown>, ok?: string) => Promise<void> }) {
  const [tab, setTab] = useState<'console' | 'files' | 'settings'>('console');
  const base = `/modules/instances/${inst.id}`;
  return (
    <>
      <div className="actions" style={{ marginBottom: 12 }}>
        <button className="btn" onClick={onBack}>← Retour</button>
        <h2 style={{ margin: 0 }}>{inst.module?.icon} {inst.name}</h2>
        {inst.install_state === 'ready' && (inst.running
          ? <><button className="btn" onClick={() => act('r', () => api(`${base}/restart`, 'POST'))}>Redémarrer</button><button className="btn" onClick={() => act('s', () => api(`${base}/stop`, 'POST'))}>Arrêter</button></>
          : <button className="btn primary" onClick={() => act('s', () => api(`${base}/start`, 'POST'))}>Démarrer</button>)}
        <button className="btn danger" onClick={() => confirm(`Supprimer l’instance « ${inst.name} » et TOUS ses fichiers ? Cette action est irréversible.`) && act('d', async () => { await api(base, 'DELETE'); onBack(); })}>Supprimer</button>
      </div>
      {inst.install_state === 'failed' && <div className="error">Installation échouée : {inst.error}</div>}
      <div className="tabs">{(['console', 'files', 'settings'] as const).map((t) => <button key={t} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>{t === 'console' ? 'Console' : t === 'files' ? 'Fichiers' : 'Réglages'}</button>)}</div>
      {tab === 'console' && <InstanceConsole inst={inst} />}
      {tab === 'files' && <InstanceFiles base={base} />}
      {tab === 'settings' && <InstanceSettings inst={inst} reload={reload} />}
    </>
  );
}

function InstanceConsole({ inst }: { inst: Inst }) {
  const [lines, setLines] = useState<Line[]>([]);
  const [cmd, setCmd] = useState('');
  const [err, setErr] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  useEffect(() => {
    const es = new EventSource(`/api/modules/instances/${inst.id}/logs`);
    es.addEventListener('backlog', (e) => setLines(JSON.parse((e as MessageEvent).data)));
    es.addEventListener('log', (e) => setLines((p) => [...p, JSON.parse((e as MessageEvent).data)].slice(-2000)));
    return () => es.close();
  }, [inst.id]);
  useEffect(() => { if (stick.current && box.current) box.current.scrollTop = box.current.scrollHeight; }, [lines]);
  const send = async (e: FormEvent) => {
    e.preventDefault(); if (!cmd.trim()) return;
    try { await api(`/modules/instances/${inst.id}/input`, 'POST', { line: cmd }); setCmd(''); setErr(''); } catch (er) { setErr((er as Error).message); }
  };
  return (
    <>
      <div ref={box} className="console mono" onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40; }}>
        {lines.length === 0 && <span className="ts">Aucune sortie pour le moment.</span>}
        {lines.map((l, i) => <div key={i} className={l.s}><span className="ts">{new Date(l.t).toLocaleTimeString()}</span>{l.m}</div>)}
      </div>
      <form className="actions" style={{ marginTop: 8 }} onSubmit={send}>
        <input className="mono" style={{ flex: 1 }} value={cmd} onChange={(e) => setCmd(e.target.value)} placeholder={inst.running ? 'Commande envoyée au programme (ex. say bonjour)' : 'Démarrez l’instance pour envoyer des commandes'} disabled={!inst.running} />
        <button className="btn" disabled={!inst.running}>Envoyer</button>
      </form>
      {err && <div className="error">{err}</div>}
    </>
  );
}

function InstanceFiles({ base }: { base: string }) {
  const [dir, setDir] = useState('');
  const [entries, setEntries] = useState<Entry[]>([]);
  const [edit, setEdit] = useState<{ path: string; content: string } | null>(null);
  const [error, setError] = useState('');
  const join = (a: string, b: string) => (a ? `${a}/${b}` : b);
  const load = (d = dir) => api<{ entries: Entry[] }>(`${base}/files?path=${encodeURIComponent(d)}`).then((r) => { setEntries(r.entries); setDir(d); setError(''); }).catch((e) => setError(e.message));
  useEffect(() => { void load(''); }, [base]);
  const open = async (e: Entry) => {
    const p = join(dir, e.name);
    if (e.type === 'dir') return load(p);
    if (e.type === 'link') return;
    try { setEdit({ path: p, content: (await api<{ content: string }>(`${base}/files/content?path=${encodeURIComponent(p)}`)).content }); } catch (er) { setError((er as Error).message); }
  };
  return (
    <div className="card">
      <div className="mono" style={{ marginBottom: 8 }}>/{dir}{dir && <button className="btn sm" style={{ marginLeft: 8 }} onClick={() => void load(dir.split('/').slice(0, -1).join('/'))}>↑ Dossier parent</button>}</div>
      {error && <div className="error">{error}</div>}
      {edit ? (
        <>
          <div className="mono">{edit.path}</div>
          <textarea className="mono" style={{ width: '100%', minHeight: 360 }} value={edit.content} onChange={(e) => setEdit({ ...edit, content: e.target.value })} />
          <div className="actions"><button className="btn primary" onClick={async () => { try { await api(`${base}/files/content`, 'PUT', edit); setEdit(null); } catch (er) { setError((er as Error).message); } }}>Enregistrer</button><button className="btn" onClick={() => setEdit(null)}>Fermer</button></div>
          <p className="sub" style={{ color: 'var(--muted)' }}>Redémarrez l’instance pour appliquer les changements.</p>
        </>
      ) : (
        <table><tbody>{entries.map((e) => (
          <tr key={e.name}>
            <td><a href="#" onClick={(ev) => { ev.preventDefault(); void open(e); }}>{e.type === 'dir' ? '📁' : e.type === 'link' ? '🔗' : '📄'} {e.name}</a></td>
            <td style={{ textAlign: 'right' }}>{e.type === 'file' ? fmtBytes(e.size) : ''}</td>
            <td style={{ textAlign: 'right' }}><button className="btn sm danger" onClick={async () => { if (!confirm(`Supprimer « ${e.name} » ?`)) return; try { await api(`${base}/files`, 'DELETE', { path: join(dir, e.name) }); await load(); } catch (er) { setError((er as Error).message); } }}>Supprimer</button></td>
          </tr>
        ))}</tbody></table>
      )}
    </div>
  );
}

function InstanceSettings({ inst, reload }: { inst: Inst; reload: () => Promise<void> }) {
  const fields = inst.module?.fields ?? [];
  const [values, setValues] = useState<Record<string, string>>({ ...defaults(fields), ...inst.values });
  const [autostart, setAutostart] = useState(inst.autostart);
  const [msg, setMsg] = useState('');
  const save = async () => {
    setMsg('');
    try { await api(`/modules/instances/${inst.id}`, 'PATCH', { values, autostart }); setMsg('Réglages enregistrés (ils s’appliquent au prochain démarrage).'); await reload(); }
    catch (e) { setMsg((e as Error).message); }
  };
  return (
    <div className="card">
      {inst.running && <p className="sub" style={{ color: 'var(--warn)' }}>Arrêtez l’instance pour modifier ses réglages.</p>}
      <p className="sub" style={{ color: 'var(--muted)' }}>Seule la configuration de lancement change ici : les fichiers déjà téléchargés (ex. la version du jeu) ne sont pas réinstallés.</p>
      {fields.map((f) => f.type === 'boolean'
        ? <div key={f.key} style={{ margin: '6px 0' }}><FieldInput f={f} value={values[f.key]!} onChange={(v) => setValues({ ...values, [f.key]: v })} /></div>
        : <label key={f.key} className="field"><span>{f.label}</span><FieldInput f={f} value={values[f.key]!} onChange={(v) => setValues({ ...values, [f.key]: v })} /></label>)}
      <label className="check"><input type="checkbox" checked={autostart} onChange={(e) => setAutostart(e.target.checked)} />Démarrer automatiquement avec le panel</label>
      <div className="actions" style={{ marginTop: 10 }}><button className="btn primary" disabled={inst.running} onClick={() => void save()}>Enregistrer</button></div>
      {msg && <p className="sub">{msg}</p>}
    </div>
  );
}
