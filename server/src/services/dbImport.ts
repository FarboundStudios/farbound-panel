import { spawn, execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { DATA_DIR, IS_WINDOWS } from '../config.js';
import { assertIdent, withConn, type Conn, type Engine } from './dbEngines.js';

/** Import d'un fichier .sql (ou .sql.gz) dans une base : exécuté par le client officiel (mysql / psql) avec un compte temporaire limité à CETTE base. */
export const MAX_UPLOAD = 1024 * 1024 * 1024;          // fichier envoyé : 1 Go
export const MAX_EXPANDED = 4 * 1024 * 1024 * 1024;    // après décompression : 4 Go (protège des « bombes » gzip)
const MAX_LOG = 300;
const TIMEOUT_MS = 60 * 60_000;

export interface ImportState { running: boolean; phase: string; startedAt: number | null; ok: boolean | null; bytes: number; lines: string[] }
const states = new Map<number, ImportState>();
export const getImportState = (dbId: number): ImportState => states.get(dbId) ?? { running: false, phase: '', startedAt: null, ok: null, bytes: 0, lines: [] };

const randomPw = () => crypto.randomBytes(18).toString('hex');
const q = {
  my: (s: string) => '`' + s.replace(/`/g, '``') + '`',
  pg: (s: string) => '"' + s.replace(/"/g, '""') + '"',
  host: (h: string) => h.replace(/[^a-zA-Z0-9.%_:-]/g, ''),
};

/**
 * Retire les clauses DEFINER=… des dumps : elles exigent le privilège SUPER, que le compte d'import n'a (volontairement) pas.
 * Traitement par morceaux avec un reliquat, pour qu'une clause coupée entre deux morceaux soit quand même reconnue.
 */
export function stripDefiner(): Transform {
  const re = /DEFINER\s*=\s*(`[^`]*`|'[^']*'|"[^"]*"|[^\s@]+)@(`[^`]*`|'[^']*'|"[^"]*"|[^\s*]+)\s*/gi;
  let carry = '';
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      const text = carry + chunk.toString('latin1'); // latin1 : conversion sans perte des octets
      const keep = Math.min(text.length, 160);
      const body = text.slice(0, text.length - keep);
      carry = text.slice(text.length - keep);
      cb(null, Buffer.from(body.replace(re, ''), 'latin1'));
    },
    flush(cb) { cb(null, Buffer.from(carry.replace(re, ''), 'latin1')); },
  });
}

/** Compte temporaire : ALL sur la seule base cible (MySQL) / membre du rôle propriétaire (PostgreSQL, objets créés au nom du propriétaire). */
async function createImportUser(admin: Conn, p: { db: string; owner: string; imp: string; password: string; clientHost: string }) {
  assertIdent(p.db); assertIdent(p.owner); assertIdent(p.imp);
  if (admin.engine === 'postgres') {
    await withConn(admin, async (r) => {
      await r.raw(`DROP ROLE IF EXISTS ${q.pg(p.imp)}`);
      await r.raw(`CREATE ROLE ${q.pg(p.imp)} LOGIN PASSWORD '${p.password}' NOSUPERUSER NOCREATEDB NOCREATEROLE`);
      await r.raw(`GRANT ${q.pg(p.owner)} TO ${q.pg(p.imp)}`);
    });
    return;
  }
  const host = q.host(p.clientHost);
  await withConn(admin, async (r) => {
    await r.setup!(`DROP USER IF EXISTS ${q.my(p.imp)}@'${host}'`);
    await r.setup!(`CREATE USER ${q.my(p.imp)}@'${host}' IDENTIFIED BY '${p.password}'`);
    await r.setup!(`GRANT ALL PRIVILEGES ON ${q.my(p.db)}.* TO ${q.my(p.imp)}@'${host}'`);
  });
}

async function dropImportUser(admin: Conn, p: { db: string; owner: string; imp: string; clientHost: string }) {
  if (admin.engine === 'postgres') {
    // Les objets que le dump aurait créés au nom du compte temporaire reviennent au propriétaire avant sa suppression.
    await withConn({ ...admin, database: p.db }, async (r) => {
      await r.raw(`REASSIGN OWNED BY ${q.pg(p.imp)} TO ${q.pg(p.owner)}`).catch(() => undefined);
      await r.raw(`DROP OWNED BY ${q.pg(p.imp)}`).catch(() => undefined);
    });
    await withConn(admin, (r) => r.raw(`DROP ROLE IF EXISTS ${q.pg(p.imp)}`));
    return;
  }
  await withConn(admin, (r) => r.setup!(`DROP USER IF EXISTS ${q.my(p.imp)}@'${q.host(p.clientHost)}'`));
}

export const which = (names: string[]): Promise<string | null> =>
  new Promise((resolve) => {
    const next = (i: number) => {
      if (i >= names.length) return resolve(null);
      execFile(IS_WINDOWS ? 'where' : 'which', [names[i]!], (err, out) => (err ? next(i + 1) : resolve(out.split('\n')[0]!.trim())));
    };
    next(0);
  });

export interface ImportParams {
  dbId: number; engine: Engine; host: string; port: number; db: string; owner: string; clientHost: string;
  admin: Conn; file: string; continueOnError: boolean;
}

/** Lance l'import en arrière-plan ; le fichier temporaire est supprimé à la fin quoi qu'il arrive. */
export function startImport(p: ImportParams): void {
  const st: ImportState = { running: true, phase: 'Préparation', startedAt: Date.now(), ok: null, bytes: 0, lines: [] };
  states.set(p.dbId, st);
  const log = (l: string) => { if (!l.trim() || /^WARNING: option --ssl-verify-server-cert is disabled/.test(l)) return; st.lines.push(l.slice(0, 400)); if (st.lines.length > MAX_LOG) st.lines.shift(); };
  const imp = `${p.db}_imp`.slice(0, 32);
  const password = randomPw();
  const common = { db: p.db, owner: p.owner, imp, clientHost: p.clientHost };

  void (async () => {
    let created = false;
    try {
      const client = p.engine === 'postgres' ? await which(['psql']) : await which(['mariadb', 'mysql']);
      if (!client) throw new Error(`Le client ${p.engine === 'postgres' ? 'psql' : 'mysql/mariadb'} est introuvable : installez le serveur de bases depuis Système → Serveurs`);

      st.phase = 'Création du compte temporaire';
      await createImportUser(p.admin, { ...common, password });
      created = true;

      const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '', HOME: os.tmpdir(), LANG: 'C.UTF-8' };
      let args: string[];
      if (p.engine === 'postgres') {
        env.PGPASSWORD = password; env.PGOPTIONS = `-c role=${p.owner}`;
        args = ['-h', p.host, '-p', String(p.port), '-U', imp, '-d', p.db, '-X', '-q', ...(p.continueOnError ? [] : ['-v', 'ON_ERROR_STOP=1'])];
      } else {
        env.MYSQL_PWD = password;
        args = ['--host', p.host, '--port', String(p.port), '--user', imp, '--database', p.db, '--default-character-set=utf8mb4', '--max-allowed-packet=256M', ...(p.continueOnError ? ['--force'] : [])];
      }

      st.phase = 'Import en cours';
      const child = spawn(client, args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      const feed = (d: Buffer) => d.toString().split(/\r?\n/).forEach(log);
      child.stdout.on('data', feed); child.stderr.on('data', feed);
      const exit = new Promise<number>((resolve) => { child.on('error', (e) => { log(`Impossible de lancer ${client} : ${e.message}`); resolve(127); }); child.on('close', (c) => resolve(c ?? 1)); });
      const timer = setTimeout(() => { log('Délai d’une heure dépassé : arrêt.'); child.kill('SIGKILL'); }, TIMEOUT_MS);

      // Le fichier peut être compressé (.sql.gz) : détection par les octets magiques, pas par le nom.
      const head = Buffer.alloc(2);
      const fd = await fsp.open(p.file, 'r');
      await fd.read(head, 0, 2, 0); await fd.close();
      const gz = head[0] === 0x1f && head[1] === 0x8b;
      let total = 0;
      const counter = new Transform({
        transform(chunk: Buffer, _e, cb) {
          total += chunk.length; st.bytes = total;
          if (total > MAX_EXPANDED) return cb(new Error('Fichier trop volumineux une fois décompressé (4 Go maximum)'));
          cb(null, chunk);
        },
      });
      child.stdin.on('error', () => undefined); // le client peut se fermer avant la fin (erreur SQL)
      try {
        const stages = [fs.createReadStream(p.file), ...(gz ? [createGunzip()] : []), counter, stripDefiner(), child.stdin as unknown as Writable];
        await pipeline(stages as unknown as [NodeJS.ReadableStream, NodeJS.WritableStream]);
      } catch (e) {
        const msg = (e as Error).message;
        if (!/EPIPE|premature close/i.test(msg)) log(`Lecture du fichier : ${msg}`);
      }
      const code = await exit;
      clearTimeout(timer);
      st.ok = code === 0;
      log(st.ok ? `✔ Import terminé (${total.toLocaleString('fr-FR')} octets exécutés).` : `✘ Le client SQL s’est arrêté avec le code ${code}. ${p.continueOnError ? '' : 'Cochez « continuer malgré les erreurs » pour ignorer les instructions refusées.'}`);
    } catch (e) {
      st.ok = false;
      log(`✘ ${(e as Error).message}`);
    } finally {
      st.phase = 'Nettoyage';
      if (created) await dropImportUser(p.admin, common).catch((e: Error) => log(`Compte temporaire à supprimer à la main (${imp}) : ${e.message}`));
      await fsp.rm(p.file, { force: true }).catch(() => undefined);
      st.running = false; st.phase = 'Terminé';
    }
  })();
}

export const uploadDir = path.join(DATA_DIR, 'imports');
