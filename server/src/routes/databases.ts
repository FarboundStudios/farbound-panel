import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { requireAdmin, requireAuth } from '../auth.js';
import { all, one, run } from '../db.js';
import { decrypt, encrypt } from '../secrets.js';
import type { Plan } from '../types.js';
import * as eng from '../services/dbEngines.js';
import { MAX_UPLOAD, getImportState, startImport, uploadDir } from '../services/dbImport.js';

export interface DbServer {
  id: number; name: string; engine: eng.Engine; host: string; port: number;
  admin_user: string; admin_password_enc: string; client_host: string; created_at: number;
}
export interface UserDb {
  id: number; owner_id: number; server_id: number; name: string; db_user: string;
  ro_user: string; ro_password_enc: string; created_at: number;
}

const adminConn = (s: DbServer): eng.Conn => ({
  engine: s.engine, host: s.host, port: s.port, user: s.admin_user, password: decrypt(s.admin_password_enc),
});
const roConn = (d: UserDb, s: DbServer): eng.Conn => ({
  engine: s.engine, host: s.host, port: s.port, user: d.ro_user, password: decrypt(d.ro_password_enc), database: d.name,
});

const randomPassword = () => crypto.randomBytes(18).toString('hex');
const publicServer = (s: DbServer) => ({
  id: s.id, name: s.name, engine: s.engine, host: s.host, port: s.port, admin_user: s.admin_user, client_host: s.client_host,
});

const serverSchema = z.object({
  name: z.string().trim().min(1).max(40),
  engine: z.enum(['mariadb', 'mysql', 'postgres']),
  host: z.string().trim().min(1).max(253),
  port: z.number().int().min(1).max(65535),
  admin_user: z.string().trim().min(1).max(64),
  admin_password: z.string().max(200),
  client_host: z.string().trim().min(1).max(64).default('localhost'),
});

/** Supprime la base et ses comptes SQL ; utilisé aussi quand un compte panel est supprimé. */
export async function destroyUserDatabase(d: UserDb): Promise<void> {
  const server = one<DbServer>('SELECT * FROM db_servers WHERE id = ?', d.server_id);
  if (server) await eng.dropDatabase(adminConn(server), d.name, d.db_user, d.ro_user, server.client_host);
  run('DELETE FROM user_databases WHERE id = ?', d.id);
}

function loadDb(req: FastifyRequest, reply: FastifyReply): { db: UserDb; server: DbServer } | undefined {
  const id = Number((req.params as { id: string }).id);
  const db = one<UserDb>('SELECT * FROM user_databases WHERE id = ?', id);
  if (!db || (req.user!.role !== 'admin' && db.owner_id !== req.user!.id)) {
    reply.code(404).send({ error: 'Base introuvable' });
    return undefined;
  }
  const server = one<DbServer>('SELECT * FROM db_servers WHERE id = ?', db.server_id);
  if (!server) {
    reply.code(404).send({ error: 'Serveur de bases introuvable' });
    return undefined;
  }
  return { db, server };
}

const dbErr = (e: unknown) => {
  const msg = (e as Error).message ?? String(e);
  return msg.replace(/password[^,;]*/gi, '***').slice(0, 400);
};

export default async function databaseRoutes(app: FastifyInstance) {
  // ---- Serveurs (admin) ----
  app.get('/db-servers', { preHandler: requireAuth }, async (req) => {
    const rows = all<DbServer>('SELECT * FROM db_servers ORDER BY id');
    return req.user!.role === 'admin' ? rows.map(publicServer) : rows.map((s) => ({ id: s.id, name: s.name, engine: s.engine }));
  });

  app.post('/db-servers', { preHandler: requireAdmin }, async (req, reply) => {
    const p = serverSchema.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: p.error.issues[0]?.message ?? 'Requête invalide' });
    const d = p.data;
    if (one('SELECT 1 FROM db_servers WHERE name = ?', d.name)) return reply.code(409).send({ error: 'Nom déjà utilisé' });
    try {
      await eng.testServer({ engine: d.engine, host: d.host, port: d.port, user: d.admin_user, password: d.admin_password });
    } catch (e) {
      return reply.code(400).send({ error: `Connexion impossible : ${dbErr(e)}` });
    }
    const r = run(
      'INSERT INTO db_servers (name, engine, host, port, admin_user, admin_password_enc, client_host, created_at) VALUES (?,?,?,?,?,?,?,?)',
      d.name, d.engine, d.host, d.port, d.admin_user, encrypt(d.admin_password), d.client_host, Date.now(),
    );
    return publicServer(one<DbServer>('SELECT * FROM db_servers WHERE id = ?', Number(r.lastInsertRowid))!);
  });

  app.post('/db-servers/:id/test', { preHandler: requireAdmin }, async (req, reply) => {
    const s = one<DbServer>('SELECT * FROM db_servers WHERE id = ?', Number((req.params as { id: string }).id));
    if (!s) return reply.code(404).send({ error: 'Serveur introuvable' });
    try {
      return { ok: true, version: await eng.testServer(adminConn(s)) };
    } catch (e) {
      return reply.code(502).send({ error: `Connexion impossible : ${dbErr(e)}` });
    }
  });

  app.delete('/db-servers/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const n = one<{ c: number }>('SELECT COUNT(*) c FROM user_databases WHERE server_id = ?', id)!.c;
    if (n > 0) return reply.code(409).send({ error: `${n} base(s) dépendent de ce serveur` });
    run('DELETE FROM db_servers WHERE id = ?', id);
    return { ok: true };
  });

  // ---- Bases ----
  app.get('/databases', { preHandler: requireAuth }, async (req) => {
    const u = req.user!;
    const sql = `SELECT d.id, d.name, d.db_user, d.created_at, s.name AS server, s.engine, s.host, s.port, u.username AS owner
                 FROM user_databases d JOIN db_servers s ON s.id = d.server_id JOIN users u ON u.id = d.owner_id`;
    return u.role === 'admin' ? all(`${sql} ORDER BY d.id`) : all(`${sql} WHERE d.owner_id = ? ORDER BY d.id`, u.id);
  });

  app.post('/databases', { preHandler: requireAuth }, async (req, reply) => {
    const p = z.object({
      server_id: z.number().int(),
      name: z.string().regex(/^[a-z0-9_]{1,32}$/, 'Nom : a-z, 0-9 et _ (32 max)'),
      // Nom d'utilisateur de la base (sinon : identique au nom de la base)
      user: z.string().regex(/^[a-z0-9_]{1,32}$/, 'Utilisateur : a-z, 0-9 et _ (32 max)').optional(),
      // false = noms exacts, sans le préfixe u<id>_ (administrateurs seulement)
      prefix: z.boolean().default(true),
      // Mot de passe imposé du compte propriétaire (migration depuis un autre panel : l'application garde sa configuration). Administrateurs seulement.
      password: z.string().min(8).max(128).regex(/^[A-Za-z0-9._~!@#%^*+=:,;-]+$/, 'Mot de passe : lettres, chiffres et . _ ~ ! @ # % ^ * + = : , ; - seulement').optional(),
    }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: p.error.issues[0]?.message ?? 'Requête invalide' });
    const user = req.user!;
    const server = one<DbServer>('SELECT * FROM db_servers WHERE id = ?', p.data.server_id);
    if (!server) return reply.code(404).send({ error: 'Serveur introuvable' });

    if (user.role !== 'admin') {
      const plan = user.plan_id ? one<Plan>('SELECT * FROM plans WHERE id = ?', user.plan_id) : undefined;
      if (!plan) return reply.code(403).send({ error: 'Aucun plan attribué à votre compte' });
      const n = one<{ c: number }>('SELECT COUNT(*) c FROM user_databases WHERE owner_id = ?', user.id)!.c;
      if (n >= plan.max_databases) return reply.code(403).send({ error: `Limite atteinte (${plan.max_databases} bases)` });
    }

    if (!p.data.prefix && user.role !== 'admin') return reply.code(403).send({ error: 'Les noms sans préfixe sont réservés aux administrateurs' });
    const pre = p.data.prefix ? `u${user.id}_` : '';
    const dbName = `${pre}${p.data.name}`;
    const owner = p.data.user ? `${pre}${p.data.user}` : dbName;
    const ro = `${owner}_ro`;
    if (dbName.length > 32 || owner.length > 32 || ro.length > 32) return reply.code(400).send({ error: 'Nom trop long (32 caractères max, « _ro » compris pour le compte en lecture seule)' });
    // Noms exacts : on refuse ceux des comptes et bases du moteur lui-même, et tout doublon sur ce serveur.
    const RESERVED = /^(root|mysql|mariadb|sys|panel|admin|postgres|public|information_schema|performance_schema|template[01]|pg_.*|replication|debian-sys-maint)$/;
    if (!p.data.prefix && [dbName, owner, ro].some((n) => RESERVED.test(n))) return reply.code(400).send({ error: 'Ce nom est réservé au serveur de bases de données' });
    if (one('SELECT 1 FROM user_databases WHERE server_id = ? AND (name = ? OR db_user IN (?,?) OR ro_user IN (?,?))', server.id, dbName, owner, ro, owner, ro)) {
      return reply.code(409).send({ error: 'Cette base ou cet utilisateur existe déjà' });
    }
    if (p.data.password && user.role !== 'admin') return reply.code(403).send({ error: 'Mot de passe imposé : réservé aux administrateurs' });
    const ownerPassword = p.data.password ?? randomPassword();
    const roPassword = randomPassword();
    try {
      await eng.createDatabase(adminConn(server), { db: dbName, owner, ownerPassword, ro, roPassword, clientHost: server.client_host });
    } catch (e) {
      // Nettoyage best-effort d'une création partielle — jamais si l'échec vient d'un nom déjà pris hors du panel
      // (on supprimerait alors un compte ou une base qui ne nous appartient pas).
      if (p.data.prefix || !/exist|already|1396|1007|42710|42P04|42P05/i.test((e as Error).message)) {
        await eng.dropDatabase(adminConn(server), dbName, owner, ro, server.client_host).catch(() => {});
      }
      return reply.code(500).send({ error: `Création impossible : ${dbErr(e)}` });
    }
    const r = run(
      'INSERT INTO user_databases (owner_id, server_id, name, db_user, ro_user, ro_password_enc, created_at) VALUES (?,?,?,?,?,?,?)',
      user.id, server.id, dbName, owner, ro, encrypt(roPassword), Date.now(),
    );
    // Le mot de passe propriétaire n'est jamais stocké : il n'est affiché qu'ici.
    return {
      id: Number(r.lastInsertRowid),
      credentials: { host: server.host, port: server.port, database: dbName, user: owner, password: ownerPassword },
    };
  });

  app.post('/databases/:id/reset-password', { preHandler: requireAuth }, async (req, reply) => {
    const ctx = loadDb(req, reply);
    if (!ctx) return;
    const password = randomPassword();
    try {
      await eng.setOwnerPassword(adminConn(ctx.server), ctx.db.db_user, password, ctx.server.client_host);
    } catch (e) {
      return reply.code(500).send({ error: dbErr(e) });
    }
    return { credentials: { host: ctx.server.host, port: ctx.server.port, database: ctx.db.name, user: ctx.db.db_user, password } };
  });

  /** Renomme la base et ses comptes (données, droits et mots de passe conservés). Sans préfixe : administrateurs seulement. */
  app.post('/databases/:id/rename', { preHandler: requireAuth }, async (req, reply) => {
    const ctx = loadDb(req, reply);
    if (!ctx) return;
    const p = z.object({
      name: z.string().regex(/^[a-z0-9_]{1,32}$/, 'Nom : a-z, 0-9 et _ (32 max)'),
      user: z.string().regex(/^[a-z0-9_]{1,32}$/, 'Utilisateur : a-z, 0-9 et _ (32 max)').optional(),
      prefix: z.boolean().default(true),
    }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: p.error.issues[0]?.message ?? 'Requête invalide' });
    if (!p.data.prefix && req.user!.role !== 'admin') return reply.code(403).send({ error: 'Les noms sans préfixe sont réservés aux administrateurs' });
    const pre = p.data.prefix ? `u${ctx.db.owner_id}_` : '';
    const dbName = `${pre}${p.data.name}`;
    const owner = p.data.user ? `${pre}${p.data.user}` : dbName;
    const ro = `${owner}_ro`;
    if (dbName.length > 32 || owner.length > 32 || ro.length > 32) return reply.code(400).send({ error: 'Nom trop long (32 caractères max, « _ro » compris pour le compte en lecture seule)' });
    const RESERVED = /^(root|mysql|mariadb|sys|panel|admin|postgres|public|information_schema|performance_schema|template[01]|pg_.*|replication|debian-sys-maint)$/;
    if ([dbName, owner, ro].some((n) => RESERVED.test(n))) return reply.code(400).send({ error: 'Ce nom est réservé au serveur de bases de données' });
    const d = ctx.db;
    if (dbName === d.name && owner === d.db_user) return reply.code(400).send({ error: 'Aucun changement' });
    if (one('SELECT 1 FROM user_databases WHERE server_id = ? AND id <> ? AND (name = ? OR db_user IN (?,?) OR ro_user IN (?,?))', d.server_id, d.id, dbName, owner, ro, owner, ro)) {
      return reply.code(409).send({ error: 'Cette base ou cet utilisateur existe déjà' });
    }
    try {
      await eng.renameDatabase(adminConn(ctx.server), { db: d.name, owner: d.db_user, ro: d.ro_user }, { db: dbName, owner, ro }, ctx.server.client_host);
    } catch (e) {
      return reply.code(500).send({ error: `Renommage impossible : ${dbErr(e)}` });
    }
    run('UPDATE user_databases SET name = ?, db_user = ?, ro_user = ? WHERE id = ?', dbName, owner, ro, d.id);
    return { ok: true, database: dbName, user: owner };
  });

  app.delete('/databases/:id', { preHandler: requireAuth }, async (req, reply) => {
    const ctx = loadDb(req, reply);
    if (!ctx) return;
    try {
      await destroyUserDatabase(ctx.db);
    } catch (e) {
      return reply.code(500).send({ error: dbErr(e) });
    }
    return { ok: true };
  });

  // ---- Import d'un fichier .sql / .sql.gz ----
  // Le fichier arrive en flux brut (Content-Type: application/x-sql-upload), écrit directement sur disque : jamais chargé en mémoire.
  app.addContentTypeParser('application/x-sql-upload', (_req, payload, done) => done(null, payload));

  app.post('/databases/:id/import', { preHandler: requireAuth, bodyLimit: MAX_UPLOAD }, async (req, reply) => {
    const ctx = loadDb(req, reply);
    if (!ctx) return;
    if (getImportState(ctx.db.id).running) return reply.code(409).send({ error: 'Un import est déjà en cours sur cette base' });
    await fsp.mkdir(uploadDir, { recursive: true, mode: 0o700 });
    const file = path.join(uploadDir, `${crypto.randomUUID()}.sql`);
    let size = 0;
    const limiter = new Transform({
      transform(chunk: Buffer, _e, cb) {
        size += chunk.length;
        cb(size > MAX_UPLOAD ? new Error('Fichier trop volumineux (1 Go maximum)') : null, chunk);
      },
    });
    try {
      await pipeline(req.body as Readable, limiter, fs.createWriteStream(file, { mode: 0o600 }));
    } catch (e) {
      await fsp.rm(file, { force: true });
      return reply.code(413).send({ error: (e as Error).message });
    }
    if (size === 0) { await fsp.rm(file, { force: true }); return reply.code(400).send({ error: 'Fichier vide' }); }
    const cont = (req.query as { continue?: string }).continue === '1';
    startImport({
      dbId: ctx.db.id, engine: ctx.server.engine, host: ctx.server.host, port: ctx.server.port, db: ctx.db.name, owner: ctx.db.db_user,
      clientHost: ctx.server.client_host, admin: adminConn(ctx.server), file, continueOnError: cont,
    });
    return reply.code(202).send({ started: true, bytes: size });
  });

  app.get('/databases/:id/import', { preHandler: requireAuth }, async (req, reply) => {
    const ctx = loadDb(req, reply);
    if (ctx) return getImportState(ctx.db.id);
  });

  // ---- Modification de lignes (le panel génère le SQL ; clé primaire obligatoire) ----
  const rowTarget = z.object({ schema: z.string().max(64), name: z.string().max(64) });
  const valuesSchema = z.record(z.string().max(128), z.string().max(1_000_000).nullable());
  const editRow = async (req: FastifyRequest, reply: FastifyReply, kind: 'update' | 'insert' | 'delete') => {
    const ctx = loadDb(req, reply);
    if (!ctx) return;
    const p = rowTarget.extend({ pk: valuesSchema.optional(), values: valuesSchema.optional() }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Requête invalide' });
    try {
      // La table doit exister réellement et être une vraie table (pas une vue) ; sa structure vient du catalogue.
      const ro = roConn(ctx.db, ctx.server);
      const known = (await eng.listTables(ro)).find((t) => t.schema === p.data.schema && t.name === p.data.name);
      if (!known || known.kind !== 'table') return reply.code(404).send({ error: 'Table introuvable (les vues ne sont pas modifiables)' });
      const columns = await eng.describeTable(ro, known.schema, known.name);
      const admin = { ...adminConn(ctx.server), database: ctx.db.name };
      const affected = await eng.mutateRow(admin, { kind, schema: known.schema, table: known.name, columns, pk: p.data.pk, values: p.data.values });
      if (kind !== 'insert' && affected !== 1) return reply.code(409).send({ error: affected === 0 ? 'Ligne introuvable (déjà modifiée ou supprimée ?)' : 'Plusieurs lignes concernées : opération annulée' });
      app.log.info({ user: req.user!.username, db: ctx.db.name, table: known.name, kind }, 'modification de ligne');
      return { affected };
    } catch (e) {
      return reply.code(400).send({ error: dbErr(e) });
    }
  };
  app.patch('/databases/:id/row', { preHandler: requireAuth }, (req, reply) => editRow(req, reply, 'update'));
  app.post('/databases/:id/row', { preHandler: requireAuth }, (req, reply) => editRow(req, reply, 'insert'));
  app.delete('/databases/:id/row', { preHandler: requireAuth }, (req, reply) => editRow(req, reply, 'delete'));

  // ---- Explorateur (lecture seule) ----
  app.get('/databases/:id/tables', { preHandler: requireAuth }, async (req, reply) => {
    const ctx = loadDb(req, reply);
    if (!ctx) return;
    try {
      return await eng.listTables(roConn(ctx.db, ctx.server));
    } catch (e) {
      return reply.code(502).send({ error: dbErr(e) });
    }
  });

  app.get('/databases/:id/table', { preHandler: requireAuth }, async (req, reply) => {
    const ctx = loadDb(req, reply);
    if (!ctx) return;
    const q = z.object({
      schema: z.string().max(64), name: z.string().max(64),
      page: z.coerce.number().int().min(0).max(1_000_000).default(0),
      size: z.coerce.number().int().min(1).max(200).default(50),
    }).safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: 'Paramètres invalides' });
    const conn = roConn(ctx.db, ctx.server);
    try {
      // Le nom de table doit exister réellement : jamais d'identifiant venant du client dans le SQL sans cette vérification.
      const known = (await eng.listTables(conn)).find((t) => t.schema === q.data.schema && t.name === q.data.name);
      if (!known) return reply.code(404).send({ error: 'Table introuvable' });
      const [columns, data] = await Promise.all([
        eng.describeTable(conn, known.schema, known.name),
        eng.browseTable(conn, known.schema, known.name, q.data.page, q.data.size),
      ]);
      return { structure: columns, ...data, cellCap: eng.CELL_CAP };
    } catch (e) {
      return reply.code(502).send({ error: dbErr(e) });
    }
  });

  app.post('/databases/:id/query', { preHandler: requireAuth }, async (req, reply) => {
    const ctx = loadDb(req, reply);
    if (!ctx) return;
    const p = z.object({ sql: z.string().max(20_000) }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Requête invalide' });
    try {
      eng.validateReadOnlySql(p.data.sql);
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
    try {
      return await eng.runReadOnlyQuery(roConn(ctx.db, ctx.server), p.data.sql);
    } catch (e) {
      return reply.code(400).send({ error: dbErr(e) });
    }
  });
}
