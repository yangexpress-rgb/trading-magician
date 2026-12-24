import { execFile } from 'node:child_process';
import { addDays, nyClock, nyDate } from '@tm/domain';
import type { UniverseSource } from './cloud';
import { lastTradingDayOnOrBefore, refreshCoverage } from './coverage';
import { closeVersion, openVersion, type Sql } from './db';
import {
  ingestAuctions,
  ingestCorporateActions,
  ingestDailyBars,
  ingestListings,
  recomputeFactors,
} from './ingest';
import { scopeInstruments, syncUniverse } from './universe';
import type { MarketDataVendor } from './vendor';

/**
 * The backfill and the nightly update (ADR 0223, P1). Both are idempotent:
 * a vendor row already held is rewritten only when the vendor's numbers
 * changed (and counted as changed), so a stopped run is simply run again.
 * Only one of them runs at a time (a session advisory lock).
 */

const RUN_LOCK = 822_301;
/** Sessions re-read every night, for the vendor's late corrections. */
export const REFETCH_DAYS = 7;
/** Corporate actions re-read every night: recent ones, and announced ones ahead. */
export const ACTIONS_BACK_DAYS = 30;
/** An instrument whose newest bar is older than this has stopped trading. */
export const STALE_DAYS = 31;
export const ACTIONS_AHEAD_DAYS = 90;

export interface RunContext {
  sql: Sql;
  vendor: MarketDataVendor;
  universe: UniverseSource | null;
  now: () => Date;
  log: (line: string) => void;
  scopeFrom: string;
  commit: string | null;
}

/** The checkout's commit, for the store version's record. */
export function gitCommit(cwd: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', ['rev-parse', '--short=8', 'HEAD'], { cwd, timeout: 10_000 }, (e, out) =>
      resolve(e ? null : out.trim() || null),
    );
  });
}

/**
 * The newest day whose daily bar is final: today once the evening has
 * started (20:00 New York), else the session before.
 */
/** New York wall clock as HH:MM, midnight as 00:00 (some ICU builds say 24:00). */
export function nyHHMM(now: Date): string {
  const c = nyClock(now).padStart(5, '0');
  return c.startsWith('24') ? `00${c.slice(2)}` : c;
}

export function lastFinalDay(now: Date): string {
  const today = nyDate(now);
  const clock = nyHHMM(now);
  const day = clock >= '20:00' ? today : addDays(today, -1);
  return lastTradingDayOnOrBefore(day);
}

async function withRunLock<T>(sql: Sql, fn: () => Promise<T>): Promise<T> {
  const reserved = await sql.reserve();
  try {
    const [r] = await reserved<{ ok: boolean }[]>`SELECT pg_try_advisory_lock(${RUN_LOCK}) AS ok`;
    if (!r?.ok) throw new Error('Another backfill or update is running on this store.');
    try {
      return await fn();
    } finally {
      await reserved`SELECT pg_advisory_unlock(${RUN_LOCK})`;
    }
  } finally {
    reserved.release();
  }
}

export interface BackfillInput {
  from?: string;
  to?: string;
  symbols?: string[];
  withAppStocks?: boolean;
}

export async function backfillDaily(ctx: RunContext, input: BackfillInput = {}) {
  return withRunLock(ctx.sql, async () => {
    const from = input.from ?? ctx.scopeFrom;
    const to = input.to ?? lastFinalDay(ctx.now());
    const today = nyDate(ctx.now());
    const version = await openVersion(
      ctx.sql,
      'backfill',
      { from, to, symbols: input.symbols ?? 'scope' },
      ctx.commit,
    );
    ctx.log(`Backfill ${from} to ${to}, store version ${version}.`);
    try {
      if (!input.symbols?.length && ctx.universe) {
        const u = await syncUniverse(ctx.sql, ctx.universe, {
          version,
          today,
          scopeFrom: ctx.scopeFrom,
          withAppStocks: !!input.withAppStocks,
        });
        ctx.log(`Universe: ${u.instruments} instruments (${u.added} new), ${u.periods} periods.`);
      }
      const instruments = await scopeInstruments(ctx.sql, input.symbols);
      if (instruments.length === 0)
        throw new Error('No instruments in scope: sync the universe first.');
      await ingestListings(ctx.sql, ctx.vendor, instruments, version, ctx.log).catch((e: unknown) =>
        ctx.log(`Listings were not read (${e instanceof Error ? e.message : String(e)}).`),
      );
      const bars = await ingestDailyBars(
        ctx.sql,
        ctx.vendor,
        instruments,
        { from, to },
        version,
        ctx.log,
      );
      const auctions = await ingestAuctions(
        ctx.sql,
        ctx.vendor,
        instruments,
        { from, to },
        version,
        ctx.log,
      );
      const actions = await ingestCorporateActions(
        ctx.sql,
        ctx.vendor,
        await symbolsWithHistory(
          ctx.sql,
          instruments.map((i) => i.instrumentId),
        ),
        { from, to: addDays(today, ACTIONS_AHEAD_DAYS) },
        version,
        ctx.log,
      );
      const factors = await recomputeFactors(
        ctx.sql,
        { version, vendor: ctx.vendor.vendor, feed: ctx.vendor.feed, asOf: today },
        ctx.log,
      );
      const coverage = await refreshCoverage(ctx.sql, {
        version,
        vendor: ctx.vendor.vendor,
        feed: ctx.vendor.feed,
        scopeFrom: ctx.scopeFrom,
        through: to,
      });
      const detail = {
        bars,
        auctions,
        actions: { requests: actions.requests, rows: actions.actions },
        factors,
        coverage,
      };
      await closeVersion(ctx.sql, version, 'done', detail);
      ctx.log(
        `Backfill done: ${bars.inserted} bars new, ${bars.changed} changed; ${coverage.misses} misses, ` +
          `${coverage.withGaps} with gaps.`,
      );
      return { version, ...detail };
    } catch (e) {
      await closeVersion(ctx.sql, version, 'failed', {
        error: e instanceof Error ? e.message : String(e),
      }).catch(() => {});
      throw e;
    }
  });
}

async function symbolsWithHistory(sql: Sql, ids: readonly number[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const rows = await sql<{ symbol: string }[]>`
    SELECT symbol FROM store.instrument WHERE instrument_id IN ${sql(ids as number[])}
    UNION SELECT symbol FROM store.symbol_history WHERE instrument_id IN ${sql(ids as number[])}
    ORDER BY symbol`;
  return rows.map((r) => r.symbol);
}

export async function updateNightly(ctx: RunContext, input: { withAppStocks?: boolean } = {}) {
  return withRunLock(ctx.sql, async () => {
    const today = nyDate(ctx.now());
    const to = lastFinalDay(ctx.now());
    const version = await openVersion(ctx.sql, 'update', { to }, ctx.commit);
    ctx.log(`Nightly update through ${to}, store version ${version}.`);
    try {
      if (ctx.universe) {
        try {
          const u = await syncUniverse(ctx.sql, ctx.universe, {
            version,
            today,
            scopeFrom: ctx.scopeFrom,
            withAppStocks: !!input.withAppStocks,
          });
          ctx.log(`Universe: ${u.instruments} instruments (${u.added} new, ${u.renamed} renamed).`);
        } catch (e) {
          ctx.log(
            `The universe was not refreshed (${e instanceof Error ? e.message : String(e)}); ` +
              'yesterday’s list is used.',
          );
        }
      }
      const all = await scopeInstruments(ctx.sql);
      await ingestListings(ctx.sql, ctx.vendor, all, version, ctx.log).catch((e: unknown) =>
        ctx.log(`Listings were not read (${e instanceof Error ? e.message : String(e)}).`),
      );
      const held = new Map(
        (
          await ctx.sql<{ id: string; last: string }[]>`
            SELECT instrument_id AS id, max(day)::text AS last FROM store.bar_1d_raw GROUP BY instrument_id`
        ).map((r) => [Number(r.id), r.last]),
      );
      const fresh = all.filter((i) => !held.has(i.instrumentId));
      const known = all.filter((i) => held.has(i.instrumentId));
      // New in scope: their whole history.
      if (fresh.length) {
        ctx.log(
          `${fresh.length} instruments are new in scope; reading them from ${ctx.scopeFrom}.`,
        );
        await ingestDailyBars(
          ctx.sql,
          ctx.vendor,
          fresh,
          { from: ctx.scopeFrom, to },
          version,
          ctx.log,
        );
        await ingestAuctions(
          ctx.sql,
          ctx.vendor,
          fresh,
          { from: ctx.scopeFrom, to },
          version,
          ctx.log,
        );
        await ingestCorporateActions(
          ctx.sql,
          ctx.vendor,
          await symbolsWithHistory(
            ctx.sql,
            fresh.map((i) => i.instrumentId),
          ),
          { from: ctx.scopeFrom, to: addDays(today, ACTIONS_AHEAD_DAYS) },
          version,
          ctx.log,
        );
      }
      // Held: from the oldest recent last day (less a week for corrections) to the last final
      // day. Instruments that stopped trading over a month ago (delisted) do not pull it back;
      // they are asked for the same days and simply answer nothing.
      const recent = [...held.values()].filter((d) => d >= addDays(to, -STALE_DAYS)).sort();
      const from = addDays(recent[0] && recent[0] < to ? recent[0] : to, -REFETCH_DAYS);
      const bars = known.length
        ? await ingestDailyBars(ctx.sql, ctx.vendor, known, { from, to }, version, ctx.log)
        : null;
      const auctions = known.length
        ? await ingestAuctions(ctx.sql, ctx.vendor, known, { from, to }, version, ctx.log)
        : null;
      const actions = known.length
        ? await ingestCorporateActions(
            ctx.sql,
            ctx.vendor,
            await symbolsWithHistory(
              ctx.sql,
              known.map((i) => i.instrumentId),
            ),
            { from: addDays(today, -ACTIONS_BACK_DAYS), to: addDays(today, ACTIONS_AHEAD_DAYS) },
            version,
            ctx.log,
          )
        : null;
      // Every instrument, every night: a pending ex-date that has arrived changes the set too.
      const factors = await recomputeFactors(
        ctx.sql,
        { version, vendor: ctx.vendor.vendor, feed: ctx.vendor.feed, asOf: today },
        ctx.log,
      );
      const coverage = await refreshCoverage(ctx.sql, {
        version,
        vendor: ctx.vendor.vendor,
        feed: ctx.vendor.feed,
        scopeFrom: ctx.scopeFrom,
        through: to,
      });
      const detail = {
        fresh: fresh.length,
        bars,
        auctions,
        actions: actions && { requests: actions.requests, rows: actions.actions },
        factors,
        coverage,
      };
      await closeVersion(ctx.sql, version, 'done', detail);
      ctx.log(
        `Update done: ${bars?.inserted ?? 0} bars new, ${bars?.changed ?? 0} changed, ` +
          `${factors.readjusted} re-adjusted, ${coverage.misses} misses.`,
      );
      return { version, ...detail };
    } catch (e) {
      await closeVersion(ctx.sql, version, 'failed', {
        error: e instanceof Error ? e.message : String(e),
      }).catch(() => {});
      throw e;
    }
  });
}

/** The nightly run's window: from 22:00 New York until 08:00 the next morning. */
export const NIGHT_FROM = '22:00';
export const NIGHT_TO = '08:00';
/** Failed tries a night before the LaunchAgent stops trying until the next. */
export const NIGHT_TRIES = 3;

/** The New York date a night belongs to (the evening it started), or null outside the night. */
export function nightOf(now: Date): string | null {
  const clock = nyHHMM(now);
  if (clock >= NIGHT_FROM) return nyDate(now);
  if (clock < NIGHT_TO) return addDays(nyDate(now), -1);
  return null;
}

/**
 * Whether the LaunchAgent's tick should run the update now: inside the night,
 * with no finished update this night and fewer than NIGHT_TRIES failures.
 * The tick fires every 30 minutes whatever the Mac's own time zone is.
 */
export async function nightlyDue(sql: Sql, now: Date): Promise<{ due: boolean; why: string }> {
  const night = nightOf(now);
  if (!night) return { due: false, why: 'outside the night (22:00 to 08:00 New York)' };
  const rows = await sql<{ status: string; started_at: Date }[]>`
    SELECT status, started_at FROM store.store_version
    WHERE kind = 'update' AND started_at > now() - interval '20 hours'`;
  const tonight = rows.filter((r) => nightOf(r.started_at) === night);
  if (tonight.some((r) => r.status === 'done'))
    return { due: false, why: 'tonight’s update is done' };
  if (tonight.some((r) => r.status === 'running'))
    return { due: false, why: 'an update is running' };
  const failed = tonight.filter((r) => r.status === 'failed').length;
  if (failed >= NIGHT_TRIES) return { due: false, why: `${failed} failed tries tonight` };
  return { due: true, why: failed ? `retry ${failed + 1}` : 'first try tonight' };
}
