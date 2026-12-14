export type Role = 'admin' | 'user';
export type SiteType = 'node' | 'php' | 'static';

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

export interface User {
  id: number;
  username: string;
  password_hash: string;
  role: Role;
  plan_id: number | null;
  enabled: number;
  created_at: number;
  totp_secret_enc: string | null;
  totp_enabled: number;
  totp_recovery: string;
}

export interface Site {
  id: number;
  owner_id: number;
  name: string;
  domain: string;
  type: SiteType;
  port: number | null;
  root_dir: string;
  start_command: string | null;
  env: string;
  autostart: number;
  php_version: string | null;
  node_version: string | null;
  waf_mode: 'off' | 'detect' | 'block';
  rate_limit: number;
  https: number;
  force_https: number;
  cert_expires: number | null;
  cert_hosts: string | null;
  created_at: number;
}

export interface SiteRule { id: number; site_id: number; kind: 'block' | 'forward'; paths: string; code: 403 | 404; target_site_id: number | null; created_at: number }
export interface Redirect { id: number; site_id: number; host: string; target: string; code: 301 | 302 | 307 | 308; keep_path: number; created_at: number }
