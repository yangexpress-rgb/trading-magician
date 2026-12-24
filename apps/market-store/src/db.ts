import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { COMPANION_PG_USER, STORE_DB, type CompanionSettings } from './config';
import { MIGRATIONS } from './migrations';
import { must } from './util';

export type Sql = postgres.Sql;

/**
 * Connections to the companion's Postgres server (127.0.0.1 only). The
 * password is passed in the connection options, never in a URL that could be
 * logged, and errors are rewritten so they never carry it.
 */
export interface ServerAddress {
  host: string;
  port: number;
  user: string;
  password: string;
}

export function companionServer(settings: CompanionSettings): ServerAddress {
  return {
    host: '127.0.0.1',
    port: settings.pgPort,
    user: COMPANION_PG_USER,
    password: settings.pgPassword,
  };
}

/** A server address from a URL (tests: TEST_DATABASE_URL). */
export function serverFromUrl(url: string): ServerAddress {
  const u = new URL(url);
  return {
    host: u.hostname,
    port: Number(u.port || 5432),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
  };
}

export function connect(server: ServerAddress, database: string, max = 4): Sql {
  return postgres({
    host: server.host,
    port: server.port,
    user: server.user,
    password: server.password,
    database,
    max,
    onnotice: () => {},
    connection: { application_name: 'tm-market-store' },
  });
}

const DB_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

export function assertDbName(name: string): void {
  if (!DB_NAME.test(name)) throw new Error(`Not a database name this store uses: ${name}`);
}

/** The store's own tablespace, when its files live outside the companion's data folder. */
export const STORE_TABLESPACE = 'market_store_space';

/**
 * Creates the store's database in the server if it is missing. With
 * `tablespaceDir`, the database's files go to that folder (its own
 * tablespace), so the owner can keep it out of Time Machine apart from the
 * companion's research data (ADR 0223 addition A). The folder must exist,
 * be empty and belong to the user Postgres runs as.
 */
export async function ensureDatabase(
  server: ServerAddress,
  database: string = STORE_DB,
  options: {
    maintenanceDb?: string;
    tablespaceDir?: string;
    /** Use the store's tablespace when the server has one (a restore beside the store). */
    storeSpaceIfAny?: boolean;
  } = {},
): Promise<boolean> {
  assertDbName(database);
  const admin = connect(server, options.maintenanceDb ?? 'postgres', 1);
  try {
    const [row] = await admin`SELECT 1 AS one FROM pg_database WHERE datname = ${database}`;
    if (row) return false;
    let space = '';
    if (options.tablespaceDir) {
      if (!options.tablespaceDir.startsWith('/') || options.tablespaceDir.includes("'")) {
        throw new Error('The tablespace folder must be an absolute path without quotes');
      }
      const [ts] =
        await admin`SELECT 1 AS one FROM pg_tablespace WHERE spcname = ${STORE_TABLESPACE}`;
      if (!ts) {
        await admin.unsafe(
          `CREATE TABLESPACE ${STORE_TABLESPACE} LOCATION '${options.tablespaceDir}'`,
        );
      }
      space = ` TABLESPACE ${STORE_TABLESPACE}`;
    } else if (options.storeSpaceIfAny) {
      const [ts] =
        await admin`SELECT 1 AS one FROM pg_tablespace WHERE spcname = ${STORE_TABLESPACE}`;
      if (ts) space = ` TABLESPACE ${STORE_TABLESPACE}`;
    }
    await admin.unsafe(`CREATE DATABASE ${database}${space}`);
    return true;
  } finally {
    await admin.end();
  }
}

/** The tablespace a database lives in (pg_default for the server's own folder). */
export async function tablespaceOf(sql: Sql, database: string): Promise<string> {
  const [row] = await sql<{ spcname: string }[]>`
    SELECT t.spcname FROM pg_database d JOIN pg_tablespace t ON t.oid = d.dattablespace
    WHERE d.datname = ${database}`;
  return row?.spcname ?? 'pg_default';
}

/** Applies the store's migrations not yet applied. Returns their ids. */
export async function migrate(sql: Sql): Promise<number[]> {
  await sql`CREATE SCHEMA IF NOT EXISTS store`;
  await sql`CREATE TABLE IF NOT EXISTS store.schema_migration (
    id integer PRIMARY KEY,
    name text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`;
  const applied: number[] = [];
  for (const m of MIGRATIONS) {
    const done = await sql.begin(async (tx) => {
      // One migrator at a time.
      await tx`SELECT pg_advisory_xact_lock(822300)`;
      const [row] = await tx`SELECT 1 AS one FROM store.schema_migration WHERE id = ${m.id}`;
      if (row) return false;
      for (const statement of m.statements) await tx.unsafe(statement);
      await tx`INSERT INTO store.schema_migration (id, name) VALUES (${m.id}, ${m.name})`;
      return true;
    });
    if (done) applied.push(m.id);
  }
  return applied;
}

export async function schemaVersion(sql: Sql): Promise<number> {
  const [row] = await sql<{ v: number | null }[]>`
    SELECT max(id) AS v FROM store.schema_migration`;
  return row?.v ?? 0;
}

// ---------------------------------------------------------------------------
// Store versions and fetch batches: every vendor row names its batch.
// ---------------------------------------------------------------------------

export type VersionKind = 'backfill' | 'update' | 'recompute' | 'universe';

export async function openVersion(
  sql: Sql,
  kind: VersionKind,
  detail: Record<string, unknown> = {},
  commit: string | null = null,
): Promise<number> {
  const [row] = await sql<{ version: string }[]>`
    INSERT INTO store.store_version (kind, detail, code_commit)
    VALUES (${kind}, ${sql.json(detail as postgres.JSONValue)}, ${commit})
    RETURNING version`;
  return Number(must(row).version);
}

export async function closeVersion(
  sql: Sql,
  version: number,
  status: 'done' | 'failed' | 'stopped',
  detail: Record<string, unknown> = {},
): Promise<void> {
  // Data through: the newest day held by at least half of the instruments still trading (a bar
  // in the store's last 31 days), so one odd late bar or many delisted names do not move it.
  await sql`
    UPDATE store.store_version SET
      finished_at = now(),
      status = ${status},
      data_through = (
        WITH top AS (SELECT max(day) AS d FROM store.bar_1d_raw),
        recent AS (
          SELECT instrument_id FROM store.bar_1d_raw GROUP BY instrument_id
          HAVING max(day) >= (SELECT d FROM top) - 31
        ),
        days AS (
          SELECT day, count(*) AS n FROM store.bar_1d_raw
          WHERE day >= (SELECT d FROM top) - 31
            AND instrument_id IN (SELECT instrument_id FROM recent)
          GROUP BY day
        )
        SELECT max(day) FROM days WHERE n * 2 >= (SELECT count(*) FROM recent)
      ),
      detail = detail || ${sql.json(detail as postgres.JSONValue)}
    WHERE version = ${version}`;
}

export interface Batch {
  batchId: string;
  vendor: string;
  feed: string;
  fetchedAt: Date;
}

export async function openBatch(
  sql: Sql,
  input: {
    version: number | null;
    vendor: string;
    feed: string;
    endpoint: string;
    request?: Record<string, unknown>;
  },
): Promise<Batch> {
  const batchId = randomUUID();
  const [row] = await sql<{ started_at: Date }[]>`
    INSERT INTO store.fetch_batch (batch_id, store_version, vendor, feed, endpoint, request)
    VALUES (${batchId}, ${input.version}, ${input.vendor}, ${input.feed}, ${input.endpoint},
            ${sql.json((input.request ?? {}) as postgres.JSONValue)})
    RETURNING started_at`;
  return { batchId, vendor: input.vendor, feed: input.feed, fetchedAt: must(row).started_at };
}

export async function closeBatch(
  sql: Sql,
  batch: Batch,
  outcome: { status: 'done' | 'failed'; requests: number; rows: number },
): Promise<void> {
  await sql`
    UPDATE store.fetch_batch SET finished_at = now(), status = ${outcome.status},
      requests = ${outcome.requests}, rows = ${outcome.rows}
    WHERE batch_id = ${batch.batchId}`;
}

/** The newest finished store version with its data-through date, for a run's provenance. */
export async function currentStoreVersion(
  sql: Sql,
): Promise<{ version: number; dataThrough: string | null } | null> {
  const [row] = await sql<{ version: string; data_through: string | null }[]>`
    SELECT version, data_through::text AS data_through FROM store.store_version
    WHERE status = 'done' ORDER BY version DESC LIMIT 1`;
  return row ? { version: Number(row.version), dataThrough: row.data_through } : null;
}
