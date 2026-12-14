import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import crypto from 'node:crypto';
import { z } from 'zod';
import { requireAuth } from '../auth.js';
import { one, run } from '../db.js';
import { encrypt } from '../secrets.js';
import * as gd from '../services/gitDeploy.js';
import { which } from '../services/dbImport.js';
import { logActivity } from '../services/activity.js';
import type { Site } from '../types.js';

function loadSite(req: FastifyRequest, reply: FastifyReply): Site | undefined {
  const site = one<Site>('SELECT * FROM sites WHERE id = ?', Number((req.params as { id: string }).id));
  if (!site || (req.user!.role !== 'admin' && site.owner_id !== req.user!.id)) { reply.code(404).send({ error: 'Site introuvable' }); return undefined; }
  return site;
}

const view = async (site: Site) => {
  const c = gd.getConfig(site.id);
  return {
    gitInstalled: !!(await which(['git'])),
    config: c ? { repo: c.repo, branch: c.branch, auth: c.auth, hasToken: !!c.token_enc, post_command: c.post_command, auto_deps: !!c.auto_deps, auto_restart: !!c.auto_restart } : null,
    publicKey: gd.publicKey(site.id),
    webhookPath: c ? `/api/hooks/git/${site.id}/${c.webhook_secret}` : null,
    deploying: gd.isDeploying(site.id),
    deploys: gd.listDeploys(site.id),
  };
};

export default async function gitRoutes(app: FastifyInstance) {
  app.get('/sites/:id/git', { preHandler: requireAuth }, async (req, reply) => {
    const site = loadSite(req, reply);
    if (site) return view(site);
  });

  app.put('/sites/:id/git', { preHandler: requireAuth }, async (req, reply) => {
    const site = loadSite(req, reply);
    if (!site) return;
    const p = z.object({
      repo: z.string().trim().refine(gd.validRepo, 'Adresse invalide (https://… ou git@hôte:chemin.git)'),
      branch: z.string().trim().refine(gd.validBranch, 'Nom de branche invalide'),
      auth: z.enum(['none', 'token', 'key']),
      token: z.string().max(500).optional(),
      post_command: z.string().max(2000).default(''),
      auto_deps: z.boolean().default(true), auto_restart: z.boolean().default(true),
    }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: p.error.issues[0]?.message ?? 'Requête invalide' });
    const d = p.data, cur = gd.getConfig(site.id);
    if (d.auth === 'token' && !d.token && !cur?.token_enc) return reply.code(400).send({ error: 'Collez un jeton d’accès pour ce mode' });
    if (d.auth === 'key' && /^https:/.test(d.repo)) return reply.code(400).send({ error: 'La clé de déploiement s’utilise avec une adresse SSH (git@github.com:proprietaire/depot.git)' });
    try { if (d.auth === 'key') await gd.ensureKey(site.id); } catch (e) { return reply.code(500).send({ error: (e as Error).message }); }
    const tokenEnc = d.auth === 'token' ? (d.token ? encrypt(d.token) : cur?.token_enc ?? null) : null;
    run(`INSERT INTO site_git (site_id, repo, branch, auth, token_enc, post_command, auto_deps, auto_restart, webhook_secret) VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(site_id) DO UPDATE SET repo=excluded.repo, branch=excluded.branch, auth=excluded.auth, token_enc=excluded.token_enc, post_command=excluded.post_command, auto_deps=excluded.auto_deps, auto_restart=excluded.auto_restart`,
      site.id, d.repo, d.branch, d.auth, tokenEnc, d.post_command, d.auto_deps ? 1 : 0, d.auto_restart ? 1 : 0, gd.newSecret());
    return view(site);
  });

  app.delete('/sites/:id/git', { preHandler: requireAuth }, async (req, reply) => {
    const site = loadSite(req, reply);
    if (!site) return;
    run('DELETE FROM site_git WHERE site_id = ?', site.id);
    return { ok: true };
  });

  app.post('/sites/:id/git/regenerate-secret', { preHandler: requireAuth }, async (req, reply) => {
    const site = loadSite(req, reply);
    if (!site) return;
    if (!gd.getConfig(site.id)) return reply.code(404).send({ error: 'Aucun dépôt configuré' });
    run('UPDATE site_git SET webhook_secret = ? WHERE site_id = ?', gd.newSecret(), site.id);
    return view(site);
  });

  app.post('/sites/:id/git/deploy', { preHandler: requireAuth }, async (req, reply) => {
    const site = loadSite(req, reply);
    if (!site) return;
    try { await gd.startDeploy(site, 'manual'); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    return view(site);
  });

  /**
   * Webhook public (GitHub, GitLab, Gitea, Bitbucket…) : l'adresse contient un secret propre au site.
   * Un « push » sur une autre branche que celle configurée est ignoré ; les événements « ping » aussi.
   */
  const lastHook = new Map<number, number>();
  app.post('/hooks/git/:id/:secret', async (req, reply) => {
    const { id, secret } = req.params as { id: string; secret: string };
    const site = one<Site>('SELECT * FROM sites WHERE id = ?', Number(id));
    const cfg = site ? gd.getConfig(site.id) : undefined;
    const a = Buffer.from(String(secret)), b = Buffer.from(cfg?.webhook_secret ?? 'x'.repeat(48));
    if (!site || !cfg || a.length !== b.length || !crypto.timingSafeEqual(a, b)) return reply.code(404).send({ error: 'Introuvable' });
    const body = (req.body ?? {}) as { ref?: string; zen?: string };
    if (body.zen) return { ignored: 'ping' };
    if (typeof body.ref === 'string' && body.ref !== `refs/heads/${cfg.branch}`) return { ignored: `branche ${body.ref}` };
    if (Date.now() - (lastHook.get(site.id) ?? 0) < 10_000) return reply.code(429).send({ error: 'Trop rapproché' });
    lastHook.set(site.id, Date.now());
    try { await gd.startDeploy(site, 'webhook'); } catch (e) { return reply.code(409).send({ error: (e as Error).message }); }
    logActivity({ username: 'webhook', action: 'Déploiement Git (webhook)', target: site.domain, ip: req.ip });
    return reply.code(202).send({ started: true });
  });
}
