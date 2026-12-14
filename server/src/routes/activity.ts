import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../auth.js';
import { listActivity } from '../services/activity.js';

export default async function activityRoutes(app: FastifyInstance) {
  /** Journal d'activité : l'administrateur voit tout, chaque utilisateur voit seulement ses propres actions. */
  app.get('/activity', { preHandler: requireAuth }, async (req, reply) => {
    const q = z.object({
      limit: z.coerce.number().int().min(1).max(500).default(100),
      before: z.coerce.number().int().optional(),
      q: z.string().max(80).optional(),
    }).safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: 'Paramètres invalides' });
    const admin = req.user!.role === 'admin';
    return listActivity({ userId: admin ? undefined : req.user!.id, q: q.data.q, before: q.data.before, limit: q.data.limit });
  });
}
