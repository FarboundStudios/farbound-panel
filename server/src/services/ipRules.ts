import net from 'node:net';
import { all } from '../db.js';

export interface IpRule {
  id: number;
  site_id: number | null;
  action: 'allow' | 'deny';
  cidr: string;
  note: string;
  created_at: number;
}

/** Valide et normalise une IP ou un CIDR (IPv4 / IPv6). */
export function parseCidr(input: string): { cidr: string; addr: string; prefix: number; family: 'ipv4' | 'ipv6' } {
  const [addr, p, ...rest] = input.trim().split('/');
  if (!addr || rest.length) throw new Error('Adresse IP ou CIDR invalide');
  const v = net.isIP(addr);
  if (!v) throw new Error('Adresse IP ou CIDR invalide');
  const max = v === 4 ? 32 : 128;
  let prefix = max;
  if (p !== undefined) {
    if (!/^\d{1,3}$/.test(p)) throw new Error('Préfixe CIDR invalide');
    prefix = Number(p);
    if (prefix > max) throw new Error('Préfixe CIDR invalide');
  }
  return { cidr: prefix === max ? addr : `${addr}/${prefix}`, addr, prefix, family: v === 4 ? 'ipv4' : 'ipv6' };
}

/** Une IP vue par Node peut être au format IPv4 mappé en IPv6 (::ffff:1.2.3.4). */
function unmap(ip: string): string {
  return ip.startsWith('::ffff:') && net.isIPv4(ip.slice(7)) ? ip.slice(7) : ip;
}

function listFrom(cidrs: string[]): net.BlockList {
  const bl = new net.BlockList();
  for (const c of cidrs) {
    const p = parseCidr(c);
    if (p.prefix === (p.family === 'ipv4' ? 32 : 128)) bl.addAddress(p.addr, p.family);
    else bl.addSubnet(p.addr, p.prefix, p.family);
  }
  return bl;
}

export function matches(cidrs: string[], ip: string): boolean {
  const a = unmap(ip);
  const v = net.isIP(a);
  return v !== 0 && listFrom(cidrs).check(a, v === 4 ? 'ipv4' : 'ipv6');
}

// ---------- liste de blocage globale utilisée par le panel et le serveur FTP ----------

let blocked: net.BlockList | null = null;
export function rebuildGlobal() {
  blocked = listFrom(all<IpRule>("SELECT * FROM ip_rules WHERE site_id IS NULL AND action = 'deny'").map((r) => r.cidr));
}
export function isGloballyBlocked(ip: string): boolean {
  if (!blocked) rebuildGlobal();
  const a = unmap(ip);
  const v = net.isIP(a);
  return v !== 0 && blocked!.check(a, v === 4 ? 'ipv4' : 'ipv6');
}

// ---------- génération nginx ----------

export function globalRules(): IpRule[] {
  return all<IpRule>("SELECT * FROM ip_rules WHERE site_id IS NULL AND action = 'deny' ORDER BY id");
}
export function siteRules(siteId: number): IpRule[] {
  return all<IpRule>('SELECT * FROM ip_rules WHERE site_id = ? ORDER BY id', siteId);
}

export function renderGlobalInclude(): string {
  const lines = globalRules().map((r) => `deny ${r.cidr};${r.note ? ` # ${r.note.replace(/[\r\n]/g, ' ')}` : ''}`);
  return `# Géré par Farbound Panel — liste de blocage globale\n${lines.join('\n')}${lines.length ? '\n' : ''}`;
}

/** `allow` d'abord, puis `deny`; dès qu'il existe un `allow`, tout le reste est refusé (liste blanche). */
export function renderSiteAccess(siteId: number): string {
  const rules = siteRules(siteId);
  const allow = rules.filter((r) => r.action === 'allow');
  const deny = rules.filter((r) => r.action === 'deny');
  const out = [...allow.map((r) => `allow ${r.cidr};`), ...deny.map((r) => `deny ${r.cidr};`)];
  if (allow.length) out.push('deny all;');
  return out.map((l) => `  ${l}`).join('\n');
}
