import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { assertDbName, connect, type ServerAddress, type Sql } from './db';
import { ORIGIN_TABLES, TABLE_CLASSES, TAGGED_TABLES } from './migrations';

/**
 * The deletion drill (ADR 0223 decision 4, addition A; Alpaca MSA §20(d)):
 * removes every row of one vendor — and every row derived from it, which
 * carries the same tag — then lists what is left, table by table, and names
 * the export folder whose copies a real deletion also wipes.
 *
 * By default it runs on a COPY of the store (a new database made from it as
 * a template), so the store itself is untouched; the copy is dropped after.
 * `live` deletes from the store itself and wipes the export folders' store
 * files: only with the caller's explicit flag (the CLI also asks for the
 * vendor's name typed back). The CLI's `--wipe-instance` then removes the
 * store's whole Postgres instance, WAL included (instance.ts).
 */

export interface DrillReport {
  database: string;
  live: boolean;
  vendor: string;
  /** Per table: rows before, the vendor's rows before, rows after. */
  tables: { table: string; class: string; before: number; vendorBefore: number; after: number }[];
  /**
   * Rows left per table and vendor (nothing of `vendor` should be left). Rows the cloud
   * delivered that hold another vendor's prices (recorded option chains) name it as `origin`.
   */
  remaining: { table: string; vendor: string; origin?: string; rows: number }[];
  batchesRemoved: number;
  /** Each export folder and the store exports in it (wiped when live). */
  exportFolders: { dir: string; files: string[] }[];
  exportsWiped: boolean;
  /** `compare` reports in the store's log folder: they quote a few vendor prices. */
  reportFiles: string[];
  copyDropped: boolean;
}

/** Store export files in an export folder (`export.ts` names them so). */
export const EXPORT_PREFIX = 'market_store-';

export async function exportFilesIn(
  dir: string | null,
  prefix: string = EXPORT_PREFIX,
): Promise<string[]> {
  if (!dir) return [];
  try {
    const names = await readdir(dir);
    return names.filter((n) => n.startsWith(prefix)).sort();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
}

/** A vendor's rows in a table: its own tag, or (cloud-delivered tables) its origin. */
const ofVendor = (table: string) =>
  ORIGIN_TABLES.has(table) ? '(vendor = $1 OR origin_vendor = $1)' : 'vendor = $1';

async function counts(sql: Sql, vendor: string) {
  const out = new Map<string, { total: number; vendor: number }>();
  for (const table of [...TAGGED_TABLES, 'store.fetch_batch']) {
    const [r] = await sql.unsafe<{ total: string; mine: string }[]>(
      `SELECT count(*) AS total, count(*) FILTER (WHERE ${ofVendor(table)}) AS mine FROM ${table}`,
      [vendor],
    );
    out.set(table, { total: Number(r?.total ?? 0), vendor: Number(r?.mine ?? 0) });
  }
  return out;
}

/** Deletes one vendor's rows in `sql`'s database, in one transaction. */
export async function deleteVendorRows(sql: Sql, vendor: string): Promise<number> {
  return sql.begin(async (tx) => {
    for (const table of TAGGED_TABLES) {
      await tx.unsafe(`DELETE FROM ${table} WHERE ${ofVendor(table)}`, [vendor]);
    }
    const r = await tx`DELETE FROM store.fetch_batch WHERE vendor = ${vendor}`;
    return r.count;
  });
}

export async function runDrill(
  server: ServerAddress,
  input: {
    database: string;
    vendor: string;
    live: boolean;
    /** Every export folder the store has used (`exportFolders(settings)`). */
    exportDirs: string[];
    /**
     * Folders that hold nothing but this vendor's files outside the database (N927: recorded
     * option quotes, 1-minute option bars not yet loaded): listed by the drill, emptied by a
     * live deletion.
     */
    vendorDirs?: string[];
    /** The store's log folder, whose `compare-*` reports a live deletion also wipes. */
    logDir?: string | null;
    keepCopy?: boolean;
    now?: () => Date;
  },
  log: (line: string) => void = () => {},
): Promise<DrillReport> {
  assertDbName(input.database);
  const stamp = (input.now ?? (() => new Date()))()
    .toISOString()
    .replace(/[-:T.Z]/g, '')
    .slice(0, 14);
  let target = input.database;
  if (!input.live) {
    target = `${input.database}_drill_${stamp}`.slice(0, 63);
    assertDbName(target);
    const admin = connect(server, 'postgres', 1);
    try {
      // A template copy needs no other session on the store: run the drill while the updater is
      // idle. The copy lives in the store's own instance, like the store.
      await admin.unsafe(`CREATE DATABASE ${target} TEMPLATE ${input.database}`);
    } finally {
      await admin.end();
    }
    log(`Copied ${input.database} to ${target} for the drill.`);
  }
  const sql = connect(server, target, 2);
  let report: DrillReport;
  try {
    const before = await counts(sql, input.vendor);
    const batchesRemoved = await deleteVendorRows(sql, input.vendor);
    const after = await counts(sql, input.vendor);
    const remaining: DrillReport['remaining'] = [];
    for (const table of [...TAGGED_TABLES, 'store.fetch_batch']) {
      if (ORIGIN_TABLES.has(table)) {
        const rows = await sql.unsafe<{ vendor: string; origin: string; n: string }[]>(
          `SELECT vendor, origin_vendor AS origin, count(*) AS n FROM ${table}
            GROUP BY vendor, origin_vendor ORDER BY vendor, origin_vendor`,
        );
        for (const r of rows)
          remaining.push({ table, vendor: r.vendor, origin: r.origin, rows: Number(r.n) });
        continue;
      }
      const rows = await sql.unsafe<{ vendor: string; n: string }[]>(
        `SELECT vendor, count(*) AS n FROM ${table} GROUP BY vendor ORDER BY vendor`,
      );
      for (const r of rows) remaining.push({ table, vendor: r.vendor, rows: Number(r.n) });
    }
    const folders: DrillReport['exportFolders'] = [];
    for (const dir of [...new Set(input.exportDirs)]) {
      folders.push({ dir, files: await exportFilesIn(dir) });
    }
    for (const dir of [...new Set(input.vendorDirs ?? [])]) {
      folders.push({ dir, files: await exportFilesIn(dir, '') });
    }
    const reports = await exportFilesIn(input.logDir ?? null, 'compare-');
    let wiped = false;
    if (input.live && input.logDir) {
      for (const f of reports) await rm(join(input.logDir, f), { force: true });
    }
    if (input.live) {
      for (const { dir, files } of folders) {
        for (const f of files) {
          const path = join(dir, f);
          const s = await stat(path);
          await rm(path, { recursive: s.isDirectory(), force: true });
        }
      }
      wiped = folders.length > 0;
    }
    report = {
      database: target,
      live: input.live,
      vendor: input.vendor,
      tables: [...before.entries()].map(([table, b]) => ({
        table,
        class: TABLE_CLASSES[table] ?? 'neither',
        before: b.total,
        vendorBefore: b.vendor,
        after: after.get(table)?.total ?? 0,
      })),
      remaining,
      batchesRemoved,
      exportFolders: folders,
      exportsWiped: wiped,
      reportFiles: reports,
      copyDropped: false,
    };
  } finally {
    await sql.end();
  }
  if (!input.live && !input.keepCopy) {
    const admin = connect(server, 'postgres', 1);
    try {
      await admin.unsafe(`DROP DATABASE ${target}`);
      report.copyDropped = true;
    } finally {
      await admin.end();
    }
  }
  return report;
}
