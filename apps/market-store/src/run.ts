import { execFile } from 'node:child_process';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  addDays,
  inNightWindow,
  nyDate,
  readStudioTiming,
  STORE_BUSY_TEXT,
  TOLERANCES,
  tolerancesText,
  type MarketStoreActivity,
  type MarketStorePriceCheck,
  type MarketStorePriceCount,
} from '@tm/domain';
import type { ChainMirrorSource, CoverageSink, IndexMirrorSource, UniverseSource } from './cloud';
import { indexDays, MEMBERS_FROM, membersReport } from './index-days';
import {
  FALSE_PRICE_DAYS,
  falsePrices,
  falsePricesReport,
  falsePricesText,
  type FalsePrices,
} from './false-prices';
import {
  checkDaily,
  gateOf,
  mismatchText,
  nightlyPriceCheck,
  openBars,
  seriesText,
  withinBars,
  exactText,
  type SeriesResult,
} from './compare-wide';
import { lastFinalDay, nyHHMM, refreshCoverage, refreshIntradayCoverage } from './coverage';
import { closeVersion, openVersion, type Sql } from './db';
import { feedDay } from './factors';
import {
  adoptFormerTickers,
  ingestAuctions,
  ingestCorporateActions,
  ingestDailyBars,
  ingestListings,
  keptText,
  recomputeFactors,
  lineageRow,
} from './ingest';
import {
  ingestIntraday,
  intradayThrough,
  MINUTE_FROM,
  type IntradayCounts,
  type IntradaySeries,
} from './intraday';
import { indicesBehind, pullIndexHistories } from './index-history';
import { checkChainMirror, lastWholeCheck, pullChainMirror } from './mirror';
import type { StoreReadOptions } from './read';
import {
  coveragePush,
  lastPriceCheck,
  NIGHT_OPTIONS,
  recentWithin,
  type StoredPriceCheck,
} from './report';
import {
  ingestOptionBars,
  listAll,
  optionThrough,
  storeOptionUnderlyings,
  type OptionBarSeries,
} from './options-store';
import { unsettledGaps } from './ticker-gaps';
import { scopeInstruments, syncUniverse, type ScopeInstrument } from './universe';
import type { IntradayVendor, MarketDataVendor, OptionsVendor } from './vendor';

/**
 * The backfill and the nightly update (ADR 0223, P1). Both are idempotent:
 * a vendor row already held is rewritten only when the vendor's numbers
 * changed (and counted as changed), so a stopped run is simply run again.
 * Only one of them runs at a time (a session advisory lock).
 */

export { lastFinalDay, nyHHMM } from './coverage';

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
  /** N818: the intraday and options side of the vendor (the Alpaca adapter is all three). */
  intraday?: IntradayVendor;
  options?: OptionsVendor;
  /** N818: the cloud's recorded option chains (core_mirror through the companion's fetch). */
  chains?: ChainMirrorSource | null;
  /** N834: the indices' daily histories, from the cloud the same way. */
  indices?: IndexMirrorSource | null;
  /** N835: returns outside an outlook window, waits inside one (the copies from Railway). */
  quiet?: () => Promise<void>;
  /** N835: where the coverage summary goes after an update or a daily backfill. */
  coverage?: CoverageSink | null;
  /** N849: how the store's bars are served, so the price check reads what a back test reads. */
  read?: StoreReadOptions;
  /** First day of 1-minute bars (default 2016-01-04). */
  minuteFrom?: string;
  /** Units fetched side by side in the intraday and options passes (default 1). */
  concurrency?: number;
}

/** How often the chain mirror is counted against Railway's, day by day (N991). */
export const CHAIN_CHECK_EVERY_DAYS = 7;

/** The checkout's commit, for the store version's record. */
export function gitCommit(cwd: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', ['rev-parse', '--short=8', 'HEAD'], { cwd, timeout: 10_000 }, (e, out) =>
      resolve(e ? null : out.trim() || null),
    );
  });
}

/**
 * Runs `fn` as the store's only writer; `waitMs` waits that long for another to finish.
 * `worthWaiting`, asked when that time is up, may keep it waiting, to `longestMs` at most (N868).
 */
export async function withRunLock<T>(
  sql: Sql,
  fn: () => Promise<T>,
  waitMs = 0,
  longer?: { worthWaiting: () => Promise<boolean>; longestMs: number },
): Promise<T> {
  const reserved = await sql.reserve();
  try {
    const from = Date.now();
    for (;;) {
      const [r] = await reserved<{ ok: boolean }[]>`
        SELECT pg_try_advisory_lock(${RUN_LOCK}) AS ok`;
      if (r?.ok) break;
      const waited = Date.now() - from;
      if (
        waited >= waitMs &&
        !(longer && waited < longer.longestMs && (await longer.worthWaiting()))
      )
        throw new Error(`${STORE_BUSY_TEXT}. Start it again when that has ended.`);
      await new Promise((resolve) => setTimeout(resolve, Math.min(1_000, waitMs)));
    }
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
}

export async function backfillDaily(ctx: RunContext, input: BackfillInput = {}) {
  return withRunLock(ctx.sql, async () => {
    const from = input.from ?? ctx.scopeFrom;
    const to = input.to ?? lastFinalDay(ctx.now());
    const today = nyDate(ctx.now());
    const actionsTo = feedDay(ctx.now());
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
      const adjusted = await ingestAdjusted(ctx, instruments, { from, to }, version);
      const auctions = await ingestAuctions(
        ctx.sql,
        ctx.vendor,
        instruments,
        { from, to },
        version,
        ctx.log,
      );
      const actions = await ingestActions(
        ctx,
        instruments,
        { from, to: addDays(today, ACTIONS_AHEAD_DAYS) },
        version,
      );
      const factors = await recomputeFactors(
        ctx.sql,
        { version, vendor: ctx.vendor.vendor, feed: ctx.vendor.feed, asOf: actionsTo },
        ctx.log,
      );
      const { check, daily } = await everyStock(ctx);
      const prices = await recheckedPrices(ctx, daily, { actionsTo, to });
      const coverage = await refreshCoverage(ctx.sql, {
        version,
        vendor: ctx.vendor.vendor,
        feed: ctx.vendor.feed,
        scopeFrom: ctx.scopeFrom,
        through: to,
        ...(input.symbols?.length ? { instrumentIds: instruments.map((i) => i.instrumentId) } : {}),
      });
      const detail = {
        bars,
        adjusted,
        auctions,
        actions: { requests: actions.requests, rows: actions.actions },
        factors,
        check,
        coverage,
        ...(prices ? { prices } : {}),
      };
      await closeVersion(ctx.sql, version, 'done', detail);
      ctx.log(
        `Backfill done: ${bars.inserted} bars new, ${bars.changed} changed; ${coverage.misses} misses, ` +
          `${coverage.withGaps} with gaps.`,
      );
      await publishCoverage(ctx);
      return { version, ...detail };
    } catch (e) {
      await closeVersion(ctx.sql, version, 'failed', {
        error: e instanceof Error ? e.message : String(e),
      }).catch(() => {});
      throw e;
    }
  });
}

/**
 * What the full daily check found: the bars compared, the stocks with a difference beyond T1's
 * tolerance, and whether the check passes (N884): a command stops only when it does not.
 */
export interface EveryStockCheck {
  stocks: number;
  bars: number;
  reproduced: number;
  open: { symbol: string; bars: number }[];
  /** Bars within tolerance, and T1's verdict in a line. */
  within?: number;
  passed?: boolean;
  gate?: string;
}

/** Whether a command that ran the full check stops on it: a check from before N884 stops on any open stock. */
export const everyStockStops = (c: Pick<EveryStockCheck, 'open' | 'passed'> | null | undefined) =>
  !!c && (c.passed === undefined ? c.open.length > 0 : !c.passed);

/**
 * Every stock's daily bars as the store works them out against Alpaca's, no request (N875): after a
 * ticker split and after a backfill, before their version ends.
 */
export const checkEveryStock = async (ctx: RunContext): Promise<EveryStockCheck> =>
  (await everyStock(ctx)).check;

async function everyStock(
  ctx: RunContext,
): Promise<{ check: EveryStockCheck; daily: SeriesResult }> {
  const r = await checkDaily(ctx.sql, await scopeInstruments(ctx.sql), feedDay(ctx.now()));
  const open = [...openBars(r)].map(([symbol, bars]) => ({ symbol, bars }));
  const gate = gateOf([r]);
  const within = withinBars(r.mismatches);
  ctx.log(seriesText('Daily bars', r));
  ctx.log(
    open.length
      ? `${gate.passed ? 'Beyond tolerance, allowed by the pass rule' : 'DIFFERS from Alpaca'}: ${open
          .slice(0, 50)
          .map((o) => `${o.symbol} (${o.bars} bars)`)
          .join(', ')}${open.length > 50 ? ` and ${open.length - 50} more` : ''}.`
      : 'No stock differs from Alpaca beyond tolerance, but for known ties.',
  );
  ctx.log(`${gate.line} ${exactText(r.mismatches)} ${tolerancesText('t1')}`);
  return {
    check: {
      stocks: r.stocks,
      bars: r.bars,
      reproduced: r.reproduced,
      open,
      within,
      passed: gate.passed,
      gate: gate.line,
    },
    daily: r,
  };
}

/**
 * The last price check with its daily part as a backfill leaves it (N929), so that a repair ends
 * the app's alert itself instead of the next nightly update. The rest stays the night's: the
 * 5-minute sample, the index members, the feed's own faults, and `checkedAt`, which the app reads
 * as the sign that the night's update finished (N892). Null before the first nightly check.
 */
async function recheckedPrices(
  ctx: RunContext,
  daily: SeriesResult,
  days: { actionsTo: string; to: string },
): Promise<StoredPriceCheck | null> {
  const previous = await lastPriceCheck(ctx.sql);
  if (!previous) return null;
  const { check, again } = await nightlyPriceCheck(ctx.sql, null, [], {
    now: ctx.now(),
    asOf: days.actionsTo,
    to: days.to,
    read: ctx.read ?? { rounding: { priceDecimals: null, roundVolume: true } },
    previous,
    daily,
  });
  const { daily: counted, differing, differences, known } = check;
  // A failed 5-minute half is still missing; a daily half that failed has now been made.
  const failed = previous.check.failed?.startsWith('5-minute') ? previous.check.failed : null;
  return {
    check: {
      ...previous.check,
      recheckedAt: check.checkedAt,
      daily: counted,
      differing,
      differences,
      ...(known ? { known } : {}),
      failed,
    },
    again,
  };
}

/**
 * Instruments new to the store: their whole daily history, adjusted bars, auctions and corporate
 * actions. Factors and coverage are the caller's; the coverage row marks the history complete.
 */
export async function readWholeHistory(
  ctx: RunContext,
  fresh: readonly ScopeInstrument[],
  days: { today: string; to: string },
  version: number,
): Promise<void> {
  const range = { from: ctx.scopeFrom, to: days.to };
  await ingestDailyBars(ctx.sql, ctx.vendor, fresh, range, version, ctx.log);
  await ingestAdjusted(ctx, fresh, range, version);
  await ingestAuctions(ctx.sql, ctx.vendor, fresh, range, version, ctx.log);
  await ingestActions(
    ctx,
    fresh,
    { from: ctx.scopeFrom, to: addDays(days.today, ACTIONS_AHEAD_DAYS) },
    version,
  );
}

/**
 * The days since these held instruments were last read, up to `days.to` (N836): bars, adjusted
 * bars (an instrument Alpaca re-adjusted meanwhile is read whole), auctions and actions, as the
 * nightly update reads them, for only the instruments a back test needs now.
 */
export async function readRecentDays(
  ctx: RunContext,
  known: readonly ScopeInstrument[],
  days: { readThrough: string; today: string; to: string },
  version: number,
): Promise<void> {
  const range = { from: addDays(days.readThrough, -REFETCH_DAYS), to: days.to };
  await ingestDailyBars(ctx.sql, ctx.vendor, known, range, version, ctx.log);
  await ingestAdjusted(ctx, known, range, version, ctx.scopeFrom);
  await ingestAuctions(ctx.sql, ctx.vendor, known, range, version, ctx.log);
  await ingestActions(
    ctx,
    known,
    {
      from: addDays(days.readThrough, -ACTIONS_BACK_DAYS),
      to: addDays(days.today, ACTIONS_AHEAD_DAYS),
    },
    version,
  );
}

/**
 * Alpaca's split-adjusted and split-and-dividend daily bars as served (N823), over `range`.
 * With `wholeFrom`, an instrument with a held day answered differently has been re-adjusted
 * by Alpaca since it was read: its whole adjusted history, from `wholeFrom`, is read again so
 * no day keeps an older adjustment.
 */
async function ingestAdjusted(
  ctx: RunContext,
  instruments: readonly ScopeInstrument[],
  range: { from: string; to: string },
  version: number,
  wholeFrom?: string,
) {
  const out = { requests: 0, inserted: 0, changed: 0, readjusted: 0 };
  for (const adjustment of ['split', 'all'] as const) {
    const r = await ingestDailyBars(
      ctx.sql,
      ctx.vendor,
      instruments,
      range,
      version,
      ctx.log,
      adjustment,
    );
    out.requests += r.requests;
    out.inserted += r.inserted;
    out.changed += r.changed;
    const moved = instruments.filter((i) => r.changedIds?.has(i.instrumentId));
    if (wholeFrom && moved.length) {
      ctx.log(
        `${moved.length} instruments re-adjusted by Alpaca (${adjustment}): ` +
          `${moved.map((i) => i.symbol).join(', ')}; reading their whole history again.`,
      );
      const again = await ingestDailyBars(
        ctx.sql,
        ctx.vendor,
        moved,
        { from: wholeFrom, to: range.to },
        version,
        ctx.log,
        adjustment,
      );
      out.requests += again.requests;
      out.changed += again.changed;
      out.readjusted += moved.length;
    }
  }
  return out;
}

/**
 * The tickers whose corporate actions belong to these instruments: the current one and the
 * earlier ones its history came from. A later ticker the old one was renamed to (N822) is left
 * out: the instrument's bars are read under its own ticker, whose Alpaca series ends at the
 * rename and is not adjusted for what the successor does afterwards.
 */
async function symbolsWithHistory(sql: Sql, ids: readonly number[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const rows = await sql<{ symbol: string }[]>`
    SELECT symbol FROM store.instrument WHERE instrument_id IN ${sql(ids as number[])}
    UNION SELECT h.symbol FROM store.symbol_history h
      JOIN store.instrument i ON i.instrument_id = h.instrument_id
     WHERE h.instrument_id IN ${sql(ids as number[])} AND ${lineageRow(sql)}
    ORDER BY symbol`;
  return rows.map((r) => r.symbol);
}

/**
 * The corporate actions of these instruments over `range`; a former ticker the list names for the
 * first time is read whole (N852).
 */
async function ingestActions(
  ctx: RunContext,
  instruments: readonly ScopeInstrument[],
  range: { from: string; to: string },
  version: number,
) {
  const ids = instruments.map((i) => i.instrumentId);
  const symbols = await symbolsWithHistory(ctx.sql, ids);
  const read = await ingestCorporateActions(ctx.sql, ctx.vendor, symbols, range, version, ctx.log);
  const former = await adoptFormerTickers(
    ctx.sql,
    ctx.vendor,
    ids,
    { from: ctx.scopeFrom, to: range.to, today: nyDate(ctx.now()) },
    version,
    ctx.log,
  );
  return {
    requests: read.requests + former.requests,
    actions: read.actions + former.actions,
    renames: former.renames,
  };
}

/**
 * Sends the coverage summary to the app's page (N835). A summary that cannot
 * be sent fails nothing: the reason is logged and returned.
 */
export async function publishCoverage(
  ctx: RunContext,
  activity: MarketStoreActivity | null = null,
): Promise<string | null> {
  if (!ctx.coverage) return null;
  try {
    await ctx.coverage.publish(
      await coveragePush(ctx.sql, { now: ctx.now(), commit: ctx.commit, activity }),
    );
    ctx.log(
      activity
        ? `Told the app how far the download is (${activity.done}/${activity.total}).`
        : 'Coverage summary sent to the app.',
    );
    return null;
  } catch (e) {
    ctx.log(`The coverage summary was not sent (${message(e)}).`);
    return `coverage summary: ${message(e)}`;
  }
}

/** How often a long download tells the app how far it is (N850). */
export const ACTIVITY_EVERY_MS = 15 * 60_000;

/**
 * Tells the app that a long download is running (N850): as it starts, every 15 minutes, and that
 * it ended. A message that cannot be sent never holds or stops the download.
 */
function activityReports(ctx: RunContext, what: string) {
  const startedAt = ctx.now().toISOString();
  let last: number | null = null;
  let sending: Promise<unknown> | null = null;
  return {
    progress(done: number, total: number): void {
      const now = ctx.now().getTime();
      if (sending || (last !== null && now - last < ACTIVITY_EVERY_MS)) return;
      last = now;
      sending = publishCoverage(ctx, { what, startedAt, done, total }).finally(() => {
        sending = null;
      });
    },
    async ended(): Promise<void> {
      await sending;
      await publishCoverage(ctx);
    },
  };
}

export async function updateNightly(ctx: RunContext) {
  return withRunLock(ctx.sql, async () => {
    const today = nyDate(ctx.now());
    const actionsTo = feedDay(ctx.now());
    const to = lastFinalDay(ctx.now());
    const version = await openVersion(ctx.sql, 'update', { to }, ctx.commit);
    ctx.log(`Nightly update through ${to}, store version ${version}.`);
    // Parts that failed without failing the update: recorded, and told by the exit code (N835).
    const errors: string[] = [];
    try {
      if (ctx.universe) {
        try {
          const u = await syncUniverse(ctx.sql, ctx.universe, {
            version,
            today,
            scopeFrom: ctx.scopeFrom,
          });
          ctx.log(`Universe: ${u.instruments} instruments (${u.added} new, ${u.renamed} renamed).`);
        } catch (e) {
          errors.push(`universe: ${message(e)}`);
          ctx.log(
            `The universe was not refreshed (${e instanceof Error ? e.message : String(e)}); ` +
              'yesterday’s list is used.',
          );
        }
      }
      const all = await scopeInstruments(ctx.sql);
      await ingestListings(ctx.sql, ctx.vendor, all, version, ctx.log).catch((e: unknown) => {
        errors.push(`listings: ${message(e)}`);
        ctx.log(`Listings were not read (${message(e)}).`);
      });
      // Held: its history was read to the end, which its coverage row says (N834). One whose first
      // read was cut short has bars but no row, and is read again whole.
      const held = new Map(
        (
          await ctx.sql<{ id: string; last: string }[]>`
            SELECT b.instrument_id AS id, max(b.day)::text AS last FROM store.bar_1d_raw b
             WHERE EXISTS (SELECT 1 FROM store.coverage c
                            WHERE c.instrument_id = b.instrument_id AND c.series = 'bar_1d')
             GROUP BY b.instrument_id`
        ).map((r) => [Number(r.id), r.last]),
      );
      const fresh = all.filter((i) => !held.has(i.instrumentId));
      const known = all.filter((i) => held.has(i.instrumentId));
      // New in scope: their whole history.
      if (fresh.length) {
        ctx.log(
          `${fresh.length} instruments are new in scope; reading them from ${ctx.scopeFrom}.`,
        );
        await readWholeHistory(ctx, fresh, { today, to }, version);
      }
      // Held: from the oldest recent last day (less a week for corrections) to the last final
      // day. Instruments that stopped trading over a month ago (delisted) do not pull it back;
      // they are asked for the same days and simply answer nothing.
      const recent = [...held.values()].filter((d) => d >= addDays(to, -STALE_DAYS)).sort();
      const from = addDays(recent[0] && recent[0] < to ? recent[0] : to, -REFETCH_DAYS);
      const bars = known.length
        ? await ingestDailyBars(ctx.sql, ctx.vendor, known, { from, to }, version, ctx.log)
        : null;
      // Adjusted bars over the same days; an instrument whose held adjusted days came back
      // different was re-adjusted by Alpaca (a new split or dividend): its whole adjusted history
      // is read again.
      const adjusted = known.length
        ? await ingestAdjusted(ctx, known, { from, to }, version, ctx.scopeFrom)
        : null;
      const auctions = known.length
        ? await ingestAuctions(ctx.sql, ctx.vendor, known, { from, to }, version, ctx.log)
        : null;
      const actions = known.length
        ? await ingestActions(
            ctx,
            known,
            { from: addDays(today, -ACTIONS_BACK_DAYS), to: addDays(today, ACTIONS_AHEAD_DAYS) },
            version,
          )
        : null;
      // Every instrument, every night: a pending ex-date that has arrived changes the set too.
      const factors = await recomputeFactors(
        ctx.sql,
        { version, vendor: ctx.vendor.vendor, feed: ctx.vendor.feed, asOf: actionsTo },
        ctx.log,
      );
      for (const k of factors.keptFormer) errors.push(keptText(k));
      // A ticker that may have changed hands is told, not split: `tickers --check` asks (N837).
      const gaps = await unsettledGaps(ctx.sql);
      if (gaps.length)
        ctx.log(
          `Tickers that may have changed hands (no trade for more than 20 sessions, then again): ` +
            `${gaps.map((g) => `${g.symbol} ${g.first}`).join(', ')}. "tickers --check" asks Alpaca.`,
        );
      const extras = await nightlyExtras(ctx, version, { today, to });
      errors.push(...extras.errors);
      const prices = await nightlyPrices(ctx, { actionsTo, to });
      if (prices.check.failed) errors.push(`price check: ${prices.check.failed}`);
      if (prices.check.members?.failed)
        errors.push(`index members: ${prices.check.members.failed}`);
      // Coverage last, and in one step with the version's end (N873): a back test counts a stock
      // read by a version that has not finished as not held. Written before the hour of minute and
      // option bars, it sent every back test asked for in that hour to Railway.
      const detail = await ctx.sql.begin(async (tx) => {
        const sql = tx as unknown as Sql;
        const coverage = await refreshCoverage(sql, {
          version,
          vendor: ctx.vendor.vendor,
          feed: ctx.vendor.feed,
          scopeFrom: ctx.scopeFrom,
          through: to,
        });
        const done = {
          fresh: fresh.length,
          bars,
          adjusted,
          auctions,
          actions: actions && { requests: actions.requests, rows: actions.actions },
          factors,
          coverage,
          ...extras.detail,
          prices,
          ...(errors.length ? { errors } : {}),
        };
        await closeVersion(sql, version, 'done', done);
        return done;
      });
      const { coverage } = detail;
      ctx.log(
        `Update done: ${bars?.inserted ?? 0} bars new, ${bars?.changed ?? 0} changed, ` +
          `${factors.readjusted} re-adjusted, ${coverage.misses} misses.`,
      );
      const unsent = await publishCoverage(ctx);
      if (unsent) errors.push(unsent);
      return { version, ...detail, errors };
    } catch (e) {
      await closeVersion(ctx.sql, version, 'failed', {
        error: e instanceof Error ? e.message : String(e),
      }).catch(() => {});
      throw e;
    }
  });
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface MinuteBackfillInput {
  from?: string;
  to?: string;
  symbols?: string[];
  /** Which series: 1-minute (default), Alpaca's stored 5Min bars, or both. */
  series?: IntradaySeries[];
}

/**
 * `backfill-minute` (N818): 1-minute bars (and, asked, Alpaca's 5Min bars) of
 * every instrument in scope from 2016-01-04, by symbol-month, resumable: a
 * unit already done is not asked again, so a stopped run is simply run again.
 */
export async function backfillMinute(ctx: RunContext, input: MinuteBackfillInput = {}) {
  const vendor = ctx.intraday;
  if (!vendor) throw new Error('No intraday vendor');
  return withRunLock(ctx.sql, async () => {
    const minuteFrom = ctx.minuteFrom ?? MINUTE_FROM;
    const from = input.from ?? minuteFrom;
    const to = input.to ?? lastFinalDay(ctx.now());
    const series = input.series?.length ? input.series : (['bar_1m'] as IntradaySeries[]);
    const version = await openVersion(
      ctx.sql,
      'backfill',
      { dataset: 'intraday', series, from, to, symbols: input.symbols ?? 'scope' },
      ctx.commit,
    );
    ctx.log(`Minute backfill ${series.join(', ')} ${from} to ${to}, store version ${version}.`);
    const reports = activityReports(
      ctx,
      `${series.map((s) => (s === 'bar_5m' ? '5-minute bars' : '1-minute bars')).join(' and ')} from ${from} to ${to}`,
    );
    try {
      const instruments = await scopeInstruments(ctx.sql, input.symbols);
      if (instruments.length === 0)
        throw new Error('No instruments in scope: run backfill-daily first.');
      const detail: Record<string, unknown> = {};
      for (const s of series) {
        detail[s] = await ingestIntraday(
          ctx.sql,
          vendor,
          s,
          instruments,
          { from, to },
          version,
          { concurrency: ctx.concurrency ?? 1, onProgress: reports.progress },
          ctx.log,
        );
        detail[`${s}_coverage`] = await refreshIntradayCoverage(ctx.sql, {
          version,
          vendor: vendor.vendor,
          feed: vendor.feed,
          series: s,
          scopeFrom: minuteFrom,
          through: to,
        });
      }
      await closeVersion(ctx.sql, version, 'done', detail);
      return { version, ...detail };
    } catch (e) {
      await closeVersion(ctx.sql, version, 'failed', { error: message(e) }).catch(() => {});
      throw e;
    } finally {
      await reports.ended();
    }
  });
}

export interface OptionsBackfillInput {
  underlyings?: string[];
  to?: string;
  /** Leave out the session-opening 30-minute bars (the fill VWAP, N664). */
  withoutOpening?: boolean;
}

/**
 * `backfill-options` (N818): contracts of the seed list and the S&P 500
 * members (expired ones too) and their daily OPRA bars and opening 30-minute
 * bars from February 2024, by underlying and expiry month, resumable.
 */
export async function backfillOptions(ctx: RunContext, input: OptionsBackfillInput = {}) {
  const vendor = ctx.options;
  if (!vendor) throw new Error('No options vendor');
  return withRunLock(ctx.sql, async () => {
    const today = nyDate(ctx.now());
    const to = input.to ?? lastFinalDay(ctx.now());
    const underlyings = input.underlyings?.length
      ? input.underlyings
      : await storeOptionUnderlyings(ctx.sql);
    const version = await openVersion(
      ctx.sql,
      'backfill',
      { dataset: 'options', underlyings: underlyings.length, to },
      ctx.commit,
    );
    ctx.log(
      `Options backfill: ${underlyings.length} underlyings through ${to}, version ${version}.`,
    );
    try {
      const concurrency = { concurrency: ctx.concurrency ?? 1 };
      // Those a back test had fetched before (N846), or a stopped backfill, are listed again.
      const { added, listedAgain } = await listAll(
        ctx.sql,
        vendor,
        underlyings,
        { today, version, skipRefused: true },
        concurrency,
        ctx.log,
      );
      const detail: Record<string, unknown> = { contracts: added, listedAgain };
      const series: OptionBarSeries[] = input.withoutOpening
        ? ['option_1d']
        : ['option_1d', 'option_open30'];
      for (const s of series) {
        detail[s] = await ingestOptionBars(
          ctx.sql,
          vendor,
          s,
          underlyings,
          { to, version },
          concurrency,
          ctx.log,
        );
      }
      await closeVersion(ctx.sql, version, 'done', detail);
      const refused = [...(added.refused ?? []), ...(listedAgain.refused ?? [])].sort();
      return { version, ...detail, refused };
    } catch (e) {
      await closeVersion(ctx.sql, version, 'failed', { error: message(e) }).catch(() => {});
      throw e;
    }
  });
}

async function minuteBackfillStarted(sql: Sql, series: IntradaySeries): Promise<boolean> {
  const [row] = await sql<{ ok: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM store.store_version
      WHERE kind = 'backfill' AND detail->>'dataset' = 'intraday'
        AND detail->'series' @> ${sql.json([series])}) AS ok`;
  return row?.ok ?? false;
}

async function optionsBackfillStarted(sql: Sql): Promise<boolean> {
  const [row] = await sql<{ ok: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM store.store_version
      WHERE kind = 'backfill' AND detail->>'dataset' = 'options') AS ok`;
  return row?.ok ?? false;
}

/**
 * The nightly increments of the intraday bars and the index histories, after
 * the daily update (the options follow in `updateOptionsNightly`, N992): a
 * series is extended only once its backfill has started (a store that never
 * ran backfill-minute or backfill-options is not filled at night). Held
 * instruments are asked again from a week before the store's
 * newest day (late corrections); instruments new in scope get their history.
 * Each part's failure is recorded and does not stop the others.
 */
async function nightlyExtras(
  ctx: RunContext,
  version: number,
  input: { today: string; to: string },
): Promise<{ detail: Record<string, unknown>; errors: string[] }> {
  const detail: Record<string, unknown> = {};
  const errors: string[] = [];
  const concurrency = ctx.concurrency ?? 1;
  const all = await scopeInstruments(ctx.sql);
  if (ctx.intraday) {
    for (const series of ['bar_1m', 'bar_5m'] as IntradaySeries[]) {
      try {
        // Started by backfill-minute, not by bars one back test had fetched (N834).
        const through = (await minuteBackfillStarted(ctx.sql, series))
          ? await intradayThrough(ctx.sql, series)
          : null;
        if (through === null) continue;
        const refetchFrom = addDays(through < input.to ? through : input.to, -REFETCH_DAYS);
        const minuteFrom = ctx.minuteFrom ?? MINUTE_FROM;
        const counts: IntradayCounts = await ingestIntraday(
          ctx.sql,
          ctx.intraday,
          series,
          all,
          { from: minuteFrom, to: input.to },
          version,
          { refetchFrom, knownOnlyRecent: true, concurrency },
          ctx.log,
        );
        const coverage = await refreshIntradayCoverage(ctx.sql, {
          version,
          vendor: ctx.intraday.vendor,
          feed: ctx.intraday.feed,
          series,
          scopeFrom: minuteFrom,
          through: input.to,
        });
        detail[series] = { ...counts, coverage };
      } catch (e) {
        errors.push(`${series}: ${message(e)}`);
        ctx.log(`${series} was not updated (${message(e)}).`);
      }
    }
  }
  if (ctx.indices) {
    try {
      const r = await pullIndexHistories(
        ctx.sql,
        ctx.indices,
        { version, quiet: ctx.quiet },
        ctx.log,
      );
      detail.index_history = r;
      for (const f of r.failed) errors.push(`index_history ${f.symbol}: ${f.error}`);
    } catch (e) {
      errors.push(`index_history: ${message(e)}`);
      ctx.log(`Index histories were not copied (${message(e)}).`);
    }
  }
  return { detail, errors };
}

/** A back test's own fetch, begun as the prices ended, is waited for this long. */
const OPTIONS_LOCK_WAIT_MS = 10 * 60_000;

/**
 * The night's second part (N992): option contracts, their daily and opening bars, and Railway's
 * recorded chains, in a store version of its own after the stock prices' version is finished.
 * Nothing but back tests with options reads these, and they take longer than the prices, so
 * Pattern Lab's copy no longer waits for them. Its version is a `backfill`: the copy waits while an
 * `update` runs. A part that fails makes the version `failed`, and the tick tries again; what a
 * failed try brought is kept and not asked for twice.
 */
export async function updateOptionsNightly(ctx: RunContext) {
  return withRunLock(
    ctx.sql,
    async () => {
      const to = lastFinalDay(ctx.now());
      const version = await openVersion(
        ctx.sql,
        'backfill',
        { dataset: NIGHT_OPTIONS, to },
        ctx.commit,
      );
      ctx.log(`Night's options through ${to}, store version ${version}.`);
      try {
        const { detail, errors } = await nightlyOptionSteps(ctx, version, {
          today: nyDate(ctx.now()),
          to,
        });
        if (errors.length)
          await closeVersion(ctx.sql, version, 'failed', { ...detail, error: errors.join('; ') });
        else await closeVersion(ctx.sql, version, 'done', detail);
        ctx.log(`Night's options ${errors.length ? 'failed in part' : 'done'}.`);
        const unsent = await publishCoverage(ctx);
        if (unsent) errors.push(unsent);
        return { version, ...detail, errors };
      } catch (e) {
        await closeVersion(ctx.sql, version, 'failed', { error: message(e) }).catch(() => {});
        throw e;
      }
    },
    OPTIONS_LOCK_WAIT_MS,
  );
}

async function nightlyOptionSteps(
  ctx: RunContext,
  version: number,
  input: { today: string; to: string },
): Promise<{ detail: Record<string, unknown>; errors: string[] }> {
  const detail: Record<string, unknown> = {};
  const errors: string[] = [];
  const concurrency = ctx.concurrency ?? 1;
  if (ctx.options) {
    try {
      // Started by backfill-options, not by contracts one back test had fetched (N846).
      if (await optionsBackfillStarted(ctx.sql)) {
        const underlyings = await storeOptionUnderlyings(ctx.sql);
        const opts = { concurrency };
        const { added, listedAgain } = await listAll(
          ctx.sql,
          ctx.options,
          underlyings,
          { today: input.today, version, skipRefused: true },
          opts,
          ctx.log,
        );
        const bars: Record<string, unknown> = {};
        for (const series of ['option_1d', 'option_open30'] as OptionBarSeries[]) {
          const through = await optionThrough(ctx.sql, series);
          if (through === null) continue;
          const refetchFrom = addDays(through < input.to ? through : input.to, -REFETCH_DAYS);
          bars[series] = await ingestOptionBars(
            ctx.sql,
            ctx.options,
            series,
            underlyings,
            { to: input.to, version, refetchFrom, knownOnlyRecent: true },
            opts,
            ctx.log,
          );
        }
        detail.options = { added, listedAgain, ...bars };
      }
    } catch (e) {
      errors.push(`options: ${message(e)}`);
      ctx.log(`Options were not updated (${message(e)}).`);
    }
  }
  if (ctx.chains) {
    try {
      const checked = await lastWholeCheck(ctx.sql);
      detail.option_chains = await pullChainMirror(
        ctx.sql,
        ctx.chains,
        { version, quiet: ctx.quiet },
        ctx.log,
      );
      // The first pull brought everything; after that the whole is counted once a week (N991).
      if (checked && ctx.now().getTime() - checked.getTime() > CHAIN_CHECK_EVERY_DAYS * 86_400_000)
        detail.option_chain_days = await checkChainMirror(
          ctx.sql,
          ctx.chains,
          { version, quiet: ctx.quiet },
          ctx.log,
        );
    } catch (e) {
      errors.push(`option_chains: ${message(e)}`);
      ctx.log(`Option chains were not mirrored (${message(e)}).`);
    }
  }
  return { detail, errors };
}

/** Differing figures a night writes to the store's log, prices included; the rest are counted. */
const PRICE_LINES_MAX = 100;
const NO_BARS: MarketStorePriceCount = { stocks: 0, bars: 0, reproduced: 0, adjustedBars: 0 };

/**
 * The night's price check (N849), on the update's own bars. A check that fails keeps what the last
 * one found, so a difference is not forgotten, and says why.
 */
async function nightlyPrices(
  ctx: RunContext,
  days: { actionsTo: string; to: string },
): Promise<StoredPriceCheck> {
  const previous = await lastPriceCheck(ctx.sql);
  try {
    const series = ctx.read?.fiveMinute === 'stored' ? 'bar_5m' : 'bar_1m';
    const vendor =
      ctx.intraday && (await minuteBackfillStarted(ctx.sql, series)) ? ctx.intraday : null;
    const r = await nightlyPriceCheck(ctx.sql, vendor, await scopeInstruments(ctx.sql), {
      now: ctx.now(),
      asOf: days.actionsTo,
      to: days.to,
      ...(ctx.minuteFrom ? { minuteFrom: ctx.minuteFrom } : {}),
      read: ctx.read ?? { rounding: { priceDecimals: null, roundVolume: true } },
      previous,
      withinBefore: await recentWithin(ctx.sql, TOLERANCES.drift.nights),
    });
    const { daily, fiveMinute, failed } = r.check;
    ctx.log(
      `Price check: daily bars ${daily.reproduced}/${daily.bars} as Alpaca's over ${daily.stocks} stocks; ` +
        (fiveMinute
          ? `5-minute bars ${fiveMinute.reproduced}/${fiveMinute.bars} over ${fiveMinute.stocks} stocks.`
          : `no 5-minute bars compared${failed ? ` (${failed})` : ''}.`),
    );
    const tol = r.check.known?.tolerance;
    if (tol) {
      ctx.log(
        `  ${tol.line}${tol.line.includes('exact:') ? '' : ` ${tol.within} bars within tolerance.`} ${tol.rule}`,
      );
      if (tol.drift) ctx.log(`  ${tol.drift}`);
    }
    // What counts first, then what is known (N865).
    const lines = [...r.mismatches].sort((a, b) => Number(!!a.known) - Number(!!b.known));
    for (const m of lines.slice(0, PRICE_LINES_MAX))
      ctx.log(`  ${m.known ? 'KNOWN' : 'DIFFERS'} ${mismatchText(m)}`);
    if (lines.length > PRICE_LINES_MAX)
      ctx.log(`  and ${lines.length - PRICE_LINES_MAX} more figures.`);
    const members = await nightlyMembers(ctx, days.to, previous?.check.members);
    const falseOnes = await nightlyFalsePrices(ctx, days.to, previous?.check.falsePrices);
    return {
      check: {
        ...r.check,
        ...(members ? { members } : {}),
        ...(falseOnes ? { falsePrices: falseOnes } : {}),
      },
      again: r.again,
    };
  } catch (e) {
    const failed = message(e).slice(0, 300);
    ctx.log(`The price check was not made (${failed}).`);
    return {
      check: {
        ...(previous?.check ?? {
          checkedAt: ctx.now().toISOString(),
          daily: NO_BARS,
          fiveMinute: null,
          differing: 0,
          differences: [],
        }),
        failed,
      },
      again: previous?.again ?? [],
    };
  }
}

/** The last days' prices that cannot be true (N923). Null while the store holds no minute bars. */
async function nightlyFalsePrices(
  ctx: RunContext,
  to: string,
  previous: MarketStorePriceCheck['falsePrices'],
): Promise<FalsePrices | null> {
  if (!(await minuteBackfillStarted(ctx.sql, 'bar_1m'))) return null;
  const days = { from: addDays(to, -FALSE_PRICE_DAYS), to };
  try {
    const found = await falsePrices(ctx.sql, days);
    for (const l of falsePricesText(found, days)) ctx.log(l);
    return falsePricesReport(found, days);
  } catch (e) {
    const failed = message(e).slice(0, 300);
    ctx.log(`The last days' prices were not checked against their minutes (${failed}).`);
    return { ...(previous ?? { ...days, count: 0, found: [] }), failed };
  }
}

/**
 * Whether every index member's bars are that company's (N879, N880). Null while no member list is held.
 * When Alpaca cannot be asked, what was found the last time still counts.
 */
async function nightlyMembers(
  ctx: RunContext,
  to: string,
  previous: MarketStorePriceCheck['members'],
): Promise<NonNullable<MarketStorePriceCheck['members']> | null> {
  const from = ctx.scopeFrom > MEMBERS_FROM ? ctx.scopeFrom : MEMBERS_FROM;
  try {
    const r = await indexDays(ctx.sql, ctx.vendor, { from, to, by: 'app' });
    if (!r.stays.length) return null;
    const { open, ...members } = membersReport(r);
    ctx.log(
      `Index members: ${members.stays} stays since ${from} asked for by date (${r.requests} requests), ` +
        `${members.differing.length} without their company's own bars, ${members.known.length} known.`,
    );
    for (const l of open) ctx.log(`  DIFFERS${l.slice(1)}`);
    return members;
  } catch (e) {
    const failed = message(e).slice(0, 300);
    ctx.log(`The index members were not checked (${failed}).`);
    return { ...(previous ?? { stays: 0, differing: [], known: [] }), failed };
  }
}

/**
 * `mirror-chains`: one pull of Railway's recorded option chains, outside the nightly run; `check`
 * also counts the whole against Railway's (N991).
 */
export async function mirrorChains(
  ctx: RunContext,
  input: { full?: boolean; check?: boolean } = {},
) {
  if (!ctx.chains) throw new Error('No cloud connection for the chain mirror');
  return withRunLock(ctx.sql, async () => {
    const version = await openVersion(ctx.sql, 'update', { dataset: 'option_chains' }, ctx.commit);
    try {
      const r = await pullChainMirror(
        ctx.sql,
        ctx.chains as ChainMirrorSource,
        { version, full: !!input.full, quiet: ctx.quiet },
        ctx.log,
      );
      const check = input.check
        ? await checkChainMirror(
            ctx.sql,
            ctx.chains as ChainMirrorSource,
            { version, quiet: ctx.quiet },
            ctx.log,
          )
        : null;
      await closeVersion(ctx.sql, version, 'done', {
        option_chains: r,
        ...(check ? { option_chain_days: check } : {}),
      });
      return { version, ...r, check };
    } catch (e) {
      await closeVersion(ctx.sql, version, 'failed', { error: message(e) }).catch(() => {});
      throw e;
    }
  });
}

/** `mirror-indices`: one copy of the indices' daily histories, outside the nightly run (N834). */
export async function mirrorIndices(ctx: RunContext) {
  const source = ctx.indices;
  if (!source) throw new Error('No cloud connection for the index histories');
  return withRunLock(ctx.sql, async () => {
    const version = await openVersion(ctx.sql, 'update', { dataset: 'index_history' }, ctx.commit);
    try {
      const r = await pullIndexHistories(ctx.sql, source, { version, quiet: ctx.quiet }, ctx.log);
      await closeVersion(ctx.sql, version, 'done', { index_history: r });
      return { version, ...r };
    } catch (e) {
      await closeVersion(ctx.sql, version, 'failed', { error: message(e) }).catch(() => {});
      throw e;
    }
  });
}

/**
 * The indices to copy again tonight: the update is done, but an index's day had
 * not been published when it ran (FRED's Nasdaq-100 close comes near midnight).
 */
export async function nightlyIndicesDue(
  sql: Sql,
  now: Date,
  from: string = NIGHT_FROM,
): Promise<string[]> {
  const night = nightOf(now, from);
  if (!night || !(await tonightsUpdates(sql, night)).some((r) => r.status === 'done')) return [];
  return indicesBehind(sql, lastFinalDay(now));
}

/**
 * The nightly run's window: from 22:00 New York until 08:00 the next morning. The owner may move
 * its start on Patterns › Setup (N949): the companion keeps that time in its folder
 * (`studio-timing.json`), read here with `nightStartOf`.
 */
export const NIGHT_FROM = '22:00';
export const NIGHT_TO = '08:00';
/** The earliest start the owner may set is 21:05; an update begun after 20:00 belongs to the night. */
export const NIGHT_WIDEST_FROM = '20:00';
/** Failed tries a night before the LaunchAgent stops trying until the next. */
export const NIGHT_TRIES = 3;
/** Minutes between a failed try's end and the next (the tick itself comes every 5 minutes). */
export const NIGHT_RETRY_WAIT_MIN = 30;

/** The New York date a night belongs to: the evening it began (noon to noon). */
export function nightKey(at: Date): string {
  return nyHHMM(at) >= '12:00' ? nyDate(at) : addDays(nyDate(at), -1);
}

/**
 * The New York date of the night now inside, or null outside it: from `from` (the owner's start,
 * 22:00 by default; 2:00 AM is that same night, after midnight) until 08:00.
 */
export function nightOf(now: Date, from: string = NIGHT_FROM): string | null {
  return inNightWindow(nyHHMM(now), from, NIGHT_TO) ? nightKey(now) : null;
}

/** The night's start the owner set (N949), from the companion's folder; 22:00 without one. */
export async function nightStartOf(companionFolder: string): Promise<string> {
  try {
    const t = readStudioTiming(
      JSON.parse(await readFile(join(companionFolder, 'studio-timing.json'), 'utf8')),
    );
    return t.nightAt;
  } catch {
    return NIGHT_FROM;
  }
}

/** Whether an update begun at `startedAt` is the night of `night`'s (pure; N949). */
export function countsForNight(startedAt: Date, night: string): boolean {
  return (
    inNightWindow(nyHHMM(startedAt), NIGHT_WIDEST_FROM, NIGHT_TO) && nightKey(startedAt) === night
  );
}

/**
 * Minutes still to wait before copying the index histories again this night: the last copy
 * (done or failed) ended less than NIGHT_RETRY_WAIT_MIN ago. 0 when none has run tonight, so the
 * first copy after the update goes at once. The tick comes every 5 minutes, and each copy asks
 * the app for the files and opens a store version.
 */
export async function indexCopyWait(
  sql: Sql,
  now: Date,
  from: string = NIGHT_FROM,
): Promise<number> {
  const night = nightOf(now, from);
  if (!night) return 0;
  const rows = await sql<{ started_at: Date; finished_at: Date | null }[]>`
    SELECT started_at, finished_at FROM store.store_version
    WHERE kind = 'update' AND detail->>'dataset' = 'index_history'
      AND status IN ('done', 'failed') AND started_at > now() - interval '20 hours'`;
  const tonight = rows.filter((r) => countsForNight(r.started_at, night));
  if (!tonight.length) return 0;
  const lastEnd = Math.max(...tonight.map((r) => (r.finished_at ?? r.started_at).getTime()));
  const left = NIGHT_RETRY_WAIT_MIN - (now.getTime() - lastEnd) / 60_000;
  return left > 0 ? Math.ceil(left) : 0;
}

/** Whole updates started this night; a pull of one mirrored dataset is not one. */
async function tonightsUpdates(sql: Sql, night: string) {
  const rows = await sql<NightRow[]>`
    SELECT status, started_at, finished_at FROM store.store_version
    WHERE kind = 'update' AND detail->>'dataset' IS NULL
      AND started_at > now() - interval '20 hours'`;
  // Only updates begun inside the widest night count (20:00 to 08:00, whatever the owner's start):
  // one run by hand in the afternoon reads only through the day before and must not stand in for
  // the night's. Filed by the evening the night began, so a 22:05 update still counts after the
  // start moves to 2:00 AM (N949).
  return rows.filter((r) => countsForNight(r.started_at, night));
}

/**
 * Whether the LaunchAgent's tick should run the update now: inside the night,
 * with no finished update this night and fewer than NIGHT_TRIES failures, the last
 * of them NIGHT_RETRY_WAIT_MIN minutes ago or more. The tick fires every 5 minutes
 * whatever the Mac's own time zone is, so the update starts within 5 minutes of the
 * owner's time. `settled` says nothing more will run this night.
 */
export async function nightlyDue(
  sql: Sql,
  now: Date,
  from: string = NIGHT_FROM,
): Promise<NightDue> {
  const night = nightOf(now, from);
  if (!night) return { due: false, why: `outside the night (${from} to ${NIGHT_TO} New York)` };
  return nightTry(await tonightsUpdates(sql, night), now, 'update');
}

/**
 * Whether the tick should run the night's second part, the options (N992): by the same rule as the
 * update, on its own tries. Asked once the update is done or out of tries.
 */
export async function nightlyOptionsDue(
  sql: Sql,
  now: Date,
  from: string = NIGHT_FROM,
): Promise<NightDue> {
  const night = nightOf(now, from);
  if (!night) return { due: false, why: `outside the night (${from} to ${NIGHT_TO} New York)` };
  const rows = await sql<NightRow[]>`
    SELECT status, started_at, finished_at FROM store.store_version
    WHERE kind = 'backfill' AND detail->>'dataset' = ${NIGHT_OPTIONS}
      AND started_at > now() - interval '20 hours'`;
  return nightTry(
    rows.filter((r) => countsForNight(r.started_at, night)),
    now,
    'options part',
  );
}

interface NightRow {
  status: string;
  started_at: Date;
  finished_at: Date | null;
}
type NightDue = { due: boolean; why: string; settled?: true };

/** One part of the night, by its tries so far tonight (pure). */
function nightTry(tonight: readonly NightRow[], now: Date, what: string): NightDue {
  if (tonight.some((r) => r.status === 'done'))
    return { due: false, why: `tonight’s ${what} is done`, settled: true };
  if (tonight.some((r) => r.status === 'running'))
    return { due: false, why: `the night’s ${what} is running` };
  const failed = tonight.filter((r) => r.status === 'failed');
  if (failed.length >= NIGHT_TRIES)
    return {
      due: false,
      why: `${failed.length} failed tries of the ${what} tonight`,
      settled: true,
    };
  const lastEnd = Math.max(0, ...failed.map((r) => (r.finished_at ?? r.started_at).getTime()));
  const waited = (now.getTime() - lastEnd) / 60_000;
  if (failed.length && waited < NIGHT_RETRY_WAIT_MIN)
    return {
      due: false,
      why: `waiting ${NIGHT_RETRY_WAIT_MIN} minutes after a failed try of the ${what} (${Math.floor(waited)} so far)`,
    };
  return { due: true, why: failed.length ? `retry ${failed.length + 1}` : 'first try tonight' };
}

const NIGHT_SETTLED_FILE = 'night-settled.json';

/**
 * The night whose work is over (update done or out of tries, index copies current), as the
 * tick last wrote it in the store's log folder; null without one. Lets the 5-minute tick skip
 * starting Postgres for the rest of that night.
 */
export async function settledNight(dir: string): Promise<string | null> {
  try {
    const v = JSON.parse(await readFile(join(dir, NIGHT_SETTLED_FILE), 'utf8')) as {
      night?: unknown;
    };
    return typeof v.night === 'string' ? v.night : null;
  } catch {
    return null;
  }
}

export async function markNightSettled(dir: string, night: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const file = join(dir, NIGHT_SETTLED_FILE);
  await writeFile(`${file}.tmp`, JSON.stringify({ night }) + '\n');
  await rename(`${file}.tmp`, file);
}
