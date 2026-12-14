import { all, one, run, setSetting } from '../db.js';
import { encrypt } from '../secrets.js';
import type { Site } from '../types.js';
import { applyAll } from './nginx.js';
import { notify } from './monitor.js';
import { SYSTEM_AVAILABLE } from '../config.js';
import * as sys from './systemOps.js';

interface DbResult { engine: 'mariadb' | 'postgres'; name: string; host: string; port: number; admin_user: string; admin_password: string; client_host: string }

/** Tâches dont les effets de bord côté panel (nginx, enregistrement du serveur de bases…) ont déjà été appliqués. */
const handled = new Set<string>();

/** Date d'expiration (ms) du certificat d'un domaine, lue par l'assistant root ; null si absent. */
export async function certExpiry(domain: string): Promise<number | null> {
  const r = await sys.helper(['cert-info', domain]);
  const m = /^notAfter=(.+)$/m.exec(r.stdout);
  const t = m ? Date.parse(m[1]!) : NaN;
  return Number.isFinite(t) ? t : null;
}

/** Relit l'état des certificats de tous les sites HTTPS (après une émission, puis chaque jour : renouvellement automatique). */
export async function refreshCerts(): Promise<void> {
  const sites = all<Site>('SELECT * FROM sites WHERE https = 1');
  let changed = false;
  for (const s of sites) {
    const exp = await certExpiry(s.domain);
    if (exp !== s.cert_expires) { run('UPDATE sites SET cert_expires = ? WHERE id = ?', exp, s.id); changed = true; }
  }
  if (changed) await applyAll().catch(() => undefined);
}

/** Effets de bord d'une tâche terminée ; retourne une remarque à montrer à l'utilisateur, une seule fois. */
export async function afterJob(job: sys.JobInfo): Promise<string | null> {
  if (job.state === 'running' || handled.has(job.id)) return null;
  handled.add(job.id);
  let note: string | null = null;
  const cert = /^cert-issue (\S+)((?: \S+)*)$/.exec(job.command);
  if (cert) {
    const domain = cert[1]!;
    if (job.state === 'done') {
      const hosts = [domain, ...cert[2]!.trim().split(/\s+/).filter(Boolean)].join(',');
      run('UPDATE sites SET cert_expires = ?, cert_hosts = ? WHERE domain = ?', await certExpiry(domain), hosts, domain);
      try {
        await applyAll();
        note = `HTTPS actif sur ${domain}.`;
      } catch (e) {
        note = `Certificat obtenu, mais nginx a refusé la configuration : ${(e as Error).message}`;
      }
      setSetting(`https.err.${domain}`, '');
    } else {
      run('UPDATE sites SET https = 0, force_https = 0 WHERE domain = ? AND cert_expires IS NULL', domain);
      const tail = job.log.trim().split('\n').slice(-6).join('\n').slice(-600);
      setSetting(`https.err.${domain}`, tail || 'Émission du certificat échouée');
    }
    return note;
  }
  if (job.command === 'cert-maintain') {
    await refreshCerts().catch(() => undefined);
    if (job.state !== 'done') {
      const tail = job.log.trim().split('\n').slice(-5).join('\n').slice(-500);
      void notify('Renouvellement SSL en échec', `La maintenance quotidienne des certificats a échoué :\n${tail}`, 'error', { key: 'cert-maintain', cooldownMs: 24 * 3600_000, category: 'certs' });
      return 'Renouvellement des certificats en échec (voir le journal de la tâche).';
    }
    return 'Certificats vérifiés.';
  }
  if (job.state !== 'done') return null;
  if (/^(php-install|php-uninstall|php-upgrade)\b/.test(job.command)) await applyAll().catch(() => undefined);
  if (/^install (mariadb|postgresql)$/.test(job.command)) {
    const r = await sys.takeResult<DbResult>(job.id);
    if (r && r.admin_password) {
      let name = r.name, i = 1;
      while (one('SELECT 1 FROM db_servers WHERE name = ?', name)) name = `${r.name}-${++i}`;
      run('INSERT INTO db_servers (name, engine, host, port, admin_user, admin_password_enc, client_host, created_at) VALUES (?,?,?,?,?,?,?,?)',
        name, r.engine, r.host, r.port, r.admin_user, encrypt(r.admin_password), r.client_host, Date.now());
      note = `Serveur « ${name} » ajouté à la page Bases de données (compte « panel » créé automatiquement).`;
    }
  }
  return note;
}

/** Panel : état des certificats (expiration du certificat du panel, minuterie certbot) ; null si le module Système est absent. */
export async function certStatus(): Promise<{ panelExpires: number | null; panelSelfSigned: boolean | null; certbotTimer: boolean } | null> {
  if (!SYSTEM_AVAILABLE) return null;
  const r = await sys.helper(['cert-status']).catch(() => null);
  if (!r || r.code !== 0) return null;
  const kv = Object.fromEntries(r.stdout.split('\n').map((l) => l.split(/=(.*)/s).slice(0, 2)).filter((p) => p.length === 2)) as Record<string, string>;
  const t = kv.panel_expires ? Date.parse(kv.panel_expires) : NaN;
  return { panelExpires: Number.isFinite(t) ? t : null, panelSelfSigned: kv.panel_selfsigned === undefined ? null : kv.panel_selfsigned === '1', certbotTimer: kv.certbot_timer === '1' };
}

/** Lance la maintenance des certificats (renouvellements Let's Encrypt + certificat auto-signé du panel). Retourne l'id de la tâche. */
export async function runCertMaintenance(): Promise<string> {
  const id = await sys.startJob(['cert-maintain']);
  watchJob(id);
  return id;
}

/** Maintenance automatique : 3 minutes après le démarrage, puis chaque jour. Une tâche déjà en cours est simplement ignorée. */
export function startCertMaintenance(): void {
  if (!SYSTEM_AVAILABLE) return;
  const go = () => void runCertMaintenance().catch(() => undefined);
  setTimeout(go, 180_000).unref();
  setInterval(go, 24 * 3600_000).unref();
}

/** Suit une tâche côté serveur : ses effets s'appliquent même si personne n'a la page ouverte. */
export function watchJob(id: string): void {
  void (async () => {
    for (let i = 0; i < 400; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      const j = await sys.jobInfo(id);
      if (!j) return;
      if (j.state !== 'running') { await afterJob(j).catch(() => undefined); return; }
    }
  })();
}
