import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAdmin, requireAuth } from '../auth.js';
import { all, run } from '../db.js';
import * as fpm from '../services/fpm.js';
import { isRunning as siteRunning } from '../services/processManager.js';
import * as rt from '../services/runtimes.js';
import * as pc from '../services/phpConfig.js';
import * as pb from '../services/phpBuild.js';
import { diskFree } from '../services/system.js';
import { isAptManaged } from '../services/aptPhp.js';
import path from 'node:path';

const kindSchema = z.enum(['node', 'php']);
const versionSchema = z.string().regex(/^\d+\.\d+\.\d+$/, 'Version invalide');

function usage(): rt.Usage {
  const nodeSites = new Map<string, number>();
  const phpSites = new Map<string, number>();
  for (const r of all<{ v: string; c: number }>("SELECT node_version v, COUNT(*) c FROM sites WHERE type='node' AND node_version IS NOT NULL GROUP BY node_version")) nodeSites.set(r.v, r.c);
  for (const r of all<{ v: string; c: number }>("SELECT php_version v, COUNT(*) c FROM sites WHERE type='php' AND php_version IS NOT NULL GROUP BY php_version")) phpSites.set(r.v, r.c);
  return { nodeSites, phpSites };
}

/** Après installation ou mise à jour PHP : relance php-fpm sur la nouvelle version et démarre ce qui manque. */
async function afterPhpChange(minor: string) {
  if (fpm.isRunning(minor)) await fpm.restart(minor);
  await fpm.reconcile();
}

export default async function runtimeRoutes(app: FastifyInstance) {
  /** Versions installées, pour les formulaires de sites (tous les comptes). */
  app.get('/runtimes/installed', { preHandler: requireAuth }, async () => ({
    node: rt.listInstalled('node').map((i) => i.version),
    php: rt.phpInstalledMinors(),
  }));

  app.get('/runtimes', { preHandler: requireAdmin }, async () => {
    const o = await rt.overview(usage());
    const php = o.php as { installed?: { minor: string }[] } | null;
    if (php?.installed) for (const i of php.installed) Object.assign(i, { fpm: fpm.isRunning(i.minor) });
    return o;
  });

  app.post('/runtimes/refresh', { preHandler: requireAdmin }, async () => {
    await rt.refreshAll();
    return rt.overview(usage());
  });

  app.get('/runtimes/jobs', { preHandler: requireAdmin }, async () => rt.listJobs());

  app.post('/runtimes/:kind/install', { preHandler: requireAdmin }, async (req, reply) => {
    const kind = kindSchema.safeParse((req.params as { kind: string }).kind);
    const body = z.object({ version: versionSchema, flavor: z.enum(['minimal', 'common', 'bulk']).optional() }).safeParse(req.body);
    if (!kind.success || !body.success) return reply.code(400).send({ error: 'Requête invalide' });
    try {
      return rt.startInstall(kind.data, body.data.version, kind.data === 'php' ? () => afterPhpChange(rt.minorOf(body.data.version)) : undefined, { flavor: body.data.flavor });
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });

  // ---------- PHP : compilation depuis les sources (static-php-cli) ----------
  app.get('/runtimes/php/build', { preHandler: requireAdmin }, async () => {
    const [flavors, upstream, free] = await Promise.all([pc.flavorCatalog(), rt.phpUpstream().catch(() => []), diskFree(pb.BUILD_DIR).catch(() => null)]);
    return {
      supported: process.platform === 'linux', ready: pb.buildReady(), state: pb.getBuildState(), catalog: pb.EXT_CATALOG,
      presets: Object.fromEntries(flavors.map((f) => [f.id, f.extensions.filter((e) => e in pb.EXT_CATALOG)])),
      latest: upstream.map((u) => ({ minor: u.minor, version: u.version, security: u.security })),
      installed: rt.listInstalled('php').map((i) => ({ version: i.version, flavor: i.flavor })), free,
    };
  });
  app.post('/runtimes/php/build', { preHandler: requireAdmin }, async (req, reply) => {
    const p = z.object({ version: z.string().regex(/^\d+\.\d+\.\d+$/), extensions: z.array(z.string().max(30)).min(1).max(80) }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Requête invalide' });
    try {
      await pb.startBuild(p.data.version, p.data.extensions, async (ok) => { if (ok) await afterPhpChange(rt.minorOf(p.data.version)); });
    } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    return { started: true };
  });

  // ---------- PHP : paquets d'extensions, extensions chargées, fonctions autorisées, réglages ----------
  const minorSchema = z.string().regex(/^\d+\.\d+$/);
  const phpBin = (minor: string) => {
    const i = rt.phpForMinor(minor);
    return i ? path.join(i.dir, 'bin', 'php') : null;
  };

  app.get('/runtimes/php/flavors', { preHandler: requireAdmin }, async () => ({ flavors: await pc.flavorCatalog(), help: pc.EXT_HELP }));

  app.get('/runtimes/php/:minor/config', { preHandler: requireAdmin }, async (req, reply) => {
    const minor = minorSchema.safeParse((req.params as { minor: string }).minor);
    if (!minor.success) return reply.code(400).send({ error: 'Branche invalide' });
    const inst = rt.phpForMinor(minor.data);
    if (!inst) return reply.code(404).send({ error: isAptManaged(minor.data) ? 'Cette version est gérée par apt (page Système) : réglages non disponibles ici' : 'Version non installée' });
    const [flavors, loaded] = await Promise.all([pc.flavorCatalog(), pc.loadedExtensions(phpBin(minor.data)!)]);
    return {
      version: inst.version, flavor: inst.flavor, config: pc.readConfig(minor.data), loaded, flavors, help: pc.EXT_HELP,
      groups: pc.FUNCTION_GROUPS, presets: pc.PRESETS,
    };
  });

  app.put('/runtimes/php/:minor/config', { preHandler: requireAdmin }, async (req, reply) => {
    const minor = minorSchema.safeParse((req.params as { minor: string }).minor);
    const bin = minor.success ? phpBin(minor.data) : null;
    if (!minor.success || !bin) return reply.code(404).send({ error: 'Version non installée' });
    let cfg: pc.PhpConfig;
    try {
      cfg = pc.sanitize(req.body);
      await pc.checkIni(bin, cfg);
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
    pc.saveConfig(minor.data, cfg);
    // php-fpm relit son php.ini au redémarrage (les requêtes en cours se terminent avant l'arrêt).
    if (fpm.isRunning(minor.data)) await fpm.restart(minor.data);
    return { config: cfg, restarted: fpm.isRunning(minor.data) };
  });

  /** Change de paquet d'extensions pour une version déjà installée (réinstalle le même build avec un autre paquet). */
  app.post('/runtimes/php/:version/flavor', { preHandler: requireAdmin }, async (req, reply) => {
    const version = versionSchema.safeParse((req.params as { version: string }).version);
    const body = z.object({ flavor: z.enum(['minimal', 'common', 'bulk']) }).safeParse(req.body);
    if (!version.success || !body.success) return reply.code(400).send({ error: 'Requête invalide' });
    const cur = rt.listInstalled('php').find((i) => i.version === version.data);
    if (!cur) return reply.code(404).send({ error: 'Version non installée' });
    if (cur.flavor === body.data.flavor) return reply.code(400).send({ error: 'Ce paquet est déjà installé' });
    try {
      return rt.startInstall('php', version.data, () => afterPhpChange(rt.minorOf(version.data)), { flavor: body.data.flavor, replace: true });
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });

  /**
   * Mise à jour d'une version vers un correctif plus récent de la même branche :
   * installe la nouvelle, y bascule les sites, puis retire l'ancienne si plus aucun site ne tourne dessus.
   */
  app.post('/runtimes/:kind/upgrade', { preHandler: requireAdmin }, async (req, reply) => {
    const kind = kindSchema.safeParse((req.params as { kind: string }).kind);
    const body = z.object({ from: versionSchema, to: versionSchema }).safeParse(req.body);
    if (!kind.success || !body.success) return reply.code(400).send({ error: 'Requête invalide' });
    const { from, to } = body.data;
    const k = kind.data;
    if (!rt.isInstalled(k, from)) return reply.code(404).send({ error: 'Version source non installée' });
    if (rt.cmpVersion(to, from) <= 0) return reply.code(400).send({ error: 'La version cible doit être plus récente' });
    const sameLine = k === 'node' ? rt.majorOf(to) === rt.majorOf(from) : rt.minorOf(to) === rt.minorOf(from);
    if (!sameLine) return reply.code(400).send({ error: 'Mise à jour limitée à la même branche (changez de branche en installant la nouvelle version)' });

    const switchOver = async () => {
      if (k === 'node') {
        const sites = all<{ id: number }>("SELECT id FROM sites WHERE type='node' AND node_version = ?", from);
        run("UPDATE sites SET node_version = ? WHERE type='node' AND node_version = ?", to, from);
        // Un site en cours d'exécution garde l'ancien binaire jusqu'à son redémarrage : on conserve alors l'ancienne version.
        if (!sites.some((s) => siteRunning(s.id))) await rt.uninstall('node', from);
      } else {
        await afterPhpChange(rt.minorOf(to));
        await rt.uninstall('php', from);
      }
    };

    try {
      if (rt.isInstalled(k, to)) {
        await switchOver();
        return { state: 'done', kind: k, version: to, step: 'Terminé', pct: 100 };
      }
      return rt.startInstall(k, to, switchOver);
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });

  app.delete('/runtimes/:kind/:version', { preHandler: requireAdmin }, async (req, reply) => {
    const p = req.params as { kind: string; version: string };
    const kind = kindSchema.safeParse(p.kind);
    const version = versionSchema.safeParse(p.version);
    if (!kind.success || !version.success) return reply.code(400).send({ error: 'Requête invalide' });
    const u = usage();
    if (kind.data === 'node' && (u.nodeSites.get(version.data) ?? 0) > 0) {
      return reply.code(409).send({ error: `${u.nodeSites.get(version.data)} site(s) utilisent cette version` });
    }
    if (kind.data === 'php') {
      const minor = rt.minorOf(version.data);
      const lastOfMinor = rt.listInstalled('php').filter((i) => rt.minorOf(i.version) === minor).length === 1;
      if (lastOfMinor && (u.phpSites.get(minor) ?? 0) > 0) {
        return reply.code(409).send({ error: `${u.phpSites.get(minor)} site(s) utilisent PHP ${minor}` });
      }
    }
    try {
      if (kind.data === 'php') await fpm.stop(rt.minorOf(version.data));
      await rt.uninstall(kind.data, version.data);
      if (kind.data === 'php') await fpm.reconcile();
    } catch (e) {
      return reply.code(500).send({ error: (e as Error).message });
    }
    return { ok: true };
  });
}
