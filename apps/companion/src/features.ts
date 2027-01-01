import {
  factorCoverageReport,
  runPatternSnapshotPass,
  runSnapshotPass,
  schema,
  type Database,
  type PatternSnapshotResult,
  type SnapshotPassResult,
} from '@tm/db';
import { drizzle } from 'drizzle-orm/postgres-js';
import type postgres from 'postgres';
import type { CompanionClient } from './api';
import type { CloudData } from './cloud-data';
import { pushOnce } from './ml';

/**
 * The ML feature writer on the companion (ADR 0118, S2 step 3b): the cloud's
 * own snapshot job, run against the local store. The model registry is the
 * local mirror (ADR 0117); snapshots, labels and the availability report are
 * written locally; members, instruments, bars, filings and earnings are asked
 * of the cloud. A date the cloud already served is frozen in the mirror, so
 * the job never writes it here either: those dates arrive with the data move.
 */

export interface FeaturePassOptions {
  /** Chunks of prediction dates per pass (each loads every member's bars once). */
  maxChunks?: number;
  now?: () => Date;
  log?: (line: string) => void;
}

/** Postgres type ids whose serializers drizzle replaces: dates and times, then json and jsonb. */
const DATE_TYPES = [1082, 1083, 1114, 1115, 1182, 1184, 1185, 1231];
/** Of those, the arrays: timestamp[], date[], timestamptz[], numeric[] (N988). */
const ARRAY_TYPES = new Set([1115, 1182, 1185, 1231]);
const JSON_TYPES = [114, 3802];

/** One value as text for the connection: a Date as its ISO time. */
const dateText = (v: unknown): unknown => (v instanceof Date ? v.toISOString() : v);

/**
 * An array as a Postgres array literal, each element quoted, null as NULL. Drizzle's pass-through
 * left a JS array for postgres.js to write as text, which it cannot (run 31 to 43's "Received an
 * instance of Array", from featuresAt's `any(…::date[])`, N988).
 */
function arrayText(v: unknown): unknown {
  if (!Array.isArray(v)) return dateText(v);
  const item = (x: unknown): string => {
    if (x === null || x === undefined) return 'NULL';
    if (Array.isArray(x)) return arrayText(x) as string;
    const t = String(dateText(x));
    return `"${t.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  };
  return `{${v.map(item).join(',')}}`;
}

/**
 * Drizzle over the companion's own connection. Drizzle swaps the connection's date and json
 * serializers for ones that pass a value on untouched, as it writes its own values as text; every
 * other query on the same connection then failed when it was handed a Date, an object (N952,
 * N967) or an array (N988). So those two are written as text here, and drizzle's text passes as before. Reading is
 * drizzle's still: a timestamp comes back as text on this connection.
 */
export function localDatabase(sql: postgres.Sql): Database {
  const db = drizzle(sql, { schema }) as unknown as Database;
  const serializers = sql.options.serializers as Record<number, (value: unknown) => unknown>;
  for (const type of DATE_TYPES) serializers[type] = ARRAY_TYPES.has(type) ? arrayText : dateText;
  for (const type of JSON_TYPES)
    serializers[type] = (v) => (typeof v === 'object' ? JSON.stringify(v) : v);
  return db;
}

export async function runFeaturePass(
  sql: postgres.Sql,
  cloud: CloudData,
  options: FeaturePassOptions = {},
): Promise<SnapshotPassResult> {
  const db = localDatabase(sql);
  const log = options.log ?? (() => undefined);
  return runSnapshotPass({
    db,
    research: db,
    history: cloud.history(),
    fundamentals: cloud.filings,
    members: (universe) => cloud.members(universe),
    refs: (ids) => cloud.instrumentRefs(ids),
    events: (reads) => cloud.events(reads),
    prefetchBars: true,
    // The cloud answers through the person's own feeds; the id is not sent.
    userId: '',
    now: options.now ?? (() => new Date()),
    maxChunks: options.maxChunks ?? 1,
    logger: {
      info: (obj, msg) => log(`${msg} ${JSON.stringify(obj)}`),
      warn: (obj, msg) => log(`${msg} ${JSON.stringify(obj)}`),
    },
  });
}

/**
 * Pattern discovery's factor store on the companion (ADR 0119): the cloud's
 * own factor snapshot job against the local store, with members, instruments,
 * events, options signals, bars and filings asked of the cloud. Batches are
 * smaller than the cloud's: every bar comes down over the network.
 */
/**
 * Batches of 10 members per factors pass (N501). Every member needs a new day
 * after each close (about 1,570 members), so one batch every 10 minutes
 * (1,440 a day) never caught up.
 */
export const FACTOR_BATCHES_PER_PASS = 4;

export async function runFactorPass(
  sql: postgres.Sql,
  cloud: CloudData,
  options: FeaturePassOptions & {
    batchSize?: number;
    maxBatches?: number;
    /** Kept by the caller across passes, as the cloud's loop keeps it (N501). */
    attempts?: Map<string, string>;
  } = {},
): Promise<PatternSnapshotResult> {
  const db = localDatabase(sql);
  const log = options.log ?? (() => undefined);
  const found = await cloud.patternMembers();
  return runPatternSnapshotPass({
    db,
    research: db,
    history: cloud.history(),
    fundamentals: cloud.filings,
    members: async () => found.members,
    sessionMembers: async () => found.sessionMembers,
    refs: (ids) => cloud.instrumentRefs(ids),
    events: (reads) => cloud.events(reads),
    optionSignals: (ids, from) => cloud.optionSignals(ids, from),
    userId: '',
    now: options.now ?? (() => new Date()),
    from: found.from,
    batchSize: options.batchSize ?? 10,
    maxBatches: options.maxBatches ?? FACTOR_BATCHES_PER_PASS,
    ...(options.attempts ? { attempts: options.attempts } : {}),
    logger: {
      info: (obj, msg) => log(`${msg} ${JSON.stringify(obj)}`),
      warn: (obj, msg) => log(`${msg} ${JSON.stringify(obj)}`),
    },
  });
}

/**
 * Sends the local factor store's coverage report up (N499), at most once an
 * hour, so the cloud's Patterns page shows it without reading a factor store.
 * Returns whether it sent one.
 */
export async function pushCoverageReport(
  sql: postgres.Sql,
  client: CompanionClient,
  now: Date = new Date(),
): Promise<boolean> {
  const key = `coverage:${now.toISOString().slice(0, 13)}`;
  const [sent] = await sql`select 1 from companion.pushed where client_key = ${key}`;
  if (sent) return false;
  const report = await factorCoverageReport(localDatabase(sql));
  if (report.rows === 0) return false;
  await pushOnce(sql, client, 'factor_coverage_report', key, {
    madeAt: now.toISOString(),
    report,
  });
  return true;
}
