import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../auth.js';
import { SYSTEM_AVAILABLE } from '../config.js';
import { all, getSetting, one, run, setSetting } from '../db.js';
import { applySite, canonicalWww } from '../services/nginx.js';
import { cfConfigured, cfOptions, inZone, refreshCertificate, upsertDns } from '../services/siteHttps.js';
import type { Redirect, Site } from '../types.js';

const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
/** Adresse de destination : http(s) uniquement, sans caractère qui permettrait d'injecter de la configuration nginx (espace, guillemet, ;, {, }, $, \). */
const URL_TARGET = /^https?:\/\/[A-Za-z0-9._~:/?#@!&()*+,=%-]+$/;
const MAX_REDIRECTS = 20;

const createSchema = z.object({
  host: z.string().trim().toLowerCase().regex(HOST, 'Nom de domaine invalide'),
  target: z.string().trim().max(500).refine((t) => t === '@' || URL_TARGET.test(t), 'Destination : « @ » (domaine du site) ou une adresse http(s)://…'),
  code: z.union([z.literal(301), z.literal(302), z.literal(307), z.literal(308)]).default(301),
  keep_path: z.boolean().default(true),
});
type NewRedirect = z.infer<typeof createSchema>;

function loadSite(req: FastifyRequest, reply: FastifyReply): Site | undefined {
  const site = one<Site>('SELECT * FROM sites WHERE id = ?', Number((req.params as { id: string }).id));
  if (!site || (req.user!.role !== 'admin' && site.owner_id !== req.user!.id)) { reply.code(404).send({ error: 'Site introuvable' }); return undefined; }
  return site;
}

/** `www.<domaine>` pour un domaine « nu » (monsite.com, monsite.co.uk) ; null sinon (sous-domaine, déjà en www). */
export function wwwOf(domain: string): string | null {
  if (domain.startsWith('www.')) return null;
  const labels = domain.split('.');
  const secondLevel = labels.length === 3 && /^(co|com|org|net|gov|ac|edu)$/.test(labels[1]!) && labels[2]!.length === 2;
  return labels.length === 2 || secondLevel ? `www.${domain}` : null;
}

/** Insère la redirection (contrôles de conflit inclus). Retourne un message d'erreur, ou null si c'est fait. */
export function insertRedirect(site: Site, d: NewRedirect): string | null {
  if (d.host === site.domain) return 'Ce nom est déjà le domaine principal du site';
  if (one('SELECT 1 FROM sites WHERE domain = ?', d.host)) return 'Ce nom est déjà utilisé par un autre site';
  if (one('SELECT 1 FROM site_redirects WHERE host = ?', d.host)) return 'Ce nom est déjà redirigé';
  if (one<{ c: number }>('SELECT COUNT(*) c FROM site_redirects WHERE site_id = ?', site.id)!.c >= MAX_REDIRECTS) return `Limite atteinte (${MAX_REDIRECTS} redirections par site)`;
  run('INSERT INTO site_redirects (site_id, host, target, code, keep_path, created_at) VALUES (?,?,?,?,?,?)', site.id, d.host, d.target, d.code, d.keep_path ? 1 : 0, Date.now());
  return null;
}

export default async function redirectRoutes(app: FastifyInstance) {
  const guard = { preHandler: requireAuth };

  const state = (siteId: number) => {
    const cur = one<Site>('SELECT * FROM sites WHERE id = ?', siteId)!;
    const covered = (cur.cert_hosts ?? cur.domain).split(',');
    const www = wwwOf(cur.domain);
    return {
      domain: cur.domain,
      canonicalWww: !!canonicalWww(cur),
      wwwName: www,
      https: cur.https === 1,
      certReady: !!cur.cert_expires,
      redirects: all<Redirect>('SELECT * FROM site_redirects WHERE site_id = ? ORDER BY id', cur.id).map((r) => ({
        ...r,
        keep_path: !!r.keep_path,
        // Le nom est-il dans le certificat ? Sinon la redirection n'a lieu qu'en HTTP.
        httpsReady: cur.https === 1 && !!cur.cert_expires && covered.includes(r.host),
        inZone: SYSTEM_AVAILABLE && cfConfigured() && inZone(r.host),
      })),
      suggestWww: www && !one('SELECT 1 FROM site_redirects WHERE host = ?', www) && !one('SELECT 1 FROM sites WHERE domain = ?', www) ? www : null,
    };
  };

  /** Applique nginx, puis le DNS et l'extension du certificat. Annule la modification (undo) si nginx refuse la configuration. */
  async function commit(siteId: number, undo: () => void, newHosts: string[]): Promise<string[]> {
    const cur = one<Site>('SELECT * FROM sites WHERE id = ?', siteId)!;
    try { await applySite(cur); } catch (e) { undo(); throw e; }
    const notes: string[] = [];
    if (SYSTEM_AVAILABLE && cfConfigured() && cfOptions().autoDns) {
      for (const h of newHosts.filter(inZone)) {
        try { notes.push(await upsertDns(h, 'create')); } catch (e) { notes.push(`DNS Cloudflare (${h}) : ${(e as Error).message}`); }
      }
    }
    if (refreshCertificate(cur)) notes.push('Le certificat HTTPS va être étendu à ce nom (quelques minutes) ; la redirection HTTPS s’activera ensuite.');
    return notes;
  }

  app.get('/sites/:id/redirects', guard, async (req, reply) => {
    const site = loadSite(req, reply);
    if (site) return state(site.id);
  });

  app.post('/sites/:id/redirects', guard, async (req, reply) => {
    const site = loadSite(req, reply);
    if (!site) return;
    const p = createSchema.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: p.error.issues[0]?.message ?? 'Requête invalide' });
    const err = insertRedirect(site, p.data);
    if (err) return reply.code(409).send({ error: err });
    try {
      const notes = await commit(site.id, () => run('DELETE FROM site_redirects WHERE host = ?', p.data.host), [p.data.host]);
      return { ...state(site.id), notes };
    } catch (e) { return reply.code(500).send({ error: (e as Error).message }); }
  });

  /** Raccourci : www.<domaine> → <domaine> (redirection permanente, chemin conservé). */
  app.post('/sites/:id/redirects/www', guard, async (req, reply) => {
    const site = loadSite(req, reply);
    if (!site) return;
    const www = wwwOf(site.domain);
    if (!www) return reply.code(400).send({ error: 'Ce domaine n’a pas de variante « www » évidente : utilisez « Ajouter une redirection »' });
    const err = insertRedirect(site, { host: www, target: '@', code: 301, keep_path: true });
    if (err) return reply.code(409).send({ error: err });
    try {
      const notes = await commit(site.id, () => run('DELETE FROM site_redirects WHERE host = ?', www), [www]);
      return { ...state(site.id), notes };
    } catch (e) { return reply.code(500).send({ error: (e as Error).message }); }
  });

  /** Adresse officielle en www : le site répond sur www.<domaine> et le domaine nu y redirige (ou retour à l'état normal). */
  app.put('/sites/:id/canonical', guard, async (req, reply) => {
    const site = loadSite(req, reply);
    if (!site) return;
    const p = z.object({ www: z.boolean() }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Requête invalide' });
    const www = wwwOf(site.domain);
    if (p.data.www && !www) return reply.code(400).send({ error: 'Ce domaine n’a pas de variante « www » évidente' });
    const key = `canonical.www.${site.id}`;
    const before = getSetting(key, '');
    const old = www ? one<Redirect>('SELECT * FROM site_redirects WHERE host = ? AND site_id = ?', www, site.id) : undefined;
    if (p.data.www && www) {
      if (one('SELECT 1 FROM sites WHERE domain = ?', www)) return reply.code(409).send({ error: `${www} est déjà utilisé par un autre site` });
      if (old) run('DELETE FROM site_redirects WHERE id = ?', old.id);   // l'ancienne redirection www → domaine nu serait en conflit
    }
    setSetting(key, p.data.www ? '1' : '');
    try {
      const notes = await commit(site.id, () => {
        setSetting(key, before);
        if (old) run('INSERT INTO site_redirects (id, site_id, host, target, code, keep_path, created_at) VALUES (?,?,?,?,?,?,?)', old.id, old.site_id, old.host, old.target, old.code, old.keep_path, old.created_at);
      }, p.data.www && www ? [www] : []);
      return { ...state(site.id), notes };
    } catch (e) { return reply.code(500).send({ error: (e as Error).message }); }
  });

  app.delete('/sites/:id/redirects/:rid', guard, async (req, reply) => {
    const site = loadSite(req, reply);
    if (!site) return;
    const r = one<Redirect>('SELECT * FROM site_redirects WHERE id = ? AND site_id = ?', Number((req.params as { rid: string }).rid), site.id);
    if (!r) return reply.code(404).send({ error: 'Redirection introuvable' });
    run('DELETE FROM site_redirects WHERE id = ?', r.id);
    try {
      await commit(site.id, () => run('INSERT INTO site_redirects (id, site_id, host, target, code, keep_path, created_at) VALUES (?,?,?,?,?,?,?)', r.id, r.site_id, r.host, r.target, r.code, r.keep_path, r.created_at), []);
      return state(site.id);
    } catch (e) { return reply.code(500).send({ error: (e as Error).message }); }
  });
}
