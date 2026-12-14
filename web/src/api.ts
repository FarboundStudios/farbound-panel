export class ApiError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

export async function api<T = unknown>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError((data as { error?: string }).error ?? `Erreur ${res.status}`, res.status);
  return data as T;
}

export interface Plan {
  id: number;
  name: string;
  max_sites: number;
  max_databases: number;
  max_mailboxes: number;
  max_ftp: number;
  max_ram_mb: number;
  allowed_types: string;
}

export interface Me {
  id: number;
  username: string;
  role: 'admin' | 'user';
  plan: Plan | null;
  usage: { sites: number };
  totp?: boolean;
}

export interface SiteView {
  id: number;
  owner?: string;
  name: string;
  domain: string;
  type: 'node' | 'php' | 'static';
  port: number | null;
  root_dir: string;
  start_command: string | null;
  env: string;
  autostart: boolean;
  php_version: string | null;
  node_version: string | null;
  waf_mode: 'off' | 'detect' | 'block';
  rate_limit: number;
  https: number;
  force_https: number;
  cert_expires: number | null;
  https_error?: string;
  status: 'running' | 'stopped';
  pid: number | null;
  startedAt: number | null;
}

export interface SystemInfo {
  hostname: string;
  platform: string;
  uptime: number;
  cpuCount: number;
  cpuPercent: number;
  load: number[];
  ram: { total: number; free: number };
  disk: { total: number; free: number };
  mock: boolean;
  nginxDir: string;
}

export const fmtBytes = (n: number) => {
  if (n < 1024) return `${n} o`;
  const u = ['Ko', 'Mo', 'Go', 'To'];
  let i = -1;
  do {
    n /= 1024;
    i++;
  } while (n >= 1024 && i < u.length - 1);
  return `${n.toFixed(n < 10 ? 1 : 0)} ${u[i]}`;
};

export const fmtDuration = (s: number) => {
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d ? `${d}j ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
};
