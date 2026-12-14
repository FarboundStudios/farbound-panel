import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../auth.js';
import { getSetting, one, setSetting } from '../db.js';
import { heavyFiles, normalizeExcludes } from '../services/heavyFiles.js';
import type { Site } from '../types.js';

const key = (id: number) => `heavy.exclude.${id}`;
const readExcludes = (id: number): string[] => { try { return normalizeExcludes(JSON.parse(getSetting(key(id), '[]')) as string[]); } catch { return []; } };

function loadSite(req: FastifyRequest, reply: FastifyReply): Site | undefined {
  const site = one<Site>('SELECT * FROM sites WHERE id = ?', Number((req.params as { id: string }).id));
  if (!site || (req.user!.role !== 'admin' && site.owner_id !== req.user!.id)) { reply.code(404).send({ error: 'Site introuvable' }); return undefined; }
  return site;
}

export default async function diskUsageRoutes(app: FastifyInstance) {
  /** Fichiers et dossiers les plus lourds d'un site, hors dossiers exclus. `?refresh=1` force une nouvelle analyse. */
  app.get('/sites/:id/heavy', { preHandler: requireAuth }, async (req, reply) => {
    const site = loadSite(req, reply); if (!site) return;
    return heavyFiles(site.root_dir, readExcludes(site.id), (req.query as { refresh?: string }).refresh === '1');
  });

  /** Dossiers à ignorer lors de l'analyse (ex. node_modules). Mémorisés par site. */
  app.put('/sites/:id/heavy/exclusions', { preHandler: requireAuth }, async (req, reply) => {
    const site = loadSite(req, reply); if (!site) return;
    const p = z.object({ list: z.array(z.string().max(300)).max(60) }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Requête invalide' });
    const list = normalizeExcludes(p.data.list);
    setSetting(key(site.id), JSON.stringify(list));
    return { list };
  });
}
