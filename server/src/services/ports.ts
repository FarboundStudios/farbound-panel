import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { PORT as PANEL_PORT } from '../config.js';
import { all } from '../db.js';
import { readSettings } from './ftp.js';

const exec = promisify(execFile);

export interface ListeningPort {
  proto: 'tcp' | 'udp';
  port: number;
  /** Adresses d'écoute fusionnées (IPv4 + IPv6). */
  addresses: string[];
  scope: 'public' | 'local';
  pid: number | null;
  process: string | null;
  label: string | null;
  managed: boolean;
  risk: 'high' | 'warn' | null;
  riskReason?: string;
}

interface Raw { proto: 'tcp' | 'udp'; address: string; port: number; pid: number | null; process: string | null }

const isLoopback = (a: string) => a === '::1' || a.startsWith('127.') || a === 'localhost';

function splitAddr(s: string): { address: string; port: number } | null {
  const i = s.lastIndexOf(':');
  if (i < 0) return null;
  const port = Number(s.slice(i + 1));
  if (!Number.isInteger(port)) return null;
  let address = s.slice(0, i).replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  if (address === '*') address = '0.0.0.0';
  return { address, port };
}

async function readLinux(): Promise<Raw[]> {
  const { stdout } = await exec('ss', ['-H', '-tulnp'], { maxBuffer: 4 * 1024 * 1024 });
  const out: Raw[] = [];
  for (const line of stdout.split('\n')) {
    const c = line.trim().split(/\s+/);
    if (c.length < 5) continue;
    const proto = c[0]!.startsWith('udp') ? 'udp' : 'tcp';
    const a = splitAddr(c[4]!);
    if (!a) continue;
    const m = /users:\(\("([^"]+)",pid=(\d+)/.exec(line);
    out.push({ proto, ...a, pid: m ? Number(m[2]) : null, process: m ? m[1]! : null });
  }
  return out;
}

async function readWindows(): Promise<Raw[]> {
  const [{ stdout: ns }, { stdout: tl }] = await Promise.all([
    exec('netstat', ['-ano'], { maxBuffer: 8 * 1024 * 1024 }),
    exec('tasklist', ['/FO', 'CSV', '/NH']).catch(() => ({ stdout: '' })),
  ]);
  const names = new Map<number, string>();
  for (const l of tl.split('\n')) {
    const m = /^"([^"]+)","(\d+)"/.exec(l.trim());
    if (m) names.set(Number(m[2]), m[1]!);
  }
  const out: Raw[] = [];
  for (const line of ns.split('\n')) {
    const c = line.trim().split(/\s+/);
    if (c[0] === 'TCP' && c[3] === 'LISTENING') {
      const a = splitAddr(c[1]!);
      if (a) out.push({ proto: 'tcp', ...a, pid: Number(c[4]), process: names.get(Number(c[4])) ?? null });
    } else if (c[0] === 'UDP' && c.length >= 4) {
      const a = splitAddr(c[1]!);
      if (a) out.push({ proto: 'udp', ...a, pid: Number(c[3]), process: names.get(Number(c[3])) ?? null });
    }
  }
  return out;
}

const WELL_KNOWN: Record<number, string> = {
  21: 'FTP', 22: 'SSH', 25: 'SMTP', 53: 'DNS', 80: 'HTTP', 110: 'POP3', 143: 'IMAP', 443: 'HTTPS', 465: 'SMTPS', 587: 'SMTP (soumission)',
  993: 'IMAPS', 995: 'POP3S', 3306: 'MySQL / MariaDB', 5432: 'PostgreSQL', 6379: 'Redis', 11211: 'Memcached', 27017: 'MongoDB', 9200: 'Elasticsearch',
};
/** Services qui ne devraient jamais être joignables depuis Internet. */
const NEVER_PUBLIC = new Set([3306, 5432, 6379, 11211, 27017, 9200, 5984, 2375]);

export async function listPorts(): Promise<{ supported: boolean; ports: ListeningPort[]; error?: string }> {
  let raw: Raw[];
  try {
    if (process.platform === 'linux') raw = await readLinux();
    else if (process.platform === 'win32') raw = await readWindows();
    else return { supported: false, ports: [] };
  } catch (e) {
    return { supported: true, ports: [], error: (e as Error).message };
  }

  const ftp = readSettings();
  const siteByPort = new Map(all<{ port: number; domain: string }>("SELECT port, domain FROM sites WHERE type = 'node' AND port IS NOT NULL").map((s) => [s.port, s.domain]));
  const dbPorts = new Set(all<{ port: number }>('SELECT port FROM db_servers').map((d) => d.port));

  const merged = new Map<string, ListeningPort>();
  for (const r of raw) {
    const key = `${r.proto}/${r.port}`;
    const local = isLoopback(r.address);
    const e = merged.get(key);
    if (e) {
      if (!e.addresses.includes(r.address)) e.addresses.push(r.address);
      if (!local) e.scope = 'public';
      e.pid ??= r.pid;
      e.process ??= r.process;
      continue;
    }
    let label: string | null = WELL_KNOWN[r.port] ?? null;
    let managed = false;
    if (r.proto === 'tcp' && r.port === PANEL_PORT) { label = 'Farbound Panel'; managed = true; }
    else if (r.proto === 'tcp' && ftp.enabled && r.port === ftp.port) { label = 'FTP (panel)'; managed = true; }
    else if (r.proto === 'tcp' && siteByPort.has(r.port)) { label = `Site Node.js · ${siteByPort.get(r.port)}`; managed = true; }
    else if (r.proto === 'tcp' && dbPorts.has(r.port)) label = WELL_KNOWN[r.port] ?? 'Serveur de bases';
    merged.set(key, { proto: r.proto, port: r.port, addresses: [r.address], scope: local ? 'local' : 'public', pid: r.pid, process: r.process, label, managed, risk: null });
  }

  const ports = [...merged.values()];
  for (const p of ports) {
    if (p.scope !== 'public' || p.proto !== 'tcp') continue;
    if (NEVER_PUBLIC.has(p.port)) { p.risk = 'high'; p.riskReason = 'Base de données / cache exposé à tout le réseau : à limiter à 127.0.0.1'; }
    else if (siteByPort.has(p.port)) { p.risk = 'warn'; p.riskReason = 'Application Node.js joignable sans passer par nginx (et donc sans WAF ni règles IP) : écouter sur 127.0.0.1'; }
  }
  ports.sort((a, b) => a.port - b.port || a.proto.localeCompare(b.proto));
  return { supported: true, ports };
}
