import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../auth.js';
import { all, one, run } from '../db.js';
import { applySite } from '../services/nginx.js';
import { MAX_RULES, PRESET_PHP_PROJECT, parseNames } from '../services/siteRules.js';
import type { Site, SiteRule } from '../types.js';

const createSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('block'), paths: z.string().max(2000), code: z.union([z.literal(403), z.literal(404)]).default(404) }),
  z.object({ kind: z.literal('forward'), paths: z.string().max(2000), target_site_id: z.number().int().positive() }),
]);

function loadSite(req: FastifyRequest, reply: FastifyReply): Site | undefined {
  const site = one<Site>('SELECT * FROM sites WHERE id = ?', Number((req.params as { id: string }).id));
  if (!site || (req.user!.role !== 'admin' && site.owner_id !== req.user!.id)) { reply.code(404).send({ error: 'Site introuvable' }); return undefined; }
  return site;
}

/** Sites vers lesquels un chemin peut être transmis : PHP ou Node.js, appartenant à l'utilisateur (tous pour un admin), autres que le site lui-même. */
function targetsOf(req: FastifyRequest, site: Site): Site[] {
  const list = all<Site>("SELECT * FROM sites WHERE id != ? AND type IN ('php','node') ORDER BY domain", site.id);
  return req.user!.role === 'admin' ? list : list.filter((s) => s.owner_id === req.user!.id);
}

export default async function siteRuleRoutes(app: FastifyInstance) {
  const guard = { preHandler: requireAuth };

  const state = (req: FastifyRequest, site: Site) => ({
    rules: all<SiteRule>('SELECT * FROM site_rules WHERE site_id = ? ORDER BY id', site.id).map((r) => ({
      id: r.id, kind: r.kind, paths: r.paths.split(',').filter(Boolean), code: r.code,
      target: r.target_site_id ? (one<{ id: number; domain: string }>('SELECT id, domain FROM sites WHERE id = ?', r.target_site_id) ?? null) : null,
    })),
    targets: targetsOf(req, site).map((s) => ({ id: s.id, domain: s.domain, type: s.type })),
    preset: PRESET_PHP_PROJECT,
  });

  app.get('/sites/:id/rules', guard, async (req, reply) => {
    const site = loadSite(req, reply);
    if (site) return state(req, site);
  });

  app.post('/sites/:id/rules', guard, async (req, reply) => {
    const site = loadSite(req, reply);
    if (!site) return;
    const p = createSchema.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Requête invalide' });
    const d = p.data;
    let names: string[];
    try { names = parseNames(d.paths); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    if (names.includes('*')) {
      if (d.kind !== 'forward' || site.type !== 'static') return reply.code(400).send({ error: '« * » (tout le reste) : seulement « Transmettre », sur un site de type Statique' });
      if (one('SELECT 1 FROM site_rules WHERE site_id = ? AND paths = ?', site.id, '*')) return reply.code(409).send({ error: 'Ce site transmet déjà « tout le reste »' });
    }
    if (one<{ c: number }>('SELECT COUNT(*) c FROM site_rules WHERE site_id = ?', site.id)!.c >= MAX_RULES) {
      return reply.code(409).send({ error: `Limite atteinte (${MAX_RULES} règles par site)` });
    }
    let target: number | null = null;
    if (d.kind === 'forward') {
      const t = targetsOf(req, site).find((s) => s.id === d.target_site_id);
      if (!t) return reply.code(400).send({ error: 'Site de destination introuvable (PHP ou Node.js, à vous)' });
      if (t.type === 'node' && !t.port) return reply.code(400).send({ error: 'Ce site Node.js n’a pas de port' });
      target = t.id;
    }
    const r = run('INSERT INTO site_rules (site_id, kind, paths, code, target_site_id, created_at) VALUES (?,?,?,?,?,?)',
      site.id, d.kind, names.join(','), d.kind === 'block' ? d.code : 404, target, Date.now());
    try {
      await applySite(site);
    } catch (e) {
      run('DELETE FROM site_rules WHERE id = ?', Number(r.lastInsertRowid));
      return reply.code(500).send({ error: (e as Error).message });
    }
    return state(req, site);
  });

  app.delete('/sites/:id/rules/:rid', guard, async (req, reply) => {
    const site = loadSite(req, reply);
    if (!site) return;
    const rule = one<SiteRule>('SELECT * FROM site_rules WHERE id = ? AND site_id = ?', Number((req.params as { rid: string }).rid), site.id);
    if (!rule) return reply.code(404).send({ error: 'Règle introuvable' });
    run('DELETE FROM site_rules WHERE id = ?', rule.id);
    try {
      await applySite(site);
    } catch (e) {
      run('INSERT INTO site_rules (id, site_id, kind, paths, code, target_site_id, created_at) VALUES (?,?,?,?,?,?,?)', rule.id, rule.site_id, rule.kind, rule.paths, rule.code, rule.target_site_id, rule.created_at);
      return reply.code(500).send({ error: (e as Error).message });
    }
    return state(req, site);
  });
}
