import type { FastifyInstance } from 'fastify';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { requireAdmin } from '../auth.js';
import { SYSTEM_AVAILABLE } from '../config.js';
import { all, getSetting, one, setSetting } from '../db.js';
import * as apt from '../services/aptPhp.js';
import { afterJob, watchJob } from '../services/systemJobs.js';
import { cfOptions, enableAll, saveCfOptions } from '../services/siteHttps.js';
import * as sys from '../services/systemOps.js';

const target = z.string().regex(/^\d{1,5}(:\d{1,5})?\/(tcp|udp)$/, 'Port invalide (ex. 8080/tcp)');
const cidr = z.string().regex(/^[0-9a-fA-F.:]+(\/\d{1,3})?$/, 'Adresse IP invalide').optional();
const phpVersion = z.string().regex(/^[5-9]\.\d$/, 'Version PHP invalide');
const HOSTNAME = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

function parseUfw(out: string) {
  const installed = !/Status: not-installed/.test(out);
  const active = /^Status: active/m.test(out);
  const rules: { n: number; target: string; from: string | null; v6: boolean }[] = [];
  const idx = out.indexOf('--- règles numérotées');
  for (const line of (idx >= 0 ? out.slice(idx) : '').split('\n')) {
    const m = /^\[\s*(\d+)\]\s+(\d{1,5}(?::\d{1,5})?\/(?:tcp|udp))( \(v6\))?\s+ALLOW IN\s+(\S+)/.exec(line.trim().replace(/^(\[)/, '$1'));
    if (m) rules.push({ n: Number(m[1]), target: m[2]!, v6: !!m[3], from: m[4] === 'Anywhere' ? null : m[4]! });
  }
  const dflt = /Default:\s+(\w+) \(incoming\)/.exec(out)?.[1] ?? null;
  return { installed, active, defaultIncoming: dflt, rules: rules.filter((r) => !r.v6) };
}

function parsePending(out: string) {
  const sections = new Map<string, Record<string, string>>();
  let cur: Record<string, string> | null = null;
  for (const line of out.split('\n')) {
    const h = /^\[([a-z-]+)\]$/.exec(line.trim());
    if (h) { cur = {}; sections.set(h[1]!, cur); continue; }
    const kv = /^([a-z]+)=(.*)$/.exec(line.trim());
    if (kv && cur) cur[kv[1]!] = kv[2]!;
  }
  const ssh = sections.get('ssh-pending');
  const ufw = sections.get('ufw-pending');
  const pan = sections.get('panel-pending');
  return {
    panel: pan ? { newPort: Number(pan.new), oldPort: Number(pan.old), deadline: Number(pan.deadline) * 1000 } : null,
    ssh: ssh ? { newPort: Number(ssh.new), oldPorts: (ssh.old ?? '').split(',').map(Number), deadline: Number(ssh.deadline) * 1000 } : null,
    ufw: ufw ? { deadline: Number(ufw.deadline) * 1000 } : null,
  };
}

export default async function systemRoutes(app: FastifyInstance) {
  const guard = { preHandler: requireAdmin };

  // Sans l'assistant root (installation sans le module, ou développement), tout répond « indisponible » plutôt que d'échouer.
  app.addHook('preValidation', async (req, reply) => {
    if (!req.url.startsWith('/api/sys/') || req.url.startsWith('/api/sys/status')) return;
    if (!SYSTEM_AVAILABLE) return reply.code(503).send({ error: 'Module Système indisponible : l’assistant root n’est pas installé (réexécutez install.sh).' });
  });

  app.get('/sys/status', guard, async () => ({ available: SYSTEM_AVAILABLE, components: await sys.componentStatus() }));

  // ---------- Cloudflare (validation DNS des certificats HTTPS) ----------
  const cfGet = async (token: string, p: string) => {
    const res = await fetch(`https://api.cloudflare.com/client/v4${p}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
    return (await res.json().catch(() => ({}))) as { success?: boolean; errors?: { message: string }[]; result?: { name: string }[] };
  };
  const cfState = () => ({ configured: getSetting('cf.configured', '0') === '1', zones: JSON.parse(getSetting('cf.zones', '[]')) as string[], options: cfOptions() });
  app.get('/sys/cloudflare', guard, async () => cfState());
  app.put('/sys/cloudflare', guard, async (req, reply) => {
    const p = z.object({ token: z.string().trim().regex(/^[A-Za-z0-9_-]{20,128}$/, 'Jeton invalide') }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: p.error.issues[0]?.message ?? 'Requête invalide' });
    // Le jeton n'est enregistré qu'après avoir prouvé qu'il peut lister des zones (sinon l'émission échouerait plus tard).
    let zones: string[];
    try {
      const r = await cfGet(p.data.token, '/zones?per_page=50');
      if (!r.success) return reply.code(400).send({ error: `Cloudflare refuse ce jeton : ${r.errors?.[0]?.message ?? 'erreur inconnue'}` });
      zones = (r.result ?? []).map((x) => x.name);
    } catch (e) { return reply.code(502).send({ error: `Cloudflare injoignable : ${(e as Error).message}` }); }
    if (zones.length === 0) return reply.code(400).send({ error: 'Ce jeton ne voit aucune zone : il lui faut « Zone → Zone → Lire » et « Zone → DNS → Modifier »' });
    try { await sys.helperOk(['cf-token-set'], 60_000, p.data.token); } catch (e) { return reply.code(500).send({ error: (e as Error).message }); }
    setSetting('cf.configured', '1'); setSetting('cf.zones', JSON.stringify(zones));
    return cfState();
  });
  app.put('/sys/cloudflare/options', guard, async (req, reply) => {
    const p = z.object({ autoHttps: z.boolean(), autoDns: z.boolean(), proxied: z.boolean() }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Requête invalide' });
    saveCfOptions(p.data);
    return cfState();
  });
  /** Demande le HTTPS de tous les sites éligibles qui n'en ont pas (les émissions s'enchaînent en arrière-plan). */
  app.post('/sys/cloudflare/enable-all', guard, async () => enableAll());
  app.delete('/sys/cloudflare', guard, async (_req, reply) => {
    try { await sys.helperOk(['cf-token-clear']); } catch (e) { return reply.code(500).send({ error: (e as Error).message }); }
    setSetting('cf.configured', '0'); setSetting('cf.zones', '[]');
    return cfState();
  });

  // ---------- installations ----------
  app.post('/sys/install', guard, async (req, reply) => {
    const p = z.object({ component: z.enum(['mariadb', 'postgresql', 'mail', 'ufw', 'certbot', 'git', 'buildtools', 'java']), hostname: z.string().trim().toLowerCase().optional() }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Requête invalide' });
    const { component, hostname } = p.data;
    if (component === 'mail' && (!hostname || !HOSTNAME.test(hostname))) return reply.code(400).send({ error: 'Nom d’hôte du serveur mail requis (ex. mail.exemple.com)' });
    try {
      const args = component === 'mail' ? ['install', 'mail', hostname!] : ['install', component];
      const job = await sys.startJob(args);
      watchJob(job);
      return { job };
    } catch (e) {
      return reply.code(409).send({ error: (e as Error).message });
    }
  });

  app.get('/sys/jobs', guard, async () => {
    const jobs = await sys.recentJobs();
    for (const j of jobs) await afterJob(j);
    return jobs;
  });

  app.get('/sys/jobs/:id', guard, async (req, reply) => {
    const job = await sys.jobInfo((req.params as { id: string }).id);
    if (!job) return reply.code(404).send({ error: 'Tâche introuvable' });
    const note = await afterJob(job);
    return { ...job, note };
  });

  // ---------- pare-feu ----------
  const firewall = async () => {
    const [st, pend] = await Promise.all([sys.helper(['ufw-status']), sys.helper(['pending'])]);
    return { ...parseUfw(st.stdout), pending: parsePending(pend.stdout).ufw };
  };
  app.get('/sys/firewall', guard, firewall);

  const rule = z.object({ target, from: cidr });
  const ruleArgs = (b: z.infer<typeof rule>) => (b.from ? [b.target, b.from] : [b.target]);
  app.post('/sys/firewall/rules', guard, async (req, reply) => {
    const p = rule.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: p.error.issues[0]?.message ?? 'Requête invalide' });
    try { await sys.helperOk(['ufw-allow', ...ruleArgs(p.data)]); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    return firewall();
  });
  app.delete('/sys/firewall/rules', guard, async (req, reply) => {
    const p = rule.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: p.error.issues[0]?.message ?? 'Requête invalide' });
    try { await sys.helperOk(['ufw-delete', ...ruleArgs(p.data)]); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    return firewall();
  });
  app.post('/sys/firewall/enable', guard, async (req, reply) => {
    const p = z.object({ targets: z.array(target).max(40).default([]) }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Requête invalide' });
    try { await sys.helperOk(['ufw-enable', ...p.data.targets]); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    return firewall();
  });
  app.post('/sys/firewall/confirm', guard, async (_req, reply) => {
    try { await sys.helperOk(['ufw-confirm']); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    return firewall();
  });
  app.post('/sys/firewall/disable', guard, async (_req, reply) => {
    try { await sys.helperOk(['ufw-disable']); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    return firewall();
  });

  // ---------- Port du panel ----------
  const panel = async () => {
    const [info, pend] = await Promise.all([sys.helper(['panel-info']), sys.helper(['pending'])]);
    const kv = Object.fromEntries(info.stdout.split('\n').map((l) => l.split('=')).filter((x) => x.length === 2));
    return {
      mode: kv.mode === 'selfsigned' ? 'selfsigned' : 'domain',
      ports: String(kv.ports ?? '').split(',').filter(Boolean).map(Number),
      firewallActive: (await sys.helper(['ssh-info'])).stdout.includes('ufw=active'),
      pending: parsePending(pend.stdout).panel,
    };
  };
  app.get('/sys/panel', guard, panel);
  app.post('/sys/panel/port', guard, async (req, reply) => {
    const p = z.object({ port: z.number().int().min(1024).max(65535) }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Port invalide (1024 à 65535)' });
    try { await sys.helperOk(['panel-port-add', String(p.data.port)], 120_000); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    return panel();
  });
  app.post('/sys/panel/confirm', guard, async (_req, reply) => {
    try { await sys.helperOk(['panel-port-confirm'], 120_000); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    return panel();
  });
  app.post('/sys/panel/revert', guard, async (_req, reply) => {
    try { await sys.helperOk(['panel-port-revert'], 120_000); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    return panel();
  });

  // ---------- SSH ----------
  const ssh = async () => {
    const [info, pend] = await Promise.all([sys.helper(['ssh-info']), sys.helper(['pending'])]);
    const kv = Object.fromEntries(info.stdout.split('\n').map((l) => l.split('=')).filter((x) => x.length === 2));
    return {
      ports: String(kv.ports ?? '').split(',').filter(Boolean).map(Number),
      socketActivated: kv.socket === 'yes',
      firewallActive: kv.ufw === 'active',
      pending: parsePending(pend.stdout).ssh,
    };
  };
  // ---------- Clés SSH (authorized_keys de root) ----------
  const listKeys = async () => {
    const r = await sys.helperOk(['sshkey-list']);
    return r.split('\n').map((l) => /^(\d+) (SHA256:\S+) (.*) \(([A-Z0-9-]+)\)$/.exec(l.trim())).filter((m): m is RegExpExecArray => !!m)
      .map((m) => ({ bits: Number(m[1]), fingerprint: m[2]!, comment: m[3]!, type: m[4]! }));
  };
  const cleanComment = (c: string) => c.replace(/[^A-Za-z0-9._@ -]/g, '').trim().slice(0, 60);
  app.get('/sys/ssh/keys', guard, async (_req, reply) => {
    try { return { keys: await listKeys() }; } catch (e) { return reply.code(500).send({ error: (e as Error).message }); }
  });
  app.post('/sys/ssh/keys', guard, async (req, reply) => {
    const p = z.object({ key: z.string().trim().min(40).max(2000) }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Clé publique attendue (ssh-ed25519 AAAA… commentaire)' });
    try { await sys.helperOk(['sshkey-add'], 30_000, p.data.key.split(/\r?\n/)[0]!); return { keys: await listKeys() }; }
    catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
  });
  /** Génère une paire ed25519 : la clé publique est autorisée, la clé privée n'est montrée qu'une fois (jamais conservée). */
  app.post('/sys/ssh/keys/generate', guard, async (req, reply) => {
    const p = z.object({ comment: z.string().max(60).default('') }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Requête invalide' });
    const comment = cleanComment(p.data.comment) || 'cle-panel';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-sshkey-'));
    try {
      const file = path.join(dir, 'id');
      await promisify(execFile)('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', comment, '-f', file], { timeout: 20_000 });
      const privateKey = fs.readFileSync(file, 'utf8'), publicKey = fs.readFileSync(`${file}.pub`, 'utf8').trim();
      const fingerprint = (await sys.helperOk(['sshkey-add'], 30_000, publicKey)).trim();
      return { privateKey, publicKey, fingerprint, comment, keys: await listKeys() };
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message.slice(0, 300) });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  app.delete('/sys/ssh/keys', guard, async (req, reply) => {
    const p = z.object({ fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/) }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Empreinte invalide' });
    try { await sys.helperOk(['sshkey-remove', p.data.fingerprint], 30_000); return { keys: await listKeys() }; }
    catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
  });
  app.get('/sys/ssh', guard, ssh);
  app.post('/sys/ssh/port', guard, async (req, reply) => {
    const p = z.object({ port: z.number().int().min(22).max(65535) }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Port invalide' });
    try { await sys.helperOk(['ssh-port-add', String(p.data.port)], 180_000); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    return ssh();
  });
  app.post('/sys/ssh/confirm', guard, async (_req, reply) => {
    try { await sys.helperOk(['ssh-port-confirm'], 180_000); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    return ssh();
  });
  app.post('/sys/ssh/revert', guard, async (_req, reply) => {
    try { await sys.helperOk(['ssh-port-revert'], 180_000); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    return ssh();
  });

  // ---------- PHP (apt) ----------
  app.get('/sys/php', guard, async () => {
    const o = await apt.overview();
    const usage = new Map(all<{ v: string; c: number }>("SELECT php_version v, COUNT(*) c FROM sites WHERE type='php' AND php_version IS NOT NULL GROUP BY php_version").map((r) => [r.v, r.c]));
    return {
      ...o,
      repo: { ...o.repo, publishes: o.repo.supported ? await apt.repoPublishes() : false },
      versions: o.versions.map((v) => ({ ...v, sites: usage.get(v.minor) ?? 0 })),
      extensions: apt.PHP_EXTENSIONS,
    };
  });
  const startPhp = async (args: string[], reply: { code: (n: number) => { send: (b: unknown) => unknown } }) => {
    try { const job = await sys.startJob(args); watchJob(job); return { job }; } catch (e) { return reply.code(409).send({ error: (e as Error).message }); }
  };
  app.post('/sys/php/repo', guard, async (_req, reply) => startPhp(['php-repo-add'], reply));
  app.post('/sys/php/install', guard, async (req, reply) => {
    const p = z.object({ version: phpVersion }).safeParse(req.body);
    return p.success ? startPhp(['php-install', p.data.version], reply) : reply.code(400).send({ error: 'Version invalide' });
  });
  app.post('/sys/php/upgrade', guard, async (req, reply) => {
    const p = z.object({ version: phpVersion }).safeParse(req.body);
    return p.success ? startPhp(['php-upgrade', p.data.version], reply) : reply.code(400).send({ error: 'Version invalide' });
  });
  app.post('/sys/php/uninstall', guard, async (req, reply) => {
    const p = z.object({ version: phpVersion }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Version invalide' });
    const n = one<{ c: number }>("SELECT COUNT(*) c FROM sites WHERE type='php' AND php_version = ?", p.data.version)?.c ?? 0;
    if (n > 0) return reply.code(409).send({ error: `${n} site(s) utilisent PHP ${p.data.version} : changez leur version d’abord` });
    return startPhp(['php-uninstall', p.data.version], reply);
  });
  app.post('/sys/php/extension', guard, async (req, reply) => {
    const p = z.object({ version: phpVersion, action: z.enum(['add', 'remove']), name: z.enum(apt.PHP_EXTENSIONS) }).safeParse(req.body);
    return p.success ? startPhp(['php-ext', p.data.version, p.data.action, p.data.name], reply) : reply.code(400).send({ error: 'Requête invalide' });
  });
}
