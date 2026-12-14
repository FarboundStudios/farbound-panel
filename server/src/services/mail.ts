import bcrypt from 'bcryptjs';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { MAIL_DIR, MAIL_SUDO, MAIL_VMAIL_BASE, MOCK, SYSTEM_AVAILABLE } from '../config.js';
import { helper } from './systemOps.js';
import { all, getSetting, setSetting } from '../db.js';
import { decrypt } from '../secrets.js';
import { listPorts } from './ports.js';

const exec = promisify(execFile);

export interface MailDomain {
  id: number; owner_id: number; domain: string; enabled: number; verified: number; verify_token: string;
  dkim_selector: string; dkim_private_enc: string; dkim_public: string; created_at: number;
}
export interface Mailbox {
  id: number; domain_id: number; local_part: string; password_hash: string; quota_mb: number; enabled: number; created_at: number;
}
export interface MailAlias { id: number; domain_id: number; source_local: string; destinations: string; created_at: number }

export const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
export const LOCAL_RE = /^[a-z0-9][a-z0-9._+-]{0,63}$/;
export const EMAIL_RE = /^[a-z0-9][a-z0-9._+-]{0,63}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

// ---------- réglages ----------

export const mailHostname = () => getSetting('mail.hostname', os.hostname().toLowerCase());
export const mailPublicIp = () => getSetting('mail.public_ip', '');
export function saveMailSettings(hostname: string, publicIp: string) {
  setSetting('mail.hostname', hostname);
  setSetting('mail.public_ip', publicIp);
}

// ---------- secrets ----------

/** Paire RSA 2048 pour DKIM : clé privée PEM (pour OpenDKIM) et clé publique base64 (pour le DNS). */
export function generateDkim(): { privatePem: string; publicB64: string } {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    privatePem: privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(),
    publicB64: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
  };
}
export const newSelector = () => `hp${new Date().toISOString().slice(0, 7).replace('-', '')}`;

/** Format `{BLF-CRYPT}$2y$…` compris par Dovecot (passwd-file, scheme=BLF-CRYPT). */
export function hashMailPassword(password: string): string {
  return '{BLF-CRYPT}' + bcrypt.hashSync(password, 10).replace(/^\$2[ab]\$/, '$2y$');
}

// ---------- génération des fichiers ----------

const activeDomains = () => all<MailDomain>('SELECT * FROM mail_domains WHERE enabled = 1 AND verified = 1 ORDER BY id');

export function renderFiles(): Map<string, { content: string; mode: number }> {
  const files = new Map<string, { content: string; mode: number }>();
  const domains = activeDomains();
  const dom = new Map(domains.map((d) => [d.id, d]));
  const boxes = all<Mailbox>('SELECT * FROM mailboxes ORDER BY id').filter((m) => dom.has(m.domain_id));
  const aliases = all<MailAlias>('SELECT * FROM mail_aliases ORDER BY id').filter((a) => dom.has(a.domain_id));
  const nl = (lines: string[]) => lines.join('\n') + (lines.length ? '\n' : '');
  const hdr = '# Géré par Farbound Panel — ne pas modifier\n';

  files.set('postfix/domains', { mode: 0o644, content: hdr + nl(domains.map((d) => `${d.domain} OK`)) });
  // Les boîtes désactivées continuent de recevoir du courrier (seule la connexion est coupée).
  files.set('postfix/mailboxes', { mode: 0o644, content: hdr + nl(boxes.map((m) => `${m.local_part}@${dom.get(m.domain_id)!.domain} ${dom.get(m.domain_id)!.domain}/${m.local_part}/`)) });
  files.set('postfix/aliases', {
    mode: 0o644,
    content: hdr + nl(aliases.map((a) => `${a.source_local === '*' ? '' : a.source_local}@${dom.get(a.domain_id)!.domain} ${a.destinations.split(',').join(', ')}`)),
  });
  // passwd-file Dovecot : user:mot_de_passe:uid:gid:gecos:home:shell:champs_supplémentaires
  files.set('dovecot/users', {
    mode: 0o640,
    content: nl(boxes.filter((m) => m.enabled).map((m) => [`${m.local_part}@${dom.get(m.domain_id)!.domain}`, m.password_hash, '', '', '', '', '', `userdb_quota_rule=*:storage=${m.quota_mb}M`].join(':'))),
  });
  const keyPath = (d: MailDomain) => path.join(MAIL_DIR, 'dkim', d.domain, `${d.dkim_selector}.private`);
  files.set('dkim/KeyTable', { mode: 0o644, content: hdr + nl(domains.map((d) => `${d.dkim_selector}._domainkey.${d.domain} ${d.domain}:${d.dkim_selector}:${keyPath(d)}`)) });
  files.set('dkim/SigningTable', { mode: 0o644, content: hdr + nl(domains.map((d) => `*@${d.domain} ${d.dkim_selector}._domainkey.${d.domain}`)) });
  files.set('dkim/TrustedHosts', { mode: 0o644, content: '127.0.0.1\nlocalhost\n' });
  for (const d of domains) files.set(path.join('dkim', d.domain, `${d.dkim_selector}.private`).split(path.sep).join('/'), { mode: 0o640, content: decrypt(d.dkim_private_enc) });
  return files;
}

async function writeAtomic(file: string, content: string, mode: number) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o750 });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, content, { mode });
  await fs.chmod(tmp, mode);
  await fs.rename(tmp, file);
}

async function reloadServices(): Promise<string[]> {
  if (MOCK) return [];
  // Module Système installé : un seul rechargement via l'assistant root (liste blanche), sans règles sudo propres au mail.
  if (SYSTEM_AVAILABLE) {
    const r = await helper(['mail-reload'], 60_000);
    return r.code === 0 ? [] : [`rechargement du mail : ${(r.stderr || r.stdout).trim().slice(0, 200)}`];
  }
  const warnings: string[] = [];
  const cmds: [string, string[]][] = [['postfix', ['reload']], ['doveadm', ['reload']], ['systemctl', ['reload', 'opendkim']]];
  for (const [bin, args] of cmds) {
    const [cmd, argv] = MAIL_SUDO ? ['sudo', ['-n', bin, ...args]] : [bin, args];
    try {
      await exec(cmd, argv, { timeout: 15000 });
    } catch (e) {
      const err = e as NodeJS.ErrnoException & { stderr?: string };
      warnings.push(err.code === 'ENOENT' ? `${bin} introuvable (service non installé ?)` : `${bin} ${args.join(' ')} : ${(err.stderr || err.message).trim().split('\n')[0]}`);
    }
  }
  return warnings;
}

/** Régénère tous les fichiers à partir de la base puis recharge les services. Renvoie les avertissements éventuels. */
export async function applyMail(): Promise<string[]> {
  const files = renderFiles();
  for (const [rel, f] of files) await writeAtomic(path.join(MAIL_DIR, rel), f.content, f.mode);
  // Clés DKIM de domaines supprimés / désactivés / changées de sélecteur.
  const keep = new Set([...files.keys()].filter((k) => k.endsWith('.private')).map((k) => path.join(MAIL_DIR, k)));
  const dkimRoot = path.join(MAIL_DIR, 'dkim');
  for (const e of await fs.readdir(dkimRoot, { withFileTypes: true }).catch(() => [])) {
    if (!e.isDirectory()) continue;
    for (const f of await fs.readdir(path.join(dkimRoot, e.name)).catch(() => [])) {
      if (!keep.has(path.join(dkimRoot, e.name, f))) await fs.rm(path.join(dkimRoot, e.name, f), { force: true });
    }
    if (!(await fs.readdir(path.join(dkimRoot, e.name)).catch(() => ['x'])).length) await fs.rm(path.join(dkimRoot, e.name), { recursive: true, force: true });
  }
  return reloadServices();
}

// ---------- statut du serveur ----------

async function tryRun(bin: string, args: string[]): Promise<string | null> {
  try {
    const { stdout, stderr } = await exec(bin, args, { timeout: 5000 });
    return (stdout || stderr).trim();
  } catch {
    return null;
  }
}

export async function serverStatus() {
  const [postfix, dovecot, vmd] = await Promise.all([
    tryRun('postconf', ['-h', 'mail_version']),
    tryRun('dovecot', ['--version']),
    tryRun('postconf', ['-h', 'virtual_mailbox_domains']),
  ]);
  const ports = await listPorts();
  const wanted = [[25, 'SMTP (réception)'], [465, 'SMTPS'], [587, 'Soumission (envoi)'], [143, 'IMAP'], [993, 'IMAPS']] as const;
  return {
    mock: MOCK,
    mailDir: MAIL_DIR,
    hostname: mailHostname(),
    publicIp: mailPublicIp(),
    postfix: postfix || null,
    dovecot: dovecot || null,
    /** Postfix lit-il bien les fichiers générés par le panel ? */
    postfixConfigured: vmd ? vmd.includes(MAIL_DIR.split(path.sep).join('/')) || vmd.includes(MAIL_DIR) : null,
    ports: wanted.map(([port, label]) => {
      const p = ports.ports.find((x) => x.port === port && x.proto === 'tcp');
      return { port, label, listening: !!p, scope: p?.scope ?? null, process: p?.process ?? null };
    }),
    portsKnown: ports.supported && !ports.error,
  };
}

// ---------- extraits de configuration (à coller une fois dans Postfix / Dovecot / OpenDKIM) ----------

const dovecot24 = (dir: string, host: string) => `# Dovecot 2.4 : nouvelle syntaxe (dovecot --version commence par 2.4)
mail_driver = maildir
mail_home = ${MAIL_VMAIL_BASE}/%{user | domain}/%{user | username}
mail_path = %{home}/Maildir
mail_inbox_path =
mail_uid = vmail
mail_gid = vmail

mail_plugins {
  quota = yes
}
protocol imap {
  mail_plugins {
    imap_quota = yes
  }
}
quota "User quota" {
  storage_size = 1G
}
# Par défaut Dovecot 2.4 retire le domaine pour LMTP : nos identifiants sont « utilisateur@domaine »
protocol lmtp {
  auth_username_format = %{user | lower}
}

auth_allow_cleartext = no
auth_mechanisms = plain login
ssl = required
ssl_server_cert_file = /etc/letsencrypt/live/${host}/fullchain.pem
ssl_server_key_file  = /etc/letsencrypt/live/${host}/privkey.pem

passdb passwd-file {
  passwd_file_path = ${dir}/dovecot/users
  default_password_scheme = BLF-CRYPT
  auth_username_format = %{user}
}
userdb passwd-file {
  passwd_file_path = ${dir}/dovecot/users
  auth_username_format = %{user}
}

service lmtp {
  unix_listener /var/spool/postfix/private/dovecot-lmtp {
    mode = 0600
    user = postfix
    group = postfix
  }
}
service auth {
  service_extra_groups = farboundmail   # sans cette ligne Dovecot ne peut pas lire les fichiers générés par le panel
  unix_listener /var/spool/postfix/private/auth {
    mode = 0660
    user = postfix
    group = postfix
  }
}
# Désactiver aussi l'authentification système : mettre en commentaire « !include auth-system.conf.ext » dans conf.d/10-auth.conf`;

export function setupSnippets(dovecotVersion?: string | null) {
  const v24 = /^2\.(4|[5-9])/.test(dovecotVersion ?? '');
  const dir = MAIL_DIR.split(path.sep).join('/');
  const host = mailHostname();
  const user = os.userInfo().username;
  return [
    {
      title: '1. Préparation du système', file: 'terminal (root)',
      content: `# Utilisateur propriétaire des boîtes
groupadd -g 5000 vmail
useradd -g vmail -u 5000 -d ${MAIL_VMAIL_BASE} -s /usr/sbin/nologin vmail
mkdir -p ${MAIL_VMAIL_BASE} && chown -R vmail:vmail ${MAIL_VMAIL_BASE}

# Groupe partagé pour que les services lisent les fichiers générés par le panel
groupadd farboundmail
usermod -aG farboundmail ${user}
usermod -aG farboundmail postfix; usermod -aG farboundmail dovecot; usermod -aG farboundmail opendkim
mkdir -p ${dir} && chgrp -R farboundmail ${dir} && chmod -R 2770 ${dir}

# Rechargement sans être root (/etc/sudoers.d/farboundpanel-mail) puis MAIL_SUDO=1 dans l'environnement du panel
${user} ALL=(root) NOPASSWD: /usr/sbin/postfix reload, /usr/bin/doveadm reload, /usr/bin/systemctl reload opendkim`,
    },
    {
      title: '2. Postfix', file: '/etc/postfix/main.cf (à ajouter)',
      content: `myhostname = ${host}
virtual_mailbox_domains = texthash:${dir}/postfix/domains
virtual_mailbox_maps    = texthash:${dir}/postfix/mailboxes
virtual_alias_maps      = texthash:${dir}/postfix/aliases
virtual_transport       = lmtp:unix:private/dovecot-lmtp

smtpd_sasl_type = dovecot
smtpd_sasl_path = private/auth
smtpd_sasl_auth_enable = yes
smtpd_relay_restrictions = permit_sasl_authenticated, reject_unauth_destination
smtpd_tls_security_level = may
smtpd_tls_cert_file = /etc/letsencrypt/live/${host}/fullchain.pem
smtpd_tls_key_file  = /etc/letsencrypt/live/${host}/privkey.pem
smtp_tls_security_level = may

milter_default_action = accept
smtpd_milters = inet:127.0.0.1:8891
non_smtpd_milters = $smtpd_milters

# /etc/postfix/master.cf : activer le port 587 (envoi authentifié)
submission inet n - y - - smtpd
  -o syslog_name=postfix/submission
  -o smtpd_tls_security_level=encrypt
  -o smtpd_sasl_auth_enable=yes
  -o smtpd_relay_restrictions=permit_sasl_authenticated,reject`,
    },
    {
      title: `3. Dovecot ${v24 ? '2.4' : '2.3'}`, file: '/etc/dovecot/conf.d/99-farboundpanel.conf',
      content: v24 ? dovecot24(dir, host) : `protocols = imap lmtp
mail_uid = vmail
mail_gid = vmail
mail_location = maildir:${MAIL_VMAIL_BASE}/%d/%n
mail_plugins = $mail_plugins quota
protocol imap { mail_plugins = $mail_plugins imap_quota }
plugin { quota = maildir:User quota }

disable_plaintext_auth = yes
auth_mechanisms = plain login
ssl = required
ssl_cert = </etc/letsencrypt/live/${host}/fullchain.pem
ssl_key  = </etc/letsencrypt/live/${host}/privkey.pem

passdb {
  driver = passwd-file
  args = scheme=BLF-CRYPT username_format=%u ${dir}/dovecot/users
}
userdb {
  driver = static
  args = home=${MAIL_VMAIL_BASE}/%d/%n
}

service lmtp { unix_listener /var/spool/postfix/private/dovecot-lmtp { mode = 0600 user = postfix group = postfix } }
service auth {
  extra_groups = farboundmail   # Dovecot retire les groupes supplémentaires : sans cette ligne il ne peut pas lire les fichiers du panel
  unix_listener /var/spool/postfix/private/auth { mode = 0660 user = postfix group = postfix }
}`,
    },
    {
      title: '4. OpenDKIM', file: '/etc/opendkim.conf (à ajouter)',
      content: `Socket inet:8891@127.0.0.1
Mode sv
Canonicalization relaxed/simple
RequireSafeKeys no   # les clés sont lisibles par le groupe « farboundmail » (le panel les écrit)
KeyTable ${dir}/dkim/KeyTable
SigningTable refile:${dir}/dkim/SigningTable
InternalHosts ${dir}/dkim/TrustedHosts
ExternalIgnoreList ${dir}/dkim/TrustedHosts`,
    },
  ];
}
