import type { FastifyInstance, FastifyRequest } from 'fastify';
import fs from 'node:fs/promises';
import { z } from 'zod';
import { listBans, requireAdmin, requireAuth, unban } from '../auth.js';
import { HOST, MOCK, WAF_LOG } from '../config.js';
import { all, one, run } from '../db.js';
import type { Site } from '../types.js';
import * as ftp from '../services/ftp.js';
import { matches, parseCidr, rebuildGlobal, type IpRule } from '../services/ipRules.js';
import { applyAll, applySite } from '../services/nginx.js';
import { listPorts } from '../services/ports.js';
import { WAF_CATEGORIES, enabledCategories, setEnabledCategories } from '../services/waf.js';

const MAX_RULES = 500;

function loadSite(req: FastifyRequest, siteId: number): Site | undefined {
  const site = one<Site>('SELECT * FROM sites WHERE id = ?', siteId);
  if (!site || (req.user!.role !== 'admin' && site.owner_id !== req.user!.id)) return undefined;
  return site;
}

export default async function securityRoutes(app: FastifyInstance) {
  // ---------- ports ouverts ----------
  app.get('/security/ports', { preHandler: requireAdmin }, async () => listPorts());

  // ---------- audit ----------
  app.get('/security/audit', { preHandler: requireAdmin }, async (req) => {
    type Finding = { level: 'high' | 'warn' | 'info' | 'ok'; title: string; detail: string };
    const f: Finding[] = [];
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      f.push({ level: 'high', title: 'Le panel tourne en root', detail: 'Les sites et le FTP héritent de ces privilèges. Utilisez un utilisateur dédié.' });
    }
    if (!['127.0.0.1', '::1', 'localhost'].includes(HOST)) {
      f.push({ level: 'warn', title: 'Le panel écoute sur toutes les interfaces', detail: `HOST=${HOST}. Préférez 127.0.0.1 derrière un nginx en HTTPS.` });
    }
    if (req.headers['x-forwarded-for'] && process.env.TRUST_PROXY !== '1') {
      f.push({ level: 'warn', title: 'Proxy détecté mais TRUST_PROXY non activé', detail: 'Le panel voit l’IP du proxy : les règles IP, le bannissement et les journaux ne distinguent pas les visiteurs. Définissez TRUST_PROXY=1.' });
    }
    const ports = await listPorts();
    for (const p of ports.ports.filter((x) => x.risk)) {
      f.push({ level: p.risk!, title: `Port ${p.port}/${p.proto} exposé${p.label ? ` (${p.label})` : ''}`, detail: p.riskReason ?? '' });
    }
    const ftpS = ftp.readSettings();
    if (ftpS.enabled && !ftp.tlsAvailable()) f.push({ level: 'warn', title: 'FTP sans chiffrement', detail: 'Les mots de passe FTP circulent en clair. Définissez FTP_TLS_CERT / FTP_TLS_KEY.' });
    else if (ftpS.enabled && !ftpS.requireTls) f.push({ level: 'info', title: 'TLS FTP facultatif', detail: 'Un client peut encore se connecter sans chiffrement. Activez « exiger TLS ».' });
    const sites = all<Site>('SELECT * FROM sites');
    const noWaf = sites.filter((s) => s.waf_mode === 'off');
    if (noWaf.length) f.push({ level: 'info', title: `${noWaf.length} site(s) sans WAF`, detail: noWaf.map((s) => s.domain).join(', ') });
    const bans = listBans();
    if (bans.length) f.push({ level: 'info', title: `${bans.length} IP bannie(s) automatiquement`, detail: bans.map((b) => b.ip).join(', ') });
    if (MOCK) f.push({ level: 'info', title: 'Mode développement', detail: 'La configuration nginx est écrite sans être rechargée : WAF et règles IP ne sont pas actifs.' });
    if (!f.some((x) => x.level === 'high' || x.level === 'warn')) f.push({ level: 'ok', title: 'Aucun problème majeur détecté', detail: 'Ces contrôles ne remplacent pas un audit complet.' });
    return f;
  });

  // ---------- règles IP ----------
  app.get('/security/ip-rules', { preHandler: requireAuth }, async (req, reply) => {
    const q = z.object({ site_id: z.coerce.number().int().optional() }).parse(req.query);
    if (q.site_id) {
      if (!loadSite(req, q.site_id)) return reply.code(404).send({ error: 'Site introuvable' });
      return all<IpRule>('SELECT * FROM ip_rules WHERE site_id = ? ORDER BY id', q.site_id);
    }
    if (req.user!.role !== 'admin') return reply.code(403).send({ error: 'Réservé aux administrateurs' });
    return all<IpRule>('SELECT * FROM ip_rules WHERE site_id IS NULL ORDER BY id');
  });

  app.post('/security/ip-rules', { preHandler: requireAuth }, async (req, reply) => {
    const p = z.object({
      site_id: z.number().int().nullable().default(null),
      action: z.enum(['allow', 'deny']),
      cidr: z.string().max(64),
      note: z.string().max(100).default(''),
    }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Requête invalide' });
    const d = p.data;
    let site: Site | undefined;
    if (d.site_id === null) {
      if (req.user!.role !== 'admin') return reply.code(403).send({ error: 'Réservé aux administrateurs' });
      if (d.action !== 'deny') return reply.code(400).send({ error: 'La liste globale n’accepte que des blocages' });
    } else {
      site = loadSite(req, d.site_id);
      if (!site) return reply.code(404).send({ error: 'Site introuvable' });
    }
    let parsed;
    try { parsed = parseCidr(d.cidr); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    if (parsed.prefix === 0) return reply.code(400).send({ error: 'Plage trop large (/0)' });
    // Garde-fou anti auto-blocage : on ne laisse pas bloquer l'IP depuis laquelle la règle est créée.
    if (d.action === 'deny' && matches([parsed.cidr], req.ip)) {
      return reply.code(400).send({ error: `Cette règle bloquerait votre propre adresse (${req.ip})` });
    }
    const count = one<{ c: number }>('SELECT COUNT(*) c FROM ip_rules WHERE site_id IS ?', d.site_id)!.c;
    if (count >= MAX_RULES) return reply.code(400).send({ error: `Limite de ${MAX_RULES} règles atteinte` });
    if (one('SELECT 1 FROM ip_rules WHERE site_id IS ? AND cidr = ? AND action = ?', d.site_id, parsed.cidr, d.action)) {
      return reply.code(409).send({ error: 'Cette règle existe déjà' });
    }
    const r = run('INSERT INTO ip_rules (site_id, action, cidr, note, created_at) VALUES (?,?,?,?,?)', d.site_id, d.action, parsed.cidr, d.note, Date.now());
    const id = Number(r.lastInsertRowid);
    try {
      if (site) await applySite(site);
      else { rebuildGlobal(); await applyAll(); }
    } catch (e) {
      run('DELETE FROM ip_rules WHERE id = ?', id);
      rebuildGlobal();
      return reply.code(500).send({ error: (e as Error).message });
    }
    return one<IpRule>('SELECT * FROM ip_rules WHERE id = ?', id);
  });

  app.delete('/security/ip-rules/:id', { preHandler: requireAuth }, async (req, reply) => {
    const rule = one<IpRule>('SELECT * FROM ip_rules WHERE id = ?', Number((req.params as { id: string }).id));
    if (!rule) return reply.code(404).send({ error: 'Règle introuvable' });
    let site: Site | undefined;
    if (rule.site_id === null) {
      if (req.user!.role !== 'admin') return reply.code(403).send({ error: 'Réservé aux administrateurs' });
    } else {
      site = loadSite(req, rule.site_id);
      if (!site) return reply.code(404).send({ error: 'Règle introuvable' });
    }
    run('DELETE FROM ip_rules WHERE id = ?', rule.id);
    try {
      if (site) await applySite(site);
      else { rebuildGlobal(); await applyAll(); }
    } catch (e) {
      run('INSERT INTO ip_rules (id, site_id, action, cidr, note, created_at) VALUES (?,?,?,?,?,?)', rule.id, rule.site_id, rule.action, rule.cidr, rule.note, rule.created_at);
      rebuildGlobal();
      return reply.code(500).send({ error: (e as Error).message });
    }
    return { ok: true };
  });

  // ---------- bannissements automatiques ----------
  app.get('/security/bans', { preHandler: requireAdmin }, async () => listBans());
  app.delete('/security/bans/:ip', { preHandler: requireAdmin }, async (req) => ({ ok: unban(decodeURIComponent((req.params as { ip: string }).ip)) }));

  // ---------- WAF ----------
  app.get('/security/waf', { preHandler: requireAdmin }, async () => {
    const on = enabledCategories();
    const sites = all<Site & { owner: string }>('SELECT s.*, u.username AS owner FROM sites s JOIN users u ON u.id = s.owner_id ORDER BY s.id');
    return {
      categories: WAF_CATEGORIES.map((c) => ({ id: c.id, label: c.label, description: c.description, enabled: on.includes(c.id) })),
      sites: sites.map((s) => ({ id: s.id, domain: s.domain, owner: s.owner, waf_mode: s.waf_mode, rate_limit: s.rate_limit })),
      logPath: WAF_LOG,
      active: !MOCK,
    };
  });

  app.put('/security/waf', { preHandler: requireAdmin }, async (req, reply) => {
    const p = z.object({ categories: z.array(z.string()) }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Requête invalide' });
    const before = enabledCategories();
    setEnabledCategories(p.data.categories);
    try {
      await applyAll();
    } catch (e) {
      setEnabledCategories(before);
      return reply.code(500).send({ error: (e as Error).message });
    }
    return { categories: enabledCategories() };
  });

  app.get('/security/waf/events', { preHandler: requireAdmin }, async () => {
    let text = '';
    try {
      const fh = await fs.open(WAF_LOG, 'r');
      try {
        const { size } = await fh.stat();
        const len = Math.min(size, 128 * 1024);
        const buf = Buffer.alloc(len);
        await fh.read(buf, 0, len, size - len);
        text = buf.toString('utf8');
      } finally { await fh.close(); }
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      return { events: [], note: code === 'ENOENT' ? 'Aucun événement enregistré pour le moment.' : 'Journal illisible par le panel (ajoutez son utilisateur au groupe « adm » ou définissez WAF_LOG).' };
    }
    const events = text.split('\n').slice(-400).reverse().flatMap((line) => {
      const m = /^(\S+) (\S+) "([^"]*)" cat=\[([^\]]*)\] ua="([^"]*)"/.exec(line);
      return m ? [{ time: m[1], ip: m[2], request: m[3], categories: m[4]!.trim().split(/\s+/).filter(Boolean), ua: m[5] }] : [];
    }).slice(0, 100);
    return { events, note: null };
  });
}
