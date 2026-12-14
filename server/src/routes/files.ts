import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { z } from 'zod';
import { requireAuth } from '../auth.js';
import { SYSTEM_AVAILABLE } from '../config.js';
import { one } from '../db.js';
import { helperOk } from '../services/systemOps.js';
import type { Site } from '../types.js';

const exec = promisify(execFile);
const MAX_EDIT = 2 * 1024 * 1024;           // fichiers modifiables dans le navigateur
const MAX_UPLOAD = 512 * 1024 * 1024;       // envoi : 512 Mo par fichier
const MAX_LIST = 5000;

function loadSite(req: FastifyRequest, reply: FastifyReply): Site | undefined {
  const site = one<Site>('SELECT * FROM sites WHERE id = ?', Number((req.params as { id: string }).id));
  if (!site || (req.user!.role !== 'admin' && site.owner_id !== req.user!.id)) {
    reply.code(404).send({ error: 'Site introuvable' });
    return undefined;
  }
  return site;
}

class PathError extends Error {}

/** Noms des propriétaires (uid → nom, gid → nom) lus dans /etc/passwd et /etc/group, relus au plus une fois par minute. */
let idNames: { at: number; users: Map<number, string>; groups: Map<number, string> } | null = null;
function ownerNames() {
  if (idNames && Date.now() - idNames.at < 60_000) return idNames;
  const read = (f: string) => {
    const m = new Map<number, string>();
    try { for (const l of fs.readFileSync(f, 'utf8').split('\n')) { const p = l.split(':'); if (p.length > 2 && /^\d+$/.test(p[2]!) && !m.has(Number(p[2]))) m.set(Number(p[2]), p[0]!); } } catch { /* absent (Windows) */ }
    return m;
  };
  idNames = { at: Date.now(), users: read('/etc/passwd'), groups: read('/etc/group') };
  return idNames;
}

/** Archive ZIP : contrôles puis extraction en Python (bibliothèque standard), sans jamais créer de lien ni sortir du dossier. */
const UNZIP_PY = String.raw`
import sys, os, zipfile, stat
src, dest = sys.argv[1], sys.argv[2]
MAX_TOTAL, MAX_FILES = 8 * 1024 ** 3, 200000
def fail(m): print(m, file=sys.stderr); sys.exit(1)
try: z = zipfile.ZipFile(src)
except Exception: fail('Archive ZIP illisible ou corrompue')
infos = z.infolist()
if len(infos) > MAX_FILES: fail('Archive refusée : trop de fichiers')
if sum(i.file_size for i in infos) > MAX_TOTAL: fail('Archive refusée : contenu décompressé trop volumineux (8 Go max)')
items = []
for i in infos:
    n = i.filename.replace(chr(92), '/')
    parts = [c for c in n.split('/') if c not in ('', '.')]
    if n.startswith('/') or '..' in parts or (parts and len(parts[0]) == 2 and parts[0][1] == ':'): fail('Archive refusée : chemins dangereux')
    mode = (i.external_attr >> 16) & 0xFFFF
    if mode and stat.S_IFMT(mode) not in (0, stat.S_IFREG, stat.S_IFDIR): fail('Archive refusée : elle contient des liens ou des fichiers spéciaux')
    if parts: items.append((i, parts, n.endswith('/') or i.is_dir(), mode))
D = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
root = os.open(dest, D)
def subdir(parts):
    fd = os.dup(root)
    for c in parts:
        try: os.mkdir(c, 0o755, dir_fd=fd)
        except FileExistsError: pass
        nfd = os.open(c, D, dir_fd=fd); os.close(fd); fd = nfd
    return fd
count = 0
for i, parts, isdir, mode in items:
    if isdir:
        os.close(subdir(parts)); continue
    pfd = subdir(parts[:-1]); name = parts[-1]
    try: os.unlink(name, dir_fd=pfd)
    except FileNotFoundError: pass
    except IsADirectoryError: fail('Un dossier porte déjà le nom de ' + '/'.join(parts))
    fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o755 if mode & 0o100 else 0o644, dir_fd=pfd)
    with os.fdopen(fd, 'wb') as out, z.open(i) as f:
        while True:
            b = f.read(1 << 20)
            if not b: break
            out.write(b)
    os.close(pfd); count += 1
print(count)
`;

/** Création d'un ZIP envoyé au fur et à mesure sur la sortie standard. Les liens sont ignorés ; les fichiers illisibles sont listés dans _ERREURS.txt. */
const ZIP_PY = String.raw`
import sys, os, zipfile
root, exclude, rels = sys.argv[1], sys.argv[2] == '1', sys.argv[3:]
SKIP = {'node_modules', '.git', '.next', '.cache'} if exclude else set()
errors = []
out = zipfile.ZipFile(sys.stdout.buffer, 'w', zipfile.ZIP_DEFLATED, compresslevel=6, allowZip64=True)
def add(path, arc):
    try: out.write(path, arc)
    except Exception as e: errors.append(arc + ' : ' + str(e))
for rel in rels:
    p = os.path.join(root, rel) if rel not in ('', '.') else root
    if os.path.islink(p): continue
    if os.path.isdir(p):
        base = os.path.dirname(p) if p != root else root
        for d, dirs, files in os.walk(p):
            dirs[:] = [x for x in dirs if x not in SKIP and not os.path.islink(os.path.join(d, x))]
            arc_dir = os.path.relpath(d, base).replace(os.sep, '/')
            if arc_dir != '.' and not files and not dirs: out.writestr(arc_dir + '/', b'')
            for f in files:
                fp = os.path.join(d, f)
                if os.path.islink(fp) or f.endswith('.hptmp'): continue
                add(fp, os.path.relpath(fp, base).replace(os.sep, '/'))
    elif os.path.isfile(p):
        add(p, os.path.basename(p))
if errors: out.writestr('_ERREURS.txt', 'Fichiers non ajoutés :' + chr(10) + chr(10).join(errors) + chr(10))
out.close()
`;

/**
 * Chemin demandé (relatif au dossier du site) → chemin absolu sûr.
 * Refuse « .. », les octets nuls et tout lien symbolique qui ferait sortir du dossier du site (le panel ne suit jamais un lien vers l'extérieur).
 */
async function safePath(site: Site, rel: string, opts: { mustExist?: boolean; followFinal?: boolean } = {}): Promise<string> {
  if (rel.includes(String.fromCharCode(0)) || rel.split(/[\/]/).includes('..')) throw new PathError('Chemin invalide (« .. » interdit)');
  const root = await fsp.realpath(site.root_dir);
  const clean = path.posix.normalize('/' + rel.replace(/\\/g, '/')).slice(1);
  if (clean.split('/').includes('..')) throw new PathError('Chemin invalide');
  const abs = path.join(root, clean);
  if (abs !== root && !abs.startsWith(root + path.sep)) throw new PathError('Chemin hors du site');
  // Le dossier parent (réel) doit rester dans le site ; le dernier élément peut être un lien (on agit sur le lien lui-même).
  if (abs === root) return root;
  const parent = await fsp.realpath(path.dirname(abs)).catch(() => { throw new PathError('Dossier introuvable'); });
  if (parent !== root && !parent.startsWith(root + path.sep)) throw new PathError('Chemin hors du site');
  if (opts.mustExist || opts.followFinal) {
    const st = await fsp.lstat(abs).catch(() => null);
    if (!st) { if (opts.mustExist) throw new PathError('Introuvable'); return abs; }
    if (opts.followFinal && st.isSymbolicLink()) {
      const real = await fsp.realpath(abs).catch(() => '');
      if (real !== root && !real.startsWith(root + path.sep)) throw new PathError('Ce lien pointe hors du site');
      return real;
    }
  }
  return abs;
}

const okName = (n: string) => n.length > 0 && n.length <= 255 && !/[\\/\0]/.test(n) && n !== '.' && n !== '..';
const wrap = async (reply: FastifyReply, fn: () => Promise<unknown>) => {
  try { return await fn(); } catch (e) {
    if (e instanceof PathError) return reply.code(400).send({ error: e.message });
    const err = e as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') return reply.code(404).send({ error: 'Introuvable' });
    if (err.code === 'EEXIST') return reply.code(409).send({ error: 'Existe déjà' });
    if (err.code === 'EACCES' || err.code === 'EPERM') return reply.code(403).send({ error: 'Permission refusée' });
    if (err.code === 'ENOTEMPTY') return reply.code(409).send({ error: 'Le dossier n’est pas vide' });
    return reply.code(500).send({ error: err.message });
  }
};

export default async function fileRoutes(app: FastifyInstance) {
  app.addContentTypeParser('application/x-file-upload', (_req, payload, done) => done(null, payload));

  app.get('/sites/:id/files', { preHandler: requireAuth }, async (req, reply) => {
    const site = loadSite(req, reply);
    if (!site) return;
    const rel = String((req.query as { path?: string }).path ?? '');
    return wrap(reply, async () => {
      const dir = await safePath(site, rel, { followFinal: true });
      const st = await fsp.stat(dir);
      if (!st.isDirectory()) throw new PathError('Ce n’est pas un dossier');
      const names = (await fsp.readdir(dir)).slice(0, MAX_LIST);
      const entries = (await Promise.all(names.map(async (name) => {
        const s = await fsp.lstat(path.join(dir, name)).catch(() => null);
        if (!s) return null;
        const ids = ownerNames();
        return { name, type: s.isSymbolicLink() ? 'link' : s.isDirectory() ? 'dir' : 'file', size: s.isFile() ? s.size : 0, mtime: s.mtimeMs,
          owner: ids.users.get(s.uid) ?? String(s.uid), group: ids.groups.get(s.gid) ?? String(s.gid) };
      }))).filter((e): e is NonNullable<typeof e> => !!e).sort((a, b) => (a.type === 'dir' ? 0 : 1) - (b.type === 'dir' ? 0 : 1) || a.name.localeCompare(b.name));
      const root = await fsp.realpath(site.root_dir);
      return { path: path.relative(root, dir).split(path.sep).join('/'), entries, truncated: names.length >= MAX_LIST, panelUser: os.userInfo().username };
    });
  });

  app.get('/sites/:id/files/content', { preHandler: requireAuth }, async (req, reply) => {
    const site = loadSite(req, reply);
    if (!site) return;
    return wrap(reply, async () => {
      const file = await safePath(site, String((req.query as { path?: string }).path ?? ''), { followFinal: true, mustExist: true });
      const st = await fsp.stat(file);
      if (!st.isFile()) throw new PathError('Ce n’est pas un fichier');
      if (st.size > MAX_EDIT) throw new PathError(`Fichier trop gros pour l’éditeur (${Math.round(MAX_EDIT / 1048576)} Mo max) : téléchargez-le`);
      const buf = await fsp.readFile(file);
      if (buf.includes(0)) throw new PathError('Fichier binaire : non modifiable ici (téléchargez-le)');
      return { content: buf.toString('utf8'), size: st.size, mtime: st.mtimeMs };
    });
  });

  app.put('/sites/:id/files/content', { preHandler: requireAuth, bodyLimit: MAX_EDIT + 4096 }, async (req, reply) => {
    const site = loadSite(req, reply);
    if (!site) return;
    const b = z.object({ path: z.string().max(4096), content: z.string().max(MAX_EDIT) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'Requête invalide' });
    return wrap(reply, async () => {
      const file = await safePath(site, b.data.path, { followFinal: true });
      if ((await fsp.lstat(file).catch(() => null))?.isDirectory()) throw new PathError('C’est un dossier');
      const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.hptmp`;
      const mode = (await fsp.stat(file).catch(() => null))?.mode ?? 0o644;
      await fsp.writeFile(tmp, b.data.content, { mode: mode & 0o777 });
      await fsp.rename(tmp, file);
      return { ok: true };
    });
  });

  app.post('/sites/:id/files/mkdir', { preHandler: requireAuth }, async (req, reply) => {
    const site = loadSite(req, reply);
    if (!site) return;
    const b = z.object({ path: z.string().max(4096) }).safeParse(req.body);
    if (!b.success || !okName(path.posix.basename(b.data.path))) return reply.code(400).send({ error: 'Nom invalide' });
    return wrap(reply, async () => { await fsp.mkdir(await safePath(site, b.data.path)); return { ok: true }; });
  });

  app.post('/sites/:id/files/rename', { preHandler: requireAuth }, async (req, reply) => {
    const site = loadSite(req, reply);
    if (!site) return;
    const b = z.object({ from: z.string().max(4096), to: z.string().max(4096) }).safeParse(req.body);
    if (!b.success || !okName(path.posix.basename(b.data.to))) return reply.code(400).send({ error: 'Nom invalide' });
    return wrap(reply, async () => {
      const from = await safePath(site, b.data.from, { mustExist: true });
      const to = await safePath(site, b.data.to);
      if (from === await fsp.realpath(site.root_dir)) throw new PathError('Le dossier du site ne peut pas être renommé');
      if (await fsp.lstat(to).then(() => true, () => false)) { const e = new Error('exists') as NodeJS.ErrnoException; e.code = 'EEXIST'; throw e; }
      await fsp.rename(from, to);
      return { ok: true };
    });
  });

  app.delete('/sites/:id/files', { preHandler: requireAuth }, async (req, reply) => {
    const site = loadSite(req, reply);
    if (!site) return;
    const b = z.object({ path: z.string().max(4096) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'Requête invalide' });
    return wrap(reply, async () => {
      const target = await safePath(site, b.data.path, { mustExist: true });
      if (target === await fsp.realpath(site.root_dir)) throw new PathError('Le dossier du site ne peut pas être supprimé ici');
      await fsp.rm(target, { recursive: true, force: false });   // un lien est supprimé lui-même, jamais sa cible
      return { ok: true };
    });
  });

  /** Envoi d'un fichier : corps brut (Content-Type: application/x-file-upload), `?path=<dossier>&name=<fichier>`. */
  app.post('/sites/:id/files/upload', { preHandler: requireAuth, bodyLimit: MAX_UPLOAD }, async (req, reply) => {
    const site = loadSite(req, reply);
    if (!site) return;
    const q = z.object({ path: z.string().max(4096).default(''), name: z.string().max(255) }).safeParse(req.query);
    if (!q.success || !okName(q.data.name)) return reply.code(400).send({ error: 'Nom de fichier invalide' });
    return wrap(reply, async () => {
      const dir = await safePath(site, q.data.path, { followFinal: true });
      if (!(await fsp.stat(dir)).isDirectory()) throw new PathError('Ce n’est pas un dossier');
      const dest = path.join(dir, q.data.name);
      if ((await fsp.lstat(dest).catch(() => null))?.isSymbolicLink()) throw new PathError('Un lien porte déjà ce nom');
      const tmp = `${dest}.${crypto.randomBytes(4).toString('hex')}.hptmp`;
      let size = 0;
      const limiter = new Transform({ transform(c: Buffer, _e, cb) { size += c.length; cb(size > MAX_UPLOAD ? new Error('Fichier trop volumineux (512 Mo max)') : null, c); } });
      try {
        await pipeline(req.body as Readable, limiter, fs.createWriteStream(tmp, { mode: 0o644 }));
        await fsp.rename(tmp, dest);
      } catch (e) { await fsp.rm(tmp, { force: true }); throw e; }
      return { ok: true, size };
    });
  });

  app.get('/sites/:id/files/download', { preHandler: requireAuth }, async (req, reply) => {
    const site = loadSite(req, reply);
    if (!site) return;
    try {
      const file = await safePath(site, String((req.query as { path?: string }).path ?? ''), { followFinal: true, mustExist: true });
      const st = await fsp.stat(file);
      if (!st.isFile()) return reply.code(400).send({ error: 'Ce n’est pas un fichier' });
      const name = path.basename(file).replace(/["\\\r\n]/g, '_');
      return reply.header('Content-Type', 'application/octet-stream').header('Content-Length', st.size)
        .header('Content-Disposition', `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`)
        .header('X-Content-Type-Options', 'nosniff').send(fs.createReadStream(file));
    } catch (e) {
      return reply.code(e instanceof PathError ? 400 : 404).send({ error: e instanceof PathError ? e.message : 'Introuvable' });
    }
  });

  /** Extrait une archive .tar / .tar.gz / .tgz dans son dossier. Les archives contenant des liens ou des chemins dangereux sont refusées. */
  app.post('/sites/:id/files/extract', { preHandler: requireAuth }, async (req, reply) => {
    const site = loadSite(req, reply);
    if (!site) return;
    const b = z.object({ path: z.string().max(4096) }).safeParse(req.body);
    if (!b.success || !/\.(tar|tar\.gz|tgz|zip)$/i.test(b.data.path)) return reply.code(400).send({ error: 'Formats pris en charge : .zip, .tar, .tar.gz, .tgz' });
    return wrap(reply, async () => {
      const file = await safePath(site, b.data.path, { followFinal: true, mustExist: true });
      const dir = path.dirname(file);
      if (/\.zip$/i.test(file)) {
        try {
          const r = await exec('python3', ['-I', '-c', UNZIP_PY, file, dir], { timeout: 600_000, maxBuffer: 1024 * 1024 });
          return { ok: true, files: Number(r.stdout.trim()) || 0 };
        } catch (e) {
          const err = e as { stderr?: string; code?: string | number };
          if (err.code === 'ENOENT') throw new PathError('python3 est requis pour extraire un ZIP (apt install python3)');
          throw new PathError((err.stderr ?? '').trim().split('\n').pop() || 'Extraction du ZIP échouée');
        }
      }
      const list = await exec('tar', ['-tvf', file], { maxBuffer: 64 * 1024 * 1024, timeout: 120_000 });
      for (const line of list.stdout.split('\n').filter(Boolean)) {
        const type = line[0];
        const name = line.replace(/^\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+/, '');
        if (type === 'l' || type === 'h') throw new PathError('Archive refusée : elle contient des liens (symboliques ou physiques)');
        if (!'-d'.includes(type!)) throw new PathError('Archive refusée : fichiers spéciaux');
        if (name.startsWith('/') || name.split('/').includes('..')) throw new PathError('Archive refusée : chemins dangereux');
      }
      await exec('tar', ['-xf', file, '-C', dir, '--no-same-owner', '--no-same-permissions'], { timeout: 300_000, maxBuffer: 1024 * 1024 });
      return { ok: true };
    });
  });

  /** Télécharge un ZIP du dossier demandé (par défaut tout le projet) ou d'une sélection : `?path=a&path=b`, `exclude=1` ignore node_modules, .git, .next. */
  app.get('/sites/:id/files/zip', { preHandler: requireAuth }, async (req, reply) => {
    const site = loadSite(req, reply);
    if (!site) return;
    const q = req.query as { path?: string | string[]; exclude?: string };
    const wanted = (Array.isArray(q.path) ? q.path : q.path === undefined ? [''] : [q.path]).slice(0, 200);
    try {
      const root = await fsp.realpath(site.root_dir);
      const rels: string[] = [];
      for (const w of wanted) {
        const abs = await safePath(site, w, { mustExist: true });
        rels.push(path.relative(root, abs).split(path.sep).join('/') || '.');
      }
      const base = rels.length === 1 && rels[0] !== '.' ? path.posix.basename(rels[0]!) : site.domain;
      const name = `${base}.zip`.replace(/["\\\r\n]/g, '_');
      const child = spawn('nice', ['-n', '10', 'python3', '-I', '-c', ZIP_PY, root, q.exclude === '1' ? '1' : '0', ...rels], { stdio: ['ignore', 'pipe', 'ignore'] });
      child.on('error', () => undefined);
      req.raw.on('close', () => { if (child.exitCode === null) child.kill('SIGKILL'); });
      return reply.header('Content-Type', 'application/zip')
        .header('Content-Disposition', `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`)
        .header('X-Content-Type-Options', 'nosniff').send(child.stdout);
    } catch (e) {
      return reply.code(e instanceof PathError ? 400 : 404).send({ error: e instanceof PathError ? e.message : 'Introuvable' });
    }
  });

  /** Change le propriétaire de fichiers du site (administrateur) : l'opération root passe par l'assistant système, limité au dossier du site. */
  app.post('/sites/:id/files/chown', { preHandler: requireAuth }, async (req, reply) => {
    const site = loadSite(req, reply);
    if (!site) return;
    if (req.user!.role !== 'admin') return reply.code(403).send({ error: 'Réservé aux administrateurs' });
    const b = z.object({ paths: z.array(z.string().max(1024)).min(1).max(50), owner: z.enum(['panel', 'www-data']), recursive: z.boolean().default(false) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'Requête invalide' });
    if (!SYSTEM_AVAILABLE) return reply.code(400).send({ error: 'Module Système indisponible (assistant root absent)' });
    return wrap(reply, async () => {
      const root = await fsp.realpath(site.root_dir);
      const rels: string[] = [];
      for (const p of b.data.paths) rels.push(path.relative(root, await safePath(site, p, { mustExist: true })).split(path.sep).join('/') || '.');
      const out = await helperOk(['chown-site', site.domain, b.data.owner, b.data.recursive ? '1' : '0', ...rels], 600_000);
      return { ok: true, message: out.trim() };
    });
  });
}
