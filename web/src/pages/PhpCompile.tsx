import { useEffect, useRef, useState } from 'react';
import { api } from '../api';

interface BuildState { running: boolean; version: string | null; step: string; ok: boolean | null; lines: string[] }
interface Data {
  supported: boolean; ready: boolean; state: BuildState; catalog: Record<string, string>; presets: Record<string, string[]>;
  latest: { minor: string; version: string; security: boolean }[]; installed: { version: string; flavor: string }[]; free: { free: number } | null;
}
interface Job { state: 'running' | 'done' | 'failed'; log: string }
const PRESET_LABEL: Record<string, string> = { minimal: 'Minimal', common: 'Standard', bulk: 'Complet' };
const DEFAULT_EXT = ['bcmath', 'ctype', 'curl', 'dom', 'fileinfo', 'filter', 'gd', 'iconv', 'mbstring', 'mysqli', 'mysqlnd', 'opcache', 'openssl', 'pcntl', 'pdo', 'pdo_mysql', 'phar', 'posix', 'session', 'simplexml', 'sockets', 'tokenizer', 'xml', 'xmlreader', 'xmlwriter', 'zip', 'zlib'];

/** Compilation de PHP depuis les sources : n'importe quelle version publiée sur php.net, avec les extensions de son choix. */
export function PhpCompile({ prefillVersion, prefillFlavor, onDone }: { prefillVersion?: string; prefillFlavor?: string; onDone: () => void }) {
  const [d, setD] = useState<Data | null>(null);
  const [version, setVersion] = useState(prefillVersion ?? '');
  const [exts, setExts] = useState<Set<string>>(new Set(DEFAULT_EXT));
  const [error, setError] = useState('');
  const [toolsJob, setToolsJob] = useState<string | null>(null);
  const [toolsLog, setToolsLog] = useState<Job | null>(null);
  const box = useRef<HTMLPreElement>(null);

  const load = () => api<Data>('/runtimes/php/build').then((r) => { setD(r); setVersion((v) => v || r.latest[0]?.version || ''); }).catch((e) => setError(e.message));
  useEffect(() => { void load(); }, []);
  useEffect(() => { if (prefillVersion) setVersion(prefillVersion); }, [prefillVersion]);
  // Reprend les extensions du paquet actuellement installé (un build « compilé » garde la sélection recommandée).
  useEffect(() => { if (d && prefillFlavor && d.presets[prefillFlavor]) setExts(new Set(d.presets[prefillFlavor])); }, [prefillFlavor, prefillVersion, d?.presets]);

  const running = d?.state.running;
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => api<{ state: BuildState }>('/runtimes/php/build').then((r) => { setD((p) => (p ? { ...p, state: r.state } : p)); if (!r.state.running) { void load(); onDone(); } }).catch(() => undefined), 2000);
    return () => clearInterval(t);
  }, [running]);
  useEffect(() => { if (box.current) box.current.scrollTop = box.current.scrollHeight; }, [d?.state.lines.length, toolsLog?.log]);

  useEffect(() => {
    if (!toolsJob) return;
    const t = setInterval(async () => {
      try { const j = await api<Job>(`/sys/jobs/${toolsJob}`); setToolsLog(j); if (j.state !== 'running') { clearInterval(t); void load(); } } catch { /* nouvel essai */ }
    }, 2000);
    return () => clearInterval(t);
  }, [toolsJob]);

  if (!d) return <div className="card" style={{ marginTop: 16 }}><div className="empty">{error || 'Chargement…'}</div></div>;
  if (!d.supported) return null;

  const installTools = async () => { setError(''); try { setToolsJob((await api<{ job: string }>('/sys/install', 'POST', { component: 'buildtools' })).job); } catch (e) { setError((e as Error).message); } };
  const start = async () => {
    setError('');
    if (!confirm(`Compiler PHP ${version} avec ${exts.size} extension(s) ?\nLa compilation prend plusieurs minutes et utilise le processeur du serveur (priorité basse : vos sites continuent de répondre).`)) return;
    try { await api('/runtimes/php/build', 'POST', { version, extensions: [...exts] }); await load(); } catch (e) { setError((e as Error).message); }
  };
  const toggle = (e: string) => setExts((s) => { const n = new Set(s); if (n.has(e)) n.delete(e); else n.add(e); return n; });
  const st = d.state;
  const known = d.installed.find((i) => i.version === version);

  return (
    <div className="card" style={{ marginTop: 16 }} id="compiler">
      <h2>🛠 Compiler PHP depuis les sources</h2>
      <p className="sub" style={{ color: 'var(--muted)', margin: '6px 0 12px' }}>
        Pour une version plus récente que les builds téléchargeables (par exemple un correctif de sécurité sorti hier), ou pour choisir précisément les extensions.
        Les sources sont téléchargées sur php.net puis <strong>vérifiées par leur somme SHA-256</strong> avant la compilation ; rien n’est compilé si elle ne correspond pas.
      </p>
      {error && <div className="error">{error}</div>}

      {!d.ready ? (
        <>
          <div className="notice">Les outils de compilation (compilateur, static-php-cli) ne sont pas encore installés sur ce serveur. Installation unique : environ 5 minutes et 1 Go de disque.</div>
          <button className="btn primary" disabled={!!toolsJob && toolsLog?.state !== 'failed'} onClick={installTools}>{toolsJob && toolsLog?.state === 'running' ? 'Installation en cours…' : 'Installer les outils de compilation'}</button>
          {toolsLog && <pre ref={box} className="console" style={{ height: 200, marginTop: 10 }}>{toolsLog.log}</pre>}
        </>
      ) : (
        <>
          <div className="row">
            <label className="field"><span>Version à compiler</span>
              <input value={version} list="php-latest" onChange={(e) => setVersion(e.target.value.trim())} placeholder="8.5.12" className="mono" />
              <datalist id="php-latest">{d.latest.map((l) => <option key={l.version} value={l.version}>{`PHP ${l.minor}${l.security ? ' (sécurité)' : ''}`}</option>)}</datalist></label>
            <div className="field"><span>Dernières versions sur php.net</span>
              <div className="actions">{d.latest.map((l) => <button key={l.version} className="btn sm" onClick={() => setVersion(l.version)}>{l.version}{l.security ? ' 🔒' : ''}</button>)}</div></div>
          </div>
          {known && <div className="notice">PHP {version} est déjà installé ({known.flavor === 'compiled' ? 'compilé' : `paquet ${PRESET_LABEL[known.flavor] ?? known.flavor}`}) : la compilation le <strong>remplacera</strong>.</div>}

          <div className="actions" style={{ margin: '8px 0' }}>
            <span className="sub" style={{ color: 'var(--muted)' }}>Préréglages :</span>
            {Object.entries(d.presets).map(([k, list]) => <button key={k} className="btn sm" onClick={() => setExts(new Set(list))}>{PRESET_LABEL[k] ?? k}</button>)}
            <button className="btn sm" onClick={() => setExts(new Set(DEFAULT_EXT))}>Recommandé (WordPress, Laravel)</button>
            <button className="btn sm" onClick={() => setExts(new Set())}>Tout décocher</button>
          </div>
          <div className="grid cols-4" style={{ gap: 2, maxHeight: 260, overflow: 'auto', marginBottom: 10 }}>
            {Object.entries(d.catalog).map(([e, help]) => (
              <label key={e} className="check" style={{ marginBottom: 2 }} title={help}><input type="checkbox" checked={exts.has(e)} disabled={st.running} onChange={() => toggle(e)} /><span className="mono">{e}</span></label>
            ))}
          </div>
          <div className="actions">
            <button className="btn primary" disabled={st.running || !version || exts.size === 0} onClick={start}>{st.running ? `Compilation… (${st.step})` : `🛠 Compiler PHP ${version || '…'}`}</button>
            <span className="sub" style={{ color: 'var(--muted)' }}>{exts.size} extension(s){d.free ? ` · ${(d.free.free / 1024 ** 3).toFixed(0)} Go libres` : ''}</span>
          </div>
        </>
      )}

      {(st.running || st.lines.length > 0) && d.ready && (
        <div style={{ marginTop: 14 }}>
          <div className="actions" style={{ justifyContent: 'space-between' }}>
            <strong>PHP {st.version}</strong>
            <span className={`badge ${st.ok === true ? 'ok' : st.ok === false ? 'danger' : ''}`}>{st.running ? `${st.step}…` : st.ok ? 'Terminé : version installée' : 'Échec'}</span>
          </div>
          <pre ref={box} className="console" style={{ height: 260, marginTop: 8 }}>{st.lines.join('\n') || '…'}</pre>
        </div>
      )}
    </div>
  );
}
