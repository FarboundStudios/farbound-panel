/** Les pilotes mysql2 et pg ne sont chargés qu'à la première connexion à une base (économie de mémoire au démarrage). */
const loadMysql = async () => (await import('mysql2/promise')).default;
const loadPg = async () => (await import('pg')).default;

export type Engine = 'mariadb' | 'mysql' | 'postgres';

export interface Conn {
  engine: Engine;
  host: string;
  port: number;
  user: string;
  password: string;
  database?: string;
}

export interface TableInfo {
  schema: string;
  name: string;
  kind: 'table' | 'view';
  rows: number | null;
}
export interface ColumnInfo {
  name: string;
  type: string;
  nullable: boolean;
  key: string;
}
export interface QueryResult {
  columns: string[];
  rows: unknown[][];
  truncated: boolean;
  ms: number;
}

export const ROW_CAP = 500;
export const CELL_CAP = 4000;
const CONNECT_TIMEOUT = 5000;
const QUERY_TIMEOUT_MS = 8000;

/** Les identifiants créés par le panel sont strictement [a-z0-9_] : on refuse tout le reste avant de les interpoler. */
export function assertIdent(s: string): string {
  if (!/^[a-z0-9_]{1,64}$/.test(s)) throw new Error('Identifiant invalide');
  return s;
}
const qMy = (s: string) => '`' + s.replace(/`/g, '``') + '`';
const qPg = (s: string) => '"' + s.replace(/"/g, '""') + '"';
export const quoteIdent = (engine: Engine, s: string) => (engine === 'postgres' ? qPg(s) : qMy(s));

function cell(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof Date) return v.toISOString();
  if (Buffer.isBuffer(v)) return `0x${v.subarray(0, 32).toString('hex')}${v.length > 32 ? `… (${v.length} o)` : ''}`;
  if (typeof v === 'object') v = JSON.stringify(v);
  if (typeof v === 'string' && v.length > CELL_CAP) return v.slice(0, CELL_CAP) + '…';
  return v;
}

/** Exécute `fn` avec une connexion unique, toujours refermée. */
export async function withConn<T>(c: Conn, fn: (q: Runner) => Promise<T>): Promise<T> {
  if (c.engine === 'postgres') {
    const pg = await loadPg();
    const client = new pg.Client({
      host: c.host, port: c.port, user: c.user, password: c.password,
      database: c.database ?? 'postgres',
      connectionTimeoutMillis: CONNECT_TIMEOUT,
      statement_timeout: QUERY_TIMEOUT_MS,
      query_timeout: QUERY_TIMEOUT_MS + 2000,
    });
    client.on('error', () => {});
    await client.connect();
    try {
      return await fn({
        engine: 'postgres',
        async raw(sql, params) {
          const r = await client.query({ text: sql, values: params, rowMode: 'array' });
          return { columns: r.fields?.map((f) => f.name) ?? [], rows: (r.rows ?? []) as unknown[][] };
        },
        async exec(sql, params) {
          return (await client.query({ text: sql, values: params })).rowCount ?? 0;
        },
      });
    } finally {
      await client.end().catch(() => {});
    }
  }
  const mysql = await loadMysql();
  const conn = await mysql.createConnection({
    host: c.host, port: c.port, user: c.user, password: c.password, database: c.database,
    connectTimeout: CONNECT_TIMEOUT, multipleStatements: false, rowsAsArray: true,
    supportBigNumbers: true, bigNumberStrings: true, dateStrings: true,
  });
  try {
    return await fn({
      engine: c.engine,
      async raw(sql, params) {
        const [rows, fields] = await conn.query({ sql, values: params, rowsAsArray: true });
        return {
          columns: Array.isArray(fields) ? fields.map((f) => f.name) : [],
          rows: (Array.isArray(rows) ? rows : []) as unknown[][],
        };
      },
      async setup(sql) {
        await conn.query(sql);
      },
      async exec(sql, params) {
        const [res] = await conn.query({ sql, values: params, rowsAsArray: false });
        return (res as unknown as { affectedRows?: number }).affectedRows ?? 0;
      },
    });
  } finally {
    await conn.end().catch(() => {});
  }
}

export interface Runner {
  engine: Engine;
  raw(sql: string, params?: unknown[]): Promise<{ columns: string[]; rows: unknown[][] }>;
  setup?(sql: string): Promise<void>;
  exec?(sql: string, params?: unknown[]): Promise<number>;
}

// ---------- Lecture seule ----------

/**
 * Ouvre une transaction READ ONLY avec timeout et exécute `fn`. Trois garde-fous cumulés :
 * 1) l'utilisateur SQL _ro n'a que SELECT, 2) la transaction est READ ONLY, 3) la requête est validée côté panel.
 */
export async function readOnly<T>(c: Conn, fn: (q: Runner) => Promise<T>): Promise<T> {
  return withConn(c, async (q) => {
    if (q.engine === 'postgres') {
      await q.raw('BEGIN READ ONLY');
    } else {
      // max_statement_time (MariaDB, en secondes) / max_execution_time (MySQL, en ms)
      await (q.engine === 'mariadb'
        ? q.setup!(`SET SESSION max_statement_time = ${QUERY_TIMEOUT_MS / 1000}`)
        : q.setup!(`SET SESSION max_execution_time = ${QUERY_TIMEOUT_MS}`)
      ).catch(() => {});
      await q.setup!('SET SESSION TRANSACTION READ ONLY');
      await q.setup!('START TRANSACTION');
    }
    try {
      return await fn(q);
    } finally {
      await q.raw('ROLLBACK').catch(() => {});
    }
  });
}

export async function listTables(c: Conn): Promise<TableInfo[]> {
  return readOnly(c, async (q) => {
    if (q.engine === 'postgres') {
      const r = await q.raw(
        `SELECT n.nspname, c.relname, c.relkind, GREATEST(c.reltuples, 0)::bigint
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind IN ('r','p','v','m','f')
           AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg\\_%'
         ORDER BY 1, 2`,
      );
      return r.rows.map((x) => ({ schema: String(x[0]), name: String(x[1]), kind: x[2] === 'v' || x[2] === 'm' ? 'view' as const : 'table' as const, rows: Number(x[3]) }));
    }
    const r = await q.raw(
      `SELECT table_schema, table_name, table_type, table_rows FROM information_schema.tables
       WHERE table_schema = DATABASE() ORDER BY table_name`,
    );
    return r.rows.map((x) => ({ schema: String(x[0]), name: String(x[1]), kind: String(x[2]).includes('VIEW') ? 'view' as const : 'table' as const, rows: x[3] === null ? null : Number(x[3]) }));
  });
}

export async function describeTable(c: Conn, schema: string, table: string): Promise<ColumnInfo[]> {
  return readOnly(c, async (q) => {
    if (q.engine === 'postgres') {
      const r = await q.raw(
        `SELECT a.attname, format_type(a.atttypid, a.atttypmod), NOT a.attnotnull,
                COALESCE((SELECT 'PRI' FROM pg_index i WHERE i.indrelid = a.attrelid AND i.indisprimary AND a.attnum = ANY(i.indkey)), '')
         FROM pg_attribute a WHERE a.attrelid = ($1::text || '.' || $2::text)::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
        [qPg(schema), qPg(table)],
      );
      return r.rows.map((x) => ({ name: String(x[0]), type: String(x[1]), nullable: !!x[2], key: String(x[3]) }));
    }
    const r = await q.raw(
      `SELECT column_name, column_type, is_nullable, column_key FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = ? ORDER BY ordinal_position`,
      [table],
    );
    return r.rows.map((x) => ({ name: String(x[0]), type: String(x[1]), nullable: x[2] === 'YES', key: String(x[3]) }));
  });
}

export async function browseTable(c: Conn, schema: string, table: string, page: number, size: number): Promise<QueryResult & { total: number | null }> {
  const t0 = Date.now();
  return readOnly(c, async (q) => {
    const qualified = q.engine === 'postgres' ? `${qPg(schema)}.${qPg(table)}` : qMy(table);
    const r = await q.raw(`SELECT * FROM ${qualified} LIMIT ${size} OFFSET ${page * size}`);
    const cnt = await q.raw(`SELECT COUNT(*) FROM ${qualified}`).catch(() => null);
    return {
      columns: r.columns, rows: r.rows.map((row) => row.map(cell)), truncated: false, ms: Date.now() - t0,
      total: cnt ? Number(cnt.rows[0]?.[0]) : null,
    };
  });
}

// ---------- Modification de lignes (mode édition explicite) ----------

export const isBinaryType = (t: string) => /blob|binary|bytea|geometry|point|polygon/i.test(t);

export interface RowEdit {
  kind: 'update' | 'insert' | 'delete';
  schema: string;
  table: string;
  columns: ColumnInfo[];            // structure réelle de la table (lue dans le catalogue, jamais fournie par le client)
  pk?: Record<string, string | null>;
  values?: Record<string, string | null>;
}

/**
 * Exécute UNE instruction générée par le panel. Aucun SQL ne vient du client : les noms de colonnes sont comparés à la structure réelle
 * (puis entre guillemets) et toutes les valeurs passent en paramètres. Mise à jour / suppression : uniquement par clé primaire complète.
 */
export async function mutateRow(admin: Conn, e: RowEdit): Promise<number> {
  const names = new Set(e.columns.map((c) => c.name));
  const pkCols = e.columns.filter((c) => c.key === 'PRI').map((c) => c.name);
  const pg = admin.engine === 'postgres';
  const qi = (s: string) => (pg ? qPg(s) : qMy(s));
  const table = pg ? `${qPg(e.schema)}.${qPg(e.table)}` : qMy(e.table);
  const params: (string | null)[] = [];
  const ph = (v: string | null) => { params.push(v); return pg ? `$${params.length}` : '?'; };

  const checkCols = (o: Record<string, string | null>, what: string) => {
    for (const k of Object.keys(o)) {
      const col = e.columns.find((c) => c.name === k);
      if (!col || !names.has(k)) throw new Error(`Colonne inconnue : ${k}`);
      if (isBinaryType(col.type)) throw new Error(`La colonne ${k} (${col.type}) n’est pas modifiable ici (${what})`);
    }
  };
  const where = () => {
    const pk = e.pk ?? {};
    if (pkCols.length === 0) throw new Error('Cette table n’a pas de clé primaire : modification impossible (risque de toucher plusieurs lignes)');
    const keys = Object.keys(pk).sort();
    if (keys.join('\u0000') !== [...pkCols].sort().join('\u0000')) throw new Error('La clé primaire complète est requise');
    for (const k of keys) if (pk[k] === null) throw new Error('Valeur de clé primaire manquante');
    return pkCols.map((k) => `${qi(k)} = ${ph(pk[k]!)}`).join(' AND ');
  };

  let sql: string;
  if (e.kind === 'insert') {
    const v = e.values ?? {};
    checkCols(v, 'insertion');
    const cols = Object.keys(v);
    sql = cols.length === 0
      ? (pg ? `INSERT INTO ${table} DEFAULT VALUES` : `INSERT INTO ${table} () VALUES ()`)
      : `INSERT INTO ${table} (${cols.map(qi).join(', ')}) VALUES (${cols.map((c) => ph(v[c]!)).join(', ')})`;
  } else if (e.kind === 'update') {
    const v = e.values ?? {};
    checkCols(v, 'modification');
    const cols = Object.keys(v);
    if (cols.length === 0) throw new Error('Aucune modification');
    for (const c of cols) if (pkCols.includes(c)) throw new Error(`La clé primaire (${c}) ne se modifie pas ici`);
    const set = cols.map((c) => `${qi(c)} = ${ph(v[c]!)}`).join(', ');
    sql = `UPDATE ${table} SET ${set} WHERE ${where()}${pg ? '' : ' LIMIT 1'}`;
  } else {
    sql = `DELETE FROM ${table} WHERE ${where()}${pg ? '' : ' LIMIT 1'}`;
  }
  return withConn(admin, async (r) => {
    if (!r.exec) throw new Error('Moteur non pris en charge');
    return r.exec(sql, params);
  });
}

// ---------- Requêtes libres (SELECT uniquement) ----------

const ALLOWED_FIRST = new Set(['select', 'with', 'show', 'explain', 'describe', 'desc', 'values', 'table']);

/** Retire commentaires et littéraux pour pouvoir inspecter la structure de la requête. */
function skeleton(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*|#[^\n]*/g, ' ')
    .replace(/'(?:[^'\\]|\\.|'')*'|"(?:[^"\\]|\\.|"")*"|`[^`]*`/g, "''");
}

export function validateReadOnlySql(sql: string): string {
  const trimmed = sql.trim().replace(/;+\s*$/, '');
  if (!trimmed) throw new Error('Requête vide');
  if (trimmed.length > 20_000) throw new Error('Requête trop longue');
  const sk = skeleton(trimmed);
  if (sk.includes(';')) throw new Error('Une seule instruction est autorisée');
  const first = sk.trim().split(/[\s(]/)[0]?.toLowerCase() ?? '';
  if (!ALLOWED_FIRST.has(first)) throw new Error('Lecture seule : seules les requêtes SELECT / WITH / SHOW / EXPLAIN / DESCRIBE sont autorisées');
  if (/\binto\s+(outfile|dumpfile)\b/i.test(sk) || /\bload_file\s*\(/i.test(sk)) throw new Error('Opération interdite');
  return trimmed;
}

export async function runReadOnlyQuery(c: Conn, sqlIn: string): Promise<QueryResult> {
  const sql = validateReadOnlySql(sqlIn);
  const first = skeleton(sql).trim().split(/[\s(]/)[0]!.toLowerCase();
  const wrappable = first === 'select' || first === 'with';
  const t0 = Date.now();
  return readOnly(c, async (q) => {
    let r;
    if (wrappable) {
      try {
        r = await q.raw(`SELECT * FROM (\n${sql}\n) AS farbound_q LIMIT ${ROW_CAP + 1}`);
      } catch (e) {
        // Colonnes en double, WITH non supporté en sous-requête… : on retente telle quelle, tronquée côté panel.
        if (!/duplicate column|syntax|42701|42601/i.test(String((e as Error).message) + String((e as { code?: string }).code))) throw e;
        if (q.engine === 'postgres') await q.raw('ROLLBACK').then(() => q.raw('BEGIN READ ONLY'));
        r = await q.raw(sql);
      }
    } else {
      r = await q.raw(sql);
    }
    const truncated = r.rows.length > ROW_CAP;
    return { columns: r.columns, rows: r.rows.slice(0, ROW_CAP).map((row) => row.map(cell)), truncated, ms: Date.now() - t0 };
  });
}

// ---------- Administration (création / suppression) ----------

export async function testServer(c: Conn): Promise<string> {
  return withConn(c, async (q) => {
    const r = await q.raw(c.engine === 'postgres' ? 'SELECT version()' : 'SELECT VERSION()');
    return String(r.rows[0]?.[0] ?? '');
  });
}

/** Les mots de passe générés par le panel sont hexadécimaux : on peut les inclure sans risque dans les DDL. */
const hex = (s: string) => {
  // Mots de passe générés (hexadécimal) ou imposés lors d'une migration : jamais d'apostrophe, de guillemet, d'antislash ni de $.
  if (!/^[A-Za-z0-9._~!@#%^*+=:,;-]{1,128}$/.test(s)) throw new Error('Mot de passe non conforme');
  return s;
};

export interface Provision {
  db: string;
  owner: string;
  ownerPassword: string;
  ro: string;
  roPassword: string;
  clientHost: string;
}

export async function createDatabase(admin: Conn, p: Provision): Promise<void> {
  assertIdent(p.db); assertIdent(p.owner); assertIdent(p.ro);
  if (admin.engine === 'postgres') {
    await withConn(admin, async (q) => {
      await q.raw(`CREATE ROLE ${qPg(p.owner)} LOGIN PASSWORD '${hex(p.ownerPassword)}' NOSUPERUSER NOCREATEDB NOCREATEROLE`);
      await q.raw(`CREATE ROLE ${qPg(p.ro)} LOGIN PASSWORD '${hex(p.roPassword)}' NOSUPERUSER NOCREATEDB NOCREATEROLE`);
      await q.raw(`ALTER ROLE ${qPg(p.ro)} SET default_transaction_read_only = on`);
      await q.raw(`CREATE DATABASE ${qPg(p.db)} OWNER ${qPg(p.owner)}`);
      await q.raw(`REVOKE ALL ON DATABASE ${qPg(p.db)} FROM PUBLIC`);
      await q.raw(`GRANT CONNECT ON DATABASE ${qPg(p.db)} TO ${qPg(p.ro)}`);
    });
    await withConn({ ...admin, database: p.db }, async (q) => {
      await q.raw(`GRANT USAGE ON SCHEMA public TO ${qPg(p.ro)}`);
      await q.raw(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${qPg(p.ro)}`);
      await q.raw(`ALTER DEFAULT PRIVILEGES FOR ROLE ${qPg(p.owner)} IN SCHEMA public GRANT SELECT ON TABLES TO ${qPg(p.ro)}`);
    });
    return;
  }
  const host = p.clientHost.replace(/[^a-zA-Z0-9.%_:-]/g, '');
  await withConn(admin, async (q) => {
    const m = q.setup!;
    await m(`CREATE DATABASE ${qMy(p.db)} CHARACTER SET utf8mb4`);
    await m(`CREATE USER ${qMy(p.owner)}@'${host}' IDENTIFIED BY '${hex(p.ownerPassword)}'`);
    await m(`GRANT ALL PRIVILEGES ON ${qMy(p.db)}.* TO ${qMy(p.owner)}@'${host}'`);
    await m(`CREATE USER ${qMy(p.ro)}@'${host}' IDENTIFIED BY '${hex(p.roPassword)}' WITH MAX_USER_CONNECTIONS 5`);
    await m(`GRANT SELECT, SHOW VIEW ON ${qMy(p.db)}.* TO ${qMy(p.ro)}@'${host}'`);
  });
}

export async function dropDatabase(admin: Conn, db: string, owner: string, ro: string, clientHost: string): Promise<void> {
  assertIdent(db); assertIdent(owner); assertIdent(ro);
  await withConn(admin, async (q) => {
    if (admin.engine === 'postgres') {
      await q.raw(`DROP DATABASE IF EXISTS ${qPg(db)} WITH (FORCE)`);
      await q.raw(`DROP ROLE IF EXISTS ${qPg(ro)}`);
      await q.raw(`DROP ROLE IF EXISTS ${qPg(owner)}`);
    } else {
      const host = clientHost.replace(/[^a-zA-Z0-9.%_:-]/g, '');
      await q.setup!(`DROP DATABASE IF EXISTS ${qMy(db)}`);
      await q.setup!(`DROP USER IF EXISTS ${qMy(owner)}@'${host}'`);
      await q.setup!(`DROP USER IF EXISTS ${qMy(ro)}@'${host}'`);
    }
  });
}

export async function setOwnerPassword(admin: Conn, owner: string, password: string, clientHost: string): Promise<void> {
  assertIdent(owner);
  await withConn(admin, async (q) => {
    if (admin.engine === 'postgres') await q.raw(`ALTER ROLE ${qPg(owner)} PASSWORD '${hex(password)}'`);
    else await q.setup!(`ALTER USER ${qMy(owner)}@'${clientHost.replace(/[^a-zA-Z0-9.%_:-]/g, '')}' IDENTIFIED BY '${hex(password)}'`);
  });
}

export interface RenamePlan { db: string; owner: string; ro: string }

/**
 * Renomme une base et ses comptes en conservant données, privilèges et mots de passe.
 * PostgreSQL : ALTER DATABASE / ROLE … RENAME. MariaDB / MySQL : pas de RENAME DATABASE, donc nouvelle base + RENAME TABLE (atomique,
 * instantané, sans copie) + RENAME USER + transfert des droits. Refusé si la base contient vues, routines ou événements (ils référencent l'ancien nom).
 */
export async function renameDatabase(admin: Conn, from: RenamePlan, to: RenamePlan, clientHost: string): Promise<void> {
  for (const n of [from.db, from.owner, from.ro, to.db, to.owner, to.ro]) assertIdent(n);
  if (admin.engine === 'postgres') {
    await withConn(admin, async (q) => {
      if (from.db !== to.db) {
        await q.raw(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [from.db]);
        await q.raw(`ALTER DATABASE ${qPg(from.db)} RENAME TO ${qPg(to.db)}`);
      }
      if (from.ro !== to.ro) await q.raw(`ALTER ROLE ${qPg(from.ro)} RENAME TO ${qPg(to.ro)}`);
      if (from.owner !== to.owner) await q.raw(`ALTER ROLE ${qPg(from.owner)} RENAME TO ${qPg(to.owner)}`);
    });
    return;
  }
  const host = clientHost.replace(/[^a-zA-Z0-9.%_:-]/g, '');
  await withConn(admin, async (q) => {
    const m = q.setup!;
    if (from.db !== to.db) {
      const tabs = await q.raw(`SELECT table_name, table_type FROM information_schema.tables WHERE table_schema = ?`, [from.db]);
      if (tabs.rows.some((r) => String(r[1]).includes('VIEW'))) throw new Error('La base contient des vues : renommage impossible (elles référencent l’ancien nom)');
      const rt = await q.raw(`SELECT (SELECT COUNT(*) FROM information_schema.routines WHERE routine_schema = ?), (SELECT COUNT(*) FROM information_schema.events WHERE event_schema = ?)`, [from.db, from.db]);
      if (Number(rt.rows[0]?.[0] ?? 0) + Number(rt.rows[0]?.[1] ?? 0) > 0) throw new Error('La base contient des procédures ou des événements : renommage impossible');
      await m(`CREATE DATABASE ${qMy(to.db)} CHARACTER SET utf8mb4`);
      try {
        if (tabs.rows.length) await m(`RENAME TABLE ${tabs.rows.map((r) => `${qMy(from.db)}.${qMy(String(r[0]))} TO ${qMy(to.db)}.${qMy(String(r[0]))}`).join(', ')}`);
      } catch (e) {
        await m(`DROP DATABASE IF EXISTS ${qMy(to.db)}`).catch(() => {});
        throw e;
      }
    }
    if (from.ro !== to.ro) await m(`RENAME USER ${qMy(from.ro)}@'${host}' TO ${qMy(to.ro)}@'${host}'`);
    if (from.owner !== to.owner) await m(`RENAME USER ${qMy(from.owner)}@'${host}' TO ${qMy(to.owner)}@'${host}'`);
    if (from.db !== to.db) {
      await m(`GRANT ALL PRIVILEGES ON ${qMy(to.db)}.* TO ${qMy(to.owner)}@'${host}'`);
      await m(`GRANT SELECT, SHOW VIEW ON ${qMy(to.db)}.* TO ${qMy(to.ro)}@'${host}'`);
      await m(`REVOKE ALL PRIVILEGES ON ${qMy(from.db)}.* FROM ${qMy(to.owner)}@'${host}'`).catch(() => {});
      await m(`REVOKE ALL PRIVILEGES ON ${qMy(from.db)}.* FROM ${qMy(to.ro)}@'${host}'`).catch(() => {});
      await m(`DROP DATABASE IF EXISTS ${qMy(from.db)}`);
    }
  });
}
