import { createHash } from 'node:crypto';
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { addDays, nyDate } from '@tm/domain';
import type postgres from 'postgres';
import { expectedLastDay } from './lab';
import { OUTLOOK_RECORD_TABLES, OUTLOOK_TABLES_ADDED_LATER, priorTradingDay } from './lab-outlook';
import { backupRefusal } from './ml-backup';

/**
 * Copies of the index outlook's daily record (spec reading 22; owner,
 * 2026-12-18). The record (frozen snapshots with their feature vectors, the
 * owner's calls, outcomes, scores, missed snapshots and the version log)
 * cannot be worked out again, unlike the feature store, so it is kept longer:
 *
 * - a copy of its own whenever it has changed, in a folder named by the New
 *   York day and time; a copy is written whole beside the others and never
 *   written over;
 * - the parts held in the local database are written out as files first (one
 *   line of JSON per row), with the fitted versions' files beside them, and
 *   the Phase 2 study files (spec reading 47; owner, 2026-12-19): every file
 *   under `model/` and `discovery/` (pre-commits, CV reports, ledgers, stage 2
 *   and 3, the walk-forward's result, daily rows and fitted models), which
 *   can never be run again, and the corrected inputs as a version (spec reading
 *   68) with the ledger of which inputs were in use. The file that says which are
 *   in use now (`inputs.json`) is left out: putting a copy back never switches the
 *   live runs, `ml-outlook inputs use` does;
 * - the newest copy of each of the last 30 days is kept, and the newest copy
 *   of every month for good;
 * - a copy more than one trading day older than the record is reported.
 *
 * Same place as the feature store's copy (ml-backup.ts), under
 * `index-outlook-record`, and the same refusal of cloud-synced folders
 * (ADR 0210): the record holds price-derived figures that stay on the owner's
 * own disks.
 */

export const OUTLOOK_BACKUP_FOLDER = 'index-outlook-record';
export const OUTLOOK_BACKUP_KEEP_DAYS = 30;
const MANIFEST = 'manifest.json';
const COPY_NAME = /^(\d{4}-\d{2}-\d{2})_(\d{6})$/;

export interface OutlookCopyManifest {
  madeAt: string;
  /** Rows and a SHA-256 of each table's file. */
  tables: Record<string, { rows: number; sha256: string }>;
  /** The fitted versions' files: name -> SHA-256. */
  versions: Record<string, string>;
  /** The Phase 2 study files under `model/` and `discovery/`: path -> SHA-256 and size. */
  results?: Record<string, { sha256: string; bytes: number }>;
}

const versionsDir = (home: string) => join(home, 'lab', 'ml', 'outlook', 'versions');
const outlookDir = (home: string) => join(home, 'lab', 'ml', 'outlook');
/** Folders of the Phase 2 study files and of the corrected inputs, kept whole in every copy (readings 47 and 68). */
export const OUTLOOK_RESULT_FOLDERS = ['model', 'discovery', 'preclose', 'corrected-1'] as const;
/** Which inputs the live runs read, and since when (reading 68). */
export const OUTLOOK_INPUTS_LEDGER = 'inputs_ledger.jsonl';
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

const nyClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

/** A copy's folder name: the New York day and time it was made. */
export const copyName = (now: Date) => `${nyDate(now)}_${nyClock.format(now).replace(/:/g, '')}`;

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

async function versionFiles(home: string): Promise<string[]> {
  const names = await readdir(versionsDir(home)).catch(() => [] as string[]);
  return names.filter((n) => !n.startsWith('.')).sort();
}

/** The study files as paths relative to the outlook folder, with their sizes; temporary files left out. */
async function resultFiles(home: string): Promise<{ path: string; bytes: number }[]> {
  const out: { path: string; bytes: number }[] = [];
  const walk = async (rel: string): Promise<void> => {
    const names = await readdir(join(outlookDir(home), rel)).catch(() => [] as string[]);
    for (const name of names.sort()) {
      if (name.startsWith('.')) continue;
      const path = `${rel}/${name}`;
      const info = await stat(join(outlookDir(home), path));
      if (info.isDirectory()) await walk(path);
      else out.push({ path, bytes: info.size });
    }
  };
  for (const folder of OUTLOOK_RESULT_FOLDERS) await walk(folder);
  const ledger = await stat(join(outlookDir(home), OUTLOOK_INPUTS_LEDGER)).catch(() => null);
  if (ledger) out.push({ path: OUTLOOK_INPUTS_LEDGER, bytes: ledger.size });
  return out;
}

/** Writes the record into `dest` (which must not exist) and returns what it wrote. */
export async function exportOutlookRecord(
  sql: postgres.Sql,
  home: string,
  dest: string,
  now: Date,
): Promise<OutlookCopyManifest> {
  await mkdir(join(dest, 'tables'), { recursive: true });
  const manifest: OutlookCopyManifest = { madeAt: now.toISOString(), tables: {}, versions: {} };
  // One reading of all tables, so a row written meanwhile is in every table's file or in none.
  await sql.begin('isolation level repeatable read read only', async (tx) => {
    for (const table of OUTLOOK_RECORD_TABLES) {
      const rows = await tx.unsafe<{ line: string }[]>(
        `select to_jsonb(t)::text as line from lab.${table} t order by to_jsonb(t)::text`,
      );
      const text = rows.map((r) => `${r.line}\n`).join('');
      await writeFile(join(dest, 'tables', `${table}.jsonl`), text);
      manifest.tables[table] = { rows: rows.length, sha256: sha(text) };
    }
  });
  const files = await versionFiles(home);
  if (files.length) await mkdir(join(dest, 'versions'), { recursive: true });
  for (const name of files) {
    const data = await readFile(join(versionsDir(home), name));
    await writeFile(join(dest, 'versions', name), data);
    manifest.versions[name] = sha(data);
  }
  const results = await resultFiles(home);
  const copied: Record<string, { sha256: string; bytes: number }> = {};
  for (const { path } of results) {
    const data = await readFile(join(outlookDir(home), path));
    await mkdir(join(dest, 'results', path, '..'), { recursive: true });
    await writeFile(join(dest, 'results', path), data);
    copied[path] = { sha256: sha(data), bytes: data.length };
  }
  if (results.length) manifest.results = copied;
  await writeFile(join(dest, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/** What a copy holds, without the time it was made: two copies of the same record agree on it. */
const fingerprint = (m: OutlookCopyManifest) =>
  sha(
    JSON.stringify([
      OUTLOOK_RECORD_TABLES.map((t) => m.tables[t]?.sha256 ?? ''),
      m.versions,
      m.results ?? {},
    ]),
  );

export const recordRows = (m: OutlookCopyManifest) =>
  Object.values(m.tables).reduce((n, t) => n + t.rows, 0);

/** The copies in a backup folder, oldest first. */
export async function outlookCopies(target: string): Promise<string[]> {
  const names = await readdir(join(target, OUTLOOK_BACKUP_FOLDER)).catch(() => [] as string[]);
  return names.filter((n) => COPY_NAME.test(n)).sort();
}

async function readManifest(dir: string): Promise<OutlookCopyManifest | null> {
  try {
    return JSON.parse(await readFile(join(dir, MANIFEST), 'utf8')) as OutlookCopyManifest;
  } catch {
    return null;
  }
}

/**
 * Which copies may go (reading 22): of each day only the newest stays; of those, every one
 * from the last 30 days stays, and of older ones the newest of each month. `today` is a New
 * York day. Names that are not copies are never listed.
 */
export function copiesToPrune(names: readonly string[], today: string): string[] {
  const copies = names.filter((n) => COPY_NAME.test(n)).sort();
  const newestOfDay = new Map<string, string>();
  for (const n of copies) newestOfDay.set(n.slice(0, 10), n);
  const newestOfMonth = new Map<string, string>();
  for (const n of newestOfDay.values()) newestOfMonth.set(n.slice(0, 7), n);
  const from = addDays(today, -OUTLOOK_BACKUP_KEEP_DAYS);
  const keep = new Set(
    [...newestOfDay.entries()]
      .filter(([day, n]) => day > from || newestOfMonth.get(day.slice(0, 7)) === n)
      .map(([, n]) => n),
  );
  return copies.filter((n) => !keep.has(n));
}

async function sameSize(
  sql: postgres.Sql,
  home: string,
  manifest: OutlookCopyManifest,
): Promise<boolean> {
  for (const table of OUTLOOK_RECORD_TABLES) {
    const [r] = await sql.unsafe<{ n: number }[]>(`select count(*)::int as n from lab.${table}`);
    if ((r?.n ?? 0) !== (manifest.tables[table]?.rows ?? -1)) return false;
  }
  const files = await versionFiles(home);
  if (files.join('\n') !== Object.keys(manifest.versions).sort().join('\n')) return false;
  // A ledger only grows, so names and sizes tell whether a study file changed.
  const results = await resultFiles(home);
  const held = manifest.results ?? {};
  return (
    results.length === Object.keys(held).length &&
    results.every((r) => held[r.path]?.bytes === r.bytes)
  );
}

export interface OutlookBackupResult {
  status: 'copied' | 'unchanged' | 'empty' | 'skipped' | 'refused' | 'failed';
  note: string;
  dir?: string;
  copy?: string;
  rows?: number;
  pruned?: string[];
}

/** Copies the record into `dir` when it differs from the newest copy there, then prunes. */
export async function backupOutlookRecord(
  sql: postgres.Sql,
  home: string,
  dir: string,
  now: () => Date = () => new Date(),
): Promise<OutlookBackupResult> {
  const refused = backupRefusal(dir);
  if (refused) return { status: 'refused', note: refused };
  const target = resolve(dir.replace(/^~(?=$|\/)/, homedir()));
  const isFolder = await stat(target).then(
    (s) => s.isDirectory(),
    () => false,
  );
  if (!isFolder) {
    return {
      status: 'skipped',
      note: `${target} is not there (drive not plugged in?)`,
      dir: target,
    };
  }
  const base = join(target, OUTLOOK_BACKUP_FOLDER);
  const made = now();
  // The quick look, every few minutes: the record only grows, so the same row counts and
  // version files as the newest copy mean nothing has changed and nothing is written.
  const before = (await outlookCopies(target)).at(-1);
  const held = before ? await readManifest(join(base, before)) : null;
  if (before && held && (await sameSize(sql, home, held))) {
    return {
      status: 'unchanged',
      note: `no change since ${before}`,
      dir: target,
      copy: before,
      rows: recordRows(held),
    };
  }
  const scratch = join(base, `.new-${process.pid}-${made.getTime()}`);
  try {
    await mkdir(base, { recursive: true });
    // Leftovers of a copy cut short are not copies and are cleared away.
    for (const n of await readdir(base)) {
      if (n.startsWith('.new-')) await rm(join(base, n), { recursive: true, force: true });
    }
    const manifest = await exportOutlookRecord(sql, home, scratch, made);
    const rows = recordRows(manifest);
    if (
      rows === 0 &&
      Object.keys(manifest.versions).length === 0 &&
      Object.keys(manifest.results ?? {}).length === 0
    ) {
      await rm(scratch, { recursive: true, force: true });
      return { status: 'empty', note: 'the record is still empty', dir: target };
    }
    const copies = await outlookCopies(target);
    const newest = copies.at(-1);
    const last = newest ? await readManifest(join(base, newest)) : null;
    if (newest && last && fingerprint(last) === fingerprint(manifest)) {
      await rm(scratch, { recursive: true, force: true });
      return {
        status: 'unchanged',
        note: `no change since ${newest}`,
        dir: target,
        copy: newest,
        rows,
      };
    }
    // A copy is never written over: a name already there (two copies within one second) waits.
    let name = copyName(made);
    for (let i = 1; await exists(join(base, name)); i += 1) {
      name = copyName(new Date(made.getTime() + i * 1_000));
    }
    await rename(scratch, join(base, name));
    const pruned = copiesToPrune([...copies, name], nyDate(made));
    for (const n of pruned) await rm(join(base, n), { recursive: true, force: true });
    return {
      status: 'copied',
      note: `index outlook record copied to ${join(base, name)} (${rows} rows)`,
      dir: target,
      copy: name,
      rows,
      pruned,
    };
  } catch (error) {
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
    return {
      status: 'failed',
      note: `copy failed: ${error instanceof Error ? error.message : String(error)}`,
      dir: target,
    };
  }
}

export interface OutlookBackupState {
  copies: number;
  newest?: string;
  /** Rows in the record now and in the newest copy. */
  rows: number;
  copiedRows?: number;
  /** Set when the newest copy is more than one trading day older than the record's last change. */
  warning?: string;
}

/**
 * How the copies stand against the record. A copy is too old when the record has rows
 * the copy lacks and the copy was made before the session before the last finished one.
 */
export async function outlookBackupState(
  sql: postgres.Sql,
  dir: string | undefined,
  now: Date,
): Promise<OutlookBackupState> {
  let rows = 0;
  for (const table of OUTLOOK_RECORD_TABLES) {
    const [r] = await sql.unsafe<{ n: number }[]>(`select count(*)::int as n from lab.${table}`);
    rows += r?.n ?? 0;
  }
  if (!dir) {
    return {
      copies: 0,
      rows,
      ...(rows
        ? {
            warning:
              'The index outlook record has no backup: no backup folder is set (`tm-companion ml-backup <folder>`).',
          }
        : {}),
    };
  }
  const target = resolve(dir.replace(/^~(?=$|\/)/, homedir()));
  const copies = await outlookCopies(target);
  const newest = copies.at(-1);
  const manifest = newest ? await readManifest(join(target, OUTLOOK_BACKUP_FOLDER, newest)) : null;
  const copiedRows = manifest ? recordRows(manifest) : undefined;
  const state: OutlookBackupState = {
    copies: copies.length,
    rows,
    ...(newest ? { newest } : {}),
    ...(copiedRows === undefined ? {} : { copiedRows }),
  };
  if (!rows) return state;
  if (!newest) {
    return { ...state, warning: `The index outlook record has no copy in ${target} yet.` };
  }
  const oldest = priorTradingDay(expectedLastDay(now));
  if (newest.slice(0, 10) < oldest && (copiedRows ?? 0) < rows) {
    return {
      ...state,
      warning: `The newest copy of the index outlook record is from ${newest.slice(0, 10)}, more than one trading day old, and the record has grown since (${copiedRows ?? 0} of ${rows} rows copied). Is the backup drive plugged in?`,
    };
  }
  return state;
}

export interface OutlookRestoreResult {
  status: 'restored' | 'refused';
  note: string;
  /** Rows added per table (rows already there are left as they are). */
  added?: Record<string, number>;
  versions?: number;
  /** Study files put back (files already there are left as they are). */
  results?: number;
}

/**
 * Puts a copy back: rows the record lacks are added, rows it has are left alone (the record
 * is append-only, so nothing is changed or removed), and version files that are missing
 * are copied in. The copy's files are checked against its manifest first.
 */
export async function restoreOutlookRecord(
  sql: postgres.Sql,
  home: string,
  copyDir: string,
): Promise<OutlookRestoreResult> {
  const manifest = await readManifest(copyDir);
  if (!manifest) return { status: 'refused', note: `${copyDir} holds no ${MANIFEST}` };
  const texts = new Map<string, string>();
  for (const table of OUTLOOK_RECORD_TABLES) {
    const entry = manifest.tables[table];
    if (!entry && OUTLOOK_TABLES_ADDED_LATER.has(table)) {
      // A copy made before this table existed: nothing of it to put back.
      texts.set(table, '');
      continue;
    }
    if (!entry) return { status: 'refused', note: `the copy lists no ${table}` };
    const text = await readFile(join(copyDir, 'tables', `${table}.jsonl`), 'utf8').catch(
      () => null,
    );
    if (text === null || sha(text) !== entry.sha256) {
      return { status: 'refused', note: `${table}.jsonl does not match the copy's manifest` };
    }
    texts.set(table, text);
  }
  for (const [name, hash] of Object.entries(manifest.versions)) {
    const data = await readFile(join(copyDir, 'versions', name)).catch(() => null);
    if (!data || sha(data) !== hash) {
      return { status: 'refused', note: `versions/${name} does not match the copy's manifest` };
    }
  }
  for (const [path, entry] of Object.entries(manifest.results ?? {})) {
    const data = await readFile(join(copyDir, 'results', path)).catch(() => null);
    if (!data || sha(data) !== entry.sha256) {
      return { status: 'refused', note: `results/${path} does not match the copy's manifest` };
    }
  }
  const added: Record<string, number> = {};
  await sql.begin(async (tx) => {
    for (const table of OUTLOOK_RECORD_TABLES) {
      const lines = (texts.get(table) ?? '').split('\n').filter(Boolean);
      added[table] = 0;
      for (let i = 0; i < lines.length; i += 500) {
        const rows = await tx.unsafe(
          `insert into lab.${table}
           select * from jsonb_populate_recordset(null::lab.${table}, $1::text::jsonb)
           on conflict do nothing returning 1`,
          [`[${lines.slice(i, i + 500).join(',')}]`],
        );
        added[table] += rows.length;
      }
    }
  });
  let versions = 0;
  for (const name of Object.keys(manifest.versions)) {
    const to = join(versionsDir(home), name);
    if (await exists(to)) continue;
    await mkdir(versionsDir(home), { recursive: true });
    await cp(join(copyDir, 'versions', name), to);
    versions += 1;
  }
  let results = 0;
  for (const path of Object.keys(manifest.results ?? {})) {
    const to = join(outlookDir(home), path);
    if (await exists(to)) continue;
    await mkdir(join(to, '..'), { recursive: true });
    await cp(join(copyDir, 'results', path), to);
    results += 1;
  }
  const total = Object.values(added).reduce((a, b) => a + b, 0);
  return {
    status: 'restored',
    note: `${total} rows, ${versions} version files and ${results} study files added from ${copyDir}`,
    added,
    versions,
    results,
  };
}
