import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { DATA_DIR } from './config.js';

export const db = new DatabaseSync(path.join(DATA_DIR, 'panel.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS plans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  max_sites INTEGER NOT NULL DEFAULT 1,
  max_databases INTEGER NOT NULL DEFAULT 1,
  max_mailboxes INTEGER NOT NULL DEFAULT 0,
  max_ftp INTEGER NOT NULL DEFAULT 1,
  max_ram_mb INTEGER NOT NULL DEFAULT 512,
  allowed_types TEXT NOT NULL DEFAULT 'node,php,static'
);
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  plan_id INTEGER REFERENCES plans(id) ON DELETE SET NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sites (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  domain TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL,
  port INTEGER UNIQUE,
  root_dir TEXT NOT NULL,
  start_command TEXT,
  env TEXT NOT NULL DEFAULT '',
  autostart INTEGER NOT NULL DEFAULT 0,
  php_version TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS db_servers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  engine TEXT NOT NULL,
  host TEXT NOT NULL,
  port INTEGER NOT NULL,
  admin_user TEXT NOT NULL,
  admin_password_enc TEXT NOT NULL,
  client_host TEXT NOT NULL DEFAULT 'localhost',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS user_databases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  server_id INTEGER NOT NULL REFERENCES db_servers(id),
  name TEXT NOT NULL,
  db_user TEXT NOT NULL,
  ro_user TEXT NOT NULL,
  ro_password_enc TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (server_id, name)
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ftp_accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  subdir TEXT NOT NULL DEFAULT '',
  readonly INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_login INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS ip_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site_id INTEGER REFERENCES sites(id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  cidr TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS mail_domains (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  domain TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 1,
  verified INTEGER NOT NULL DEFAULT 0,
  verify_token TEXT NOT NULL,
  dkim_selector TEXT NOT NULL,
  dkim_private_enc TEXT NOT NULL,
  dkim_public TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS mailboxes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  domain_id INTEGER NOT NULL REFERENCES mail_domains(id) ON DELETE CASCADE,
  local_part TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  quota_mb INTEGER NOT NULL DEFAULT 1024,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  UNIQUE (domain_id, local_part)
);
CREATE TABLE IF NOT EXISTS mail_aliases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  domain_id INTEGER NOT NULL REFERENCES mail_domains(id) ON DELETE CASCADE,
  source_local TEXT NOT NULL,
  destinations TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (domain_id, source_local)
);
`);

export function getSetting(key: string, fallback: string): string {
  const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return r?.value ?? fallback;
}
export function setSetting(key: string, value: string) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

// Migrations légères (colonnes ajoutées après la première version).
const siteCols = (db.prepare('PRAGMA table_info(sites)').all() as { name: string }[]).map((c) => c.name);
if (!siteCols.includes('waf_mode')) db.exec("ALTER TABLE sites ADD COLUMN waf_mode TEXT NOT NULL DEFAULT 'off'");
if (!siteCols.includes('rate_limit')) db.exec('ALTER TABLE sites ADD COLUMN rate_limit INTEGER NOT NULL DEFAULT 0');
if (!siteCols.includes('node_version')) db.exec('ALTER TABLE sites ADD COLUMN node_version TEXT');
// HTTPS par site : `https` = demandé, `cert_expires` = certificat présent (ms) — nginx n'écoute en 443 que si les deux sont posés.
const userCols = (db.prepare('PRAGMA table_info(users)').all() as { name: string }[]).map((c) => c.name);
if (!userCols.includes('totp_secret_enc')) db.exec('ALTER TABLE users ADD COLUMN totp_secret_enc TEXT');
if (!userCols.includes('totp_enabled')) db.exec('ALTER TABLE users ADD COLUMN totp_enabled INTEGER NOT NULL DEFAULT 0');
if (!userCols.includes('totp_recovery')) db.exec("ALTER TABLE users ADD COLUMN totp_recovery TEXT NOT NULL DEFAULT '[]'");
if (!siteCols.includes('https')) db.exec('ALTER TABLE sites ADD COLUMN https INTEGER NOT NULL DEFAULT 0');
if (!siteCols.includes('force_https')) db.exec('ALTER TABLE sites ADD COLUMN force_https INTEGER NOT NULL DEFAULT 0');
if (!siteCols.includes('cert_expires')) db.exec('ALTER TABLE sites ADD COLUMN cert_expires INTEGER');
// Noms couverts par le certificat (liste séparée par des virgules) : seuls ceux-là sont redirigés aussi en HTTPS.
if (!siteCols.includes('cert_hosts')) db.exec('ALTER TABLE sites ADD COLUMN cert_hosts TEXT');
// Redirections d'un site : `host` → `target` (« @ » = domaine principal du site, sinon une URL http(s)://).
db.exec(`CREATE TABLE IF NOT EXISTS site_redirects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  host TEXT NOT NULL UNIQUE,
  target TEXT NOT NULL,
  code INTEGER NOT NULL DEFAULT 301,
  keep_path INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
)`);

// Règles de chemins d'un site (onglet « Chemins ») : bloquer des dossiers / fichiers (kind = block) ou les transmettre à un autre site (kind = forward).
db.exec(`CREATE TABLE IF NOT EXISTS site_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  paths TEXT NOT NULL,
  code INTEGER NOT NULL DEFAULT 404,
  target_site_id INTEGER REFERENCES sites(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
)`);

export function one<T>(sql: string, ...params: (string | number | null)[]): T | undefined {
  return db.prepare(sql).get(...params) as T | undefined;
}
export function all<T>(sql: string, ...params: (string | number | null)[]): T[] {
  return db.prepare(sql).all(...params) as T[];
}
export function run(sql: string, ...params: (string | number | null)[]) {
  return db.prepare(sql).run(...params);
}
