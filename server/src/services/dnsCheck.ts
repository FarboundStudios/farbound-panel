import dns from 'node:dns';
import { MAIL_DNS_SERVERS } from '../config.js';

export type Verdict = 'ok' | 'missing' | 'mismatch';
export interface DnsRecord {
  key: 'verify' | 'mx' | 'spf' | 'dkim' | 'dmarc';
  label: string;
  type: 'TXT' | 'MX';
  name: string;
  value: string;
  note?: string;
  status?: Verdict;
  found?: string[];
}

function resolver(): dns.promises.Resolver {
  const r = new dns.promises.Resolver({ timeout: 3000, tries: 1 });
  if (MAIL_DNS_SERVERS.length) r.setServers(MAIL_DNS_SERVERS);
  return r;
}

const txt = async (r: dns.promises.Resolver, name: string): Promise<string[]> => {
  try {
    return (await r.resolveTxt(name)).map((chunks) => chunks.join(''));
  } catch {
    return [];
  }
};
const bare = (h: string) => h.toLowerCase().replace(/\.$/, '');
const squash = (s: string) => s.replace(/\s+/g, '');

export interface DomainInfo {
  domain: string;
  selector: string;
  dkimPublic: string;
  verifyToken: string;
  hostname: string;
}

/** Enregistrements DNS attendus pour un domaine (sans interroger le DNS). */
export function expectedRecords(d: DomainInfo): DnsRecord[] {
  return [
    { key: 'verify', label: 'Preuve de propriété', type: 'TXT', name: `_farboundpanel.${d.domain}`, value: `farboundpanel-verify=${d.verifyToken}`, note: 'Obligatoire pour les comptes non administrateurs.' },
    { key: 'mx', label: 'Serveur de réception (MX)', type: 'MX', name: d.domain, value: `10 ${d.hostname}.` },
    { key: 'spf', label: 'SPF — serveurs autorisés à envoyer', type: 'TXT', name: d.domain, value: 'v=spf1 mx ~all', note: 'Passez à « -all » une fois les envois validés.' },
    { key: 'dkim', label: 'DKIM — signature des messages', type: 'TXT', name: `${d.selector}._domainkey.${d.domain}`, value: `v=DKIM1; k=rsa; p=${d.dkimPublic}`, note: 'La valeur dépasse 255 caractères : la plupart des hébergeurs DNS la découpent automatiquement.' },
    { key: 'dmarc', label: 'DMARC — politique de rejet', type: 'TXT', name: `_dmarc.${d.domain}`, value: `v=DMARC1; p=none; rua=mailto:postmaster@${d.domain}`, note: 'Commencez par p=none, puis passez à quarantine / reject.' },
  ];
}

/** Interroge le DNS réel et compare avec les enregistrements attendus. */
export async function checkRecords(d: DomainInfo): Promise<DnsRecord[]> {
  const r = resolver();
  const expected = expectedRecords(d);
  return Promise.all(expected.map(async (rec): Promise<DnsRecord> => {
    if (rec.key === 'mx') {
      let mx: dns.MxRecord[] = [];
      try { mx = await r.resolveMx(d.domain); } catch { /* aucun MX */ }
      const found = mx.sort((a, b) => a.priority - b.priority).map((m) => `${m.priority} ${bare(m.exchange)}`);
      const status: Verdict = !mx.length ? 'missing' : mx.some((m) => bare(m.exchange) === bare(d.hostname)) ? 'ok' : 'mismatch';
      return { ...rec, status, found };
    }
    const found = await txt(r, rec.name);
    let status: Verdict;
    if (rec.key === 'verify') status = found.includes(rec.value) ? 'ok' : found.length ? 'mismatch' : 'missing';
    else if (rec.key === 'spf') {
      const spf = found.filter((t) => t.toLowerCase().startsWith('v=spf1'));
      status = !spf.length ? 'missing' : spf.some((t) => /(^|\s)[+]?(mx|a|ip4:|ip6:|include:)/i.test(t)) ? 'ok' : 'mismatch';
    } else if (rec.key === 'dkim') {
      const mine = squash(d.dkimPublic);
      status = !found.length ? 'missing' : found.some((t) => squash(t).includes(`p=${mine}`)) ? 'ok' : 'mismatch';
    } else {
      const dm = found.filter((t) => t.toUpperCase().startsWith('V=DMARC1'));
      status = dm.length ? 'ok' : found.length ? 'mismatch' : 'missing';
    }
    return { ...rec, status, found };
  }));
}

export async function checkVerification(d: DomainInfo): Promise<boolean> {
  const rec = expectedRecords(d).find((x) => x.key === 'verify')!;
  return (await txt(resolver(), rec.name)).includes(rec.value);
}

/** Vérifie que le nom d'hôte du serveur mail pointe vers l'IP publique indiquée. */
export async function checkHostname(hostname: string, publicIp: string): Promise<{ status: Verdict; found: string[] }> {
  const r = resolver();
  let found: string[] = [];
  try { found = await r.resolve4(hostname); } catch { /* aucune adresse */ }
  if (!found.length) return { status: 'missing', found };
  return { status: publicIp && !found.includes(publicIp) ? 'mismatch' : 'ok', found };
}
