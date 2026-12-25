import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { assertDbName, schemaVersion, type ServerAddress, type Sql } from './db';
import { EXPORT_PREFIX } from './drill';
import { ensurePartitions, monthsBetween } from './intraday';
import { PARTITIONED_TABLES } from './migrations';

/**
 * The store's own export (ADR 0223 addition A): the `market_store` database
 * alone, to its own folder on the owner's encrypted external drive, never to
 * a cloud-synced folder. Two formats:
 *
 * - `dump` (default): `pg_dump -Fc` of the store's database. Needs pg_dump 18
 *   (Homebrew `postgresql@18`); the embedded Postgres binaries have none.
 * - `copy`: the store's tables as gzipped COPY text with a manifest of row
 *   counts and checksums; `import-copy` restores it into a freshly migrated
 *   database. Needs nothing but this app.
 *
 * Files are named `market_store-<UTC stamp>…`, which is what the deletion
 * drill lists and wipes in that folder.
 */

/** Why a folder is refused for exports, or null. Cloud-synced folders always are. */
export function cloudSyncedReason(path: string, home: string = homedir()): string | null {
  let real = resolve(path);
  // Resolve links through the nearest existing parent (a link into iCloud is still iCloud).
  for (let p = real; ; p = dirname(p)) {
    if (existsSync(p)) {
      try {
        real = join(realpathSync(p), real.slice(p.length));
      } catch {
        // keep the resolved path
      }
      break;
    }
    if (dirname(p) === p) break;
  }
  const lower = real.toLowerCase();
  const h = resolve(home).toLowerCase();
  const rules: [boolean, string][] = [
    [lower.includes(`${sep}library${sep}mobile documents`), 'iCloud Drive'],
    [lower.includes(`${sep}library${sep}cloudstorage`), 'a cloud-storage provider folder'],
    [/icloud/.test(lower), 'iCloud'],
    [/dropbox/.test(lower), 'Dropbox'],
    [/google ?drive|googledrive/.test(lower), 'Google Drive'],
    [/onedrive/.test(lower), 'OneDrive'],
    [/box sync|[\\/]box[\\/]/.test(lower), 'Box'],
    [
      lower === `${h}${sep}desktop` ||
        lower.startsWith(`${h}${sep}desktop${sep}`) ||
        lower === `${h}${sep}documents` ||
        lower.startsWith(`${h}${sep}documents${sep}`),
      'Desktop or Documents (iCloud can sync them)',
    ],
  ];
  const hit = rules.find(([match]) => match);
  return hit ? hit[1] : null;
}

export class ExportRefused extends Error {
  override name = 'ExportRefused';
}

const stampOf = (d: Date) =>
  d
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');

const PG_DUMP_CANDIDATES = [
  '/opt/homebrew/opt/postgresql@18/bin/pg_dump',
  '/usr/local/opt/postgresql@18/bin/pg_dump',
  '/Applications/Postgres.app/Contents/Versions/18/bin/pg_dump',
  '/usr/lib/postgresql/18/bin/pg_dump',
];

function pgDumpVersion(bin: string): Promise<number | null> {
  return new Promise((resolveVersion) => {
    execFile(bin, ['--version'], { timeout: 10_000 }, (error, stdout) => {
      if (error) return resolveVersion(null);
      const m = /(\d+)(?:\.\d+)?/.exec(stdout);
      resolveVersion(m ? Number(m[1]) : null);
    });
  });
}

/** A pg_dump of major version 18 or later: the one given, else a known install, else PATH. */
export async function findPgDump(explicit?: string): Promise<string> {
  const tries = explicit ? [explicit] : [...PG_DUMP_CANDIDATES, 'pg_dump'];
  for (const bin of tries) {
    const v = await pgDumpVersion(bin);
    if (v !== null && v >= 18) return bin;
  }
  throw new ExportRefused(
    'No pg_dump 18 was found. Install it with `brew install postgresql@18`, pass --pg-dump <path>, ' +
      'or use --format copy (needs nothing else).',
  );
}

export interface ExportResult {
  path: string;
  format: 'dump' | 'copy';
  bytes: number;
}

/** `pg_dump -Fc` of the store's database alone. The password goes in the child's environment only. */
export async function exportDump(
  server: ServerAddress,
  database: string,
  dir: string,
  options: { pgDump?: string; now?: Date } = {},
): Promise<ExportResult> {
  assertDbName(database);
  const reason = cloudSyncedReason(dir);
  if (reason) throw new ExportRefused(`Exports never go to ${reason}: ${dir}`);
  const bin = await findPgDump(options.pgDump);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${EXPORT_PREFIX}${stampOf(options.now ?? new Date())}.dump`);
  const tmp = `${file}.partial`;
  await new Promise<void>((done, fail) => {
    const child = spawn(
      bin,
      [
        '-Fc',
        '--no-owner',
        '-h',
        server.host,
        '-p',
        String(server.port),
        '-U',
        server.user,
        '-d',
        database,
        '-f',
        tmp,
      ],
      { env: { ...process.env, PGPASSWORD: server.password }, stdio: ['ignore', 'ignore', 'pipe'] },
    );
    let err = '';
    child.stderr.on('data', (d: Buffer) => (err += d.toString()).slice(-2_000));
    child.on('error', fail);
    child.on('close', (code) =>
      code === 0
        ? done()
        : fail(new Error(`pg_dump failed (${code}): ${err.trim().slice(0, 400)}`)),
    );
  });
  await rename(tmp, file);
  const { size } = await stat(file);
  return { path: file, format: 'dump', bytes: size };
}

/** Tables in the order a restore loads them (parents first). */
export const COPY_TABLES = [
  'store.store_version',
  'store.fetch_batch',
  'store.instrument',
  'store.symbol_history',
  'store.membership_period',
  'store.vendor_listing',
  'store.bar_1d_raw',
  'store.bar_1d_adj',
  'store.bar_1d_adj_prior',
  'store.auction_1d_raw',
  'store.corporate_action',
  'store.factor_set',
  'store.factor',
  'store.readjustment',
  'store.coverage',
  'store.bar_1m_raw',
  'store.bar_5m_raw',
  'store.intraday_day',
  'store.intraday_progress',
  'store.option_contract',
  'store.option_bar_1d_raw',
  'store.option_bar_open30_raw',
  'store.option_progress',
  'store.option_chain_mirror',
  'store.index_history',
  'store.mirror_state',
] as const;

interface Manifest {
  format: 'market-store-copy';
  schemaVersion: number;
  createdAt: string;
  tables: { table: string; file: string; rows: number; sha256: string }[];
}

class Counter extends Transform {
  lines = 0;
  readonly hash = createHash('sha256');
  override _transform(
    chunk: Buffer,
    _enc: BufferEncoding,
    cb: (e?: Error | null, d?: Buffer) => void,
  ) {
    for (const b of chunk) if (b === 10) this.lines += 1;
    this.hash.update(chunk);
    cb(null, chunk);
  }
}

/** The store's tables as gzipped COPY text in a new folder, with a manifest. */
export async function exportCopy(
  sql: Sql,
  dir: string,
  options: { now?: Date } = {},
): Promise<ExportResult> {
  const reason = cloudSyncedReason(dir);
  if (reason) throw new ExportRefused(`Exports never go to ${reason}: ${dir}`);
  const name = `${EXPORT_PREFIX}${stampOf(options.now ?? new Date())}.copy`;
  const out = join(dir, name);
  const tmp = `${out}.partial`;
  await mkdir(tmp, { recursive: true, mode: 0o700 });
  const manifest: Manifest = {
    format: 'market-store-copy',
    schemaVersion: await schemaVersion(sql),
    createdAt: (options.now ?? new Date()).toISOString(),
    tables: [],
  };
  let bytes = 0;
  // One snapshot for every table.
  await sql.begin('ISOLATION LEVEL REPEATABLE READ READ ONLY', async (tx) => {
    for (const table of COPY_TABLES) {
      const file = `${table.replace('store.', '')}.copy.gz`;
      const counter = new Counter();
      // A query, not the table: partitioned tables (the intraday bars) copy only this way.
      const readable = await tx.unsafe(`COPY (SELECT * FROM ${table}) TO STDOUT`).readable();
      await pipeline(readable, counter, createGzip(), createWriteStream(join(tmp, file)));
      manifest.tables.push({
        table,
        file,
        rows: counter.lines,
        sha256: counter.hash.digest('hex'),
      });
    }
  });
  await writeFile(join(tmp, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  for (const t of manifest.tables) {
    const { size } = await stat(join(tmp, t.file));
    bytes += size;
  }
  await rename(tmp, out);
  return { path: out, format: 'copy', bytes };
}

/** Loads a `copy` export into an empty, migrated store database, checking every checksum. */
export async function importCopy(
  sql: Sql,
  dir: string,
): Promise<{ table: string; rows: number }[]> {
  const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')) as Manifest;
  if (manifest.format !== 'market-store-copy') throw new Error('Not a market store copy export');
  const have = await schemaVersion(sql);
  if (have !== manifest.schemaVersion) {
    throw new Error(`The export is schema ${manifest.schemaVersion}; this database is ${have}`);
  }
  const [busy] = await sql<{ n: string }[]>`SELECT count(*) AS n FROM store.store_version`;
  if (Number(busy?.n ?? 0) > 0) throw new Error('The target store is not empty');
  const out: { table: string; rows: number }[] = [];
  // The monthly partitions the export's bars may fall in (the migration makes 2020 to 2027).
  const created = manifest.createdAt.slice(0, 10);
  for (const table of PARTITIONED_TABLES)
    await ensurePartitions(sql, table, monthsBetween('2020-01-01', `${created.slice(0, 7)}-28`));
  await sql.begin(async (tx) => {
    for (const t of manifest.tables) {
      const counter = new Counter();
      const writable = await tx.unsafe(`COPY ${t.table} FROM STDIN`).writable();
      await pipeline(createReadStream(join(dir, t.file)), createGunzip(), counter, writable);
      if (counter.hash.digest('hex') !== t.sha256 || counter.lines !== t.rows) {
        throw new Error(`${t.file} does not match its manifest`);
      }
      out.push({ table: t.table, rows: t.rows });
    }
    // Serial ids continue after the restored rows.
    for (const [table, col] of [
      ['store.store_version', 'version'],
      ['store.instrument', 'instrument_id'],
      ['store.readjustment', 'readjustment_id'],
      ['store.option_contract', 'contract_id'],
    ] as const) {
      await tx.unsafe(
        `SELECT setval(pg_get_serial_sequence('${table}', '${col}'), coalesce((SELECT max(${col}) FROM ${table}), 0) + 1, false)`,
      );
    }
  });
  return out;
}

/** Removes a half-written export after a failure. */
export async function removePartial(path: string): Promise<void> {
  await rm(`${path}.partial`, { recursive: true, force: true });
}
