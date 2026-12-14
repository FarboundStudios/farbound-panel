import { all, getSetting, run, setSetting } from '../db.js';
import type { Redirect, Site } from '../types.js';
import { helper, jobInfo, startJob } from './systemOps.js';
import { watchJob } from './systemJobs.js';
import { SYSTEM_AVAILABLE } from '../config.js';

export interface CfOptions { autoHttps: boolean; autoDns: boolean; proxied: boolean }

export const cfConfigured = () => getSetting('cf.configured', '0') === '1';
export const cfZones = () => JSON.parse(getSetting('cf.zones', '[]')) as string[];
export const cfOptions = (): CfOptions => ({
  autoHttps: getSetting('cf.auto_https', '1') === '1', // par défaut : dès qu'un jeton existe, les nouveaux sites passent en HTTPS
  autoDns: getSetting('cf.auto_dns', '0') === '1',
  proxied: getSetting('cf.proxied', '1') === '1',
});
export function saveCfOptions(o: CfOptions) {
  setSetting('cf.auto_https', o.autoHttps ? '1' : '0'); setSetting('cf.auto_dns', o.autoDns ? '1' : '0'); setSetting('cf.proxied', o.proxied ? '1' : '0');
}

export const inZone = (domain: string) => cfZones().some((z) => domain === z || domain.endsWith(`.${z}`));

/** Les émissions passent l'une après l'autre (un seul verrou apt/certbot côté assistant) : file d'attente en mémoire. */
let chain: Promise<unknown> = Promise.resolve();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Noms à mettre dans le certificat : le domaine principal puis les noms redirigés qui sont dans une zone Cloudflare du jeton. */
export function certHostsOf(site: Site): string[] {
  const extra = all<Redirect>('SELECT host FROM site_redirects WHERE site_id = ? ORDER BY id', site.id).map((r) => r.host).filter(inZone);
  return [site.domain, ...extra];
}

/** Le certificat existant ne couvre pas tous les noms attendus ? */
export const certNeedsRefresh = (site: Site) => site.https === 1 && !!site.cert_expires
  && certHostsOf(site).some((h) => !(site.cert_hosts ?? site.domain).split(',').includes(h));

async function issue(siteId: number, expand = false): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt++) {
    const site = all<Site>('SELECT * FROM sites WHERE id = ?', siteId)[0];
    if (!site || site.https !== 1 || (site.cert_expires && !expand)) return;
    try {
      const job = await startJob(['cert-issue', ...certHostsOf(site)]);
      watchJob(job);
      for (let i = 0; i < 400; i++) { // attend la fin avant de passer au site suivant
        await sleep(3000);
        const j = await jobInfo(job);
        if (!j || j.state !== 'running') return;
      }
      return;
    } catch {
      await sleep(15_000); // une autre opération est en cours : on réessaie
    }
  }
}

/** Marque le site « HTTPS demandé » et met l'émission en file. Lève une erreur si les prérequis manquent. */
export function requestCertificate(site: Site): void {
  if (!SYSTEM_AVAILABLE) throw new Error('Module Système indisponible (assistant root absent)');
  if (!cfConfigured()) throw new Error('Ajoutez d’abord un jeton Cloudflare (Système → Cloudflare)');
  if (!inZone(site.domain)) throw new Error(`Le domaine ${site.domain} n’appartient à aucune zone visible par le jeton Cloudflare (${cfZones().join(', ') || 'aucune'})`);
  run('UPDATE sites SET https = 1 WHERE id = ?', site.id);
  chain = chain.then(() => issue(site.id)).catch(() => undefined);
}

/** Met en file l'ajout des noms redirigés au certificat déjà émis (rien si HTTPS est inactif ou si tout est déjà couvert). */
export function refreshCertificate(site: Site): boolean {
  const cur = all<Site>('SELECT * FROM sites WHERE id = ?', site.id)[0];
  if (!cur || !SYSTEM_AVAILABLE || !cfConfigured() || !certNeedsRefresh(cur)) return false;
  chain = chain.then(() => issue(cur.id, true)).catch(() => undefined);
  return true;
}

/** Enregistrement DNS A du site dans Cloudflare. `create` ne touche jamais à un enregistrement existant. */
export async function upsertDns(domain: string, mode: 'create' | 'overwrite'): Promise<string> {
  const ip = getSetting('mail.public_ip', '') || (await publicIp());
  const r = await helper(['cf-dns-upsert', domain, ip, cfOptions().proxied ? '1' : '0', mode], 60_000);
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).replace(/^farboundpanel-system : /, '').trim().slice(0, 300));
  return r.stdout.trim();
}

async function publicIp(): Promise<string> {
  const res = await fetch('https://api.ipify.org', { signal: AbortSignal.timeout(8000) });
  const ip = (await res.text()).trim();
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) throw new Error('IP publique introuvable : renseignez-la dans la page Serveurs mail');
  return ip;
}

/** Appelé à la création d'un site : DNS puis HTTPS selon les options. Ne lève jamais (un site se crée même si Cloudflare échoue). */
export async function afterSiteCreated(site: Site): Promise<string[]> {
  const notes: string[] = [];
  if (!SYSTEM_AVAILABLE || !cfConfigured() || !inZone(site.domain)) return notes;
  const o = cfOptions();
  if (o.autoDns) {
    const hosts = [site.domain, ...all<Redirect>('SELECT host FROM site_redirects WHERE site_id = ?', site.id).map((r) => r.host).filter(inZone)];
    for (const h of hosts) {
      try { notes.push(await upsertDns(h, 'create')); } catch (e) { notes.push(`DNS Cloudflare (${h}) : ${(e as Error).message}`); }
    }
  }
  if (o.autoHttps) {
    try { requestCertificate(site); notes.push('Certificat HTTPS demandé (quelques minutes).'); } catch (e) { notes.push((e as Error).message); }
  }
  return notes;
}

/** Demande le HTTPS pour tous les sites éligibles qui ne l'ont pas encore. */
export function enableAll(): { queued: string[]; skipped: string[] } {
  const queued: string[] = [], skipped: string[] = [];
  for (const s of all<Site>('SELECT * FROM sites WHERE https = 0')) {
    try { requestCertificate(s); queued.push(s.domain); } catch { skipped.push(s.domain); }
  }
  return { queued, skipped };
}

