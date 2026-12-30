import { addDays, isIndicatorOnlyClass, nyDate, tradingDays, type BarRequest } from '@tm/domain';
import { lastFinalDay, lastTradingDayOnOrBefore, refreshCoverage } from './coverage';
import { closeVersion, openVersion, type Sql } from './db';
import { heldIndices, indicesBehind, pullIndexHistories } from './index-history';
import { feedDay } from './factors';
import { recomputeFactors } from './ingest';
import { ingestIntraday } from './intraday';
import { fetchOptions, lackingOptions, type OptionNeed } from './options-store';
import { lackingBars, type LackingBars } from './read';
import { readRecentDays, readWholeHistory, withRunLock, type RunContext } from './run';
import { syncUniverse } from './universe';

/**
 * What a back test needs and the store does not hold is fetched at once, under
 * the store's own request cap and outlook windows, before the run reads its
 * bars (N834). The run itself still reads only the store: this fills it. What
 * cannot be fetched is said in a sentence that the run's failure carries.
 *
 * A held series that ends before the run does is lacking too (N836): the days since are read
 * first, so a run is never quietly shorter than its dates when a nightly update was missed.
 *
 * N949: while the nightly update (or another writer) works, nothing is fetched and the run starts
 * at once on the finished version: without the latest days (the owner: "exclude today's price
 * from the scope of back test"), and without what the store does not hold yet (a symbol, a
 * series), which `onLeftOut` names; the run leaves those out, or says up front that it can't go
 * on without them. It never moves to Railway for it.
 */

/** How long a fetch waits for a backfill or nightly update that is writing. */
export const FETCH_LOCK_WAIT_MS = 60_000;
/**
 * How long it waits when the writer is another back test's own fetch (N868): back tests run side
 * by side, those fetches are short, and the run then stays on the Studio.
 */
export const FETCH_QUEUE_WAIT_MS = 15 * 60_000;

interface Lacking extends LackingBars {
  indices: string[];
  /** Held indices whose copy ends before the run's last session (N836). */
  staleIndices: string[];
  /** Underlyings whose option contracts or their bars are not held to the run's end (N846). */
  options: string[];
}

const held = (l: Lacking) =>
  !l.unknown.length &&
  !l.daily.length &&
  !l.behind &&
  !l.intraday.length &&
  !l.indices.length &&
  !l.options.length;
const nothing = (l: Lacking) => held(l) && !l.staleIndices.length;

export interface OnDemandOptions {
  fiveMinute?: 'aggregate' | 'stored';
  now?: () => Date;
  waitMs?: number;
  /** The longest wait behind other back tests' fetches (N868). */
  queueMs?: number;
  /** The option contracts and bars an options back test reads (N846). */
  optionNeeds?: readonly OptionNeed[];
  /** Told each thing the fetch brought, in words with the days, for the run's record (N836). */
  onFetched?: (what: string) => void;
  /** N949: the symbols a run started during an update must go without. */
  onLeftOut?: (symbols: string[]) => void;
}

/**
 * Whether the nightly update or a backfill is writing (N949). Another back test's own fetch is
 * short, and a run waits behind it as before (N868).
 */
async function writeUnderWay(sql: Sql): Promise<boolean> {
  const [row] = await sql<{ writing: boolean }[]>`
    SELECT exists (SELECT 1 FROM store.store_version
                    WHERE status = 'running' AND started_at > now() - interval '6 hours'
                      AND coalesce(detail->>'dataset', '') <> 'on-demand') AS writing`;
  return row?.writing ?? false;
}

/** Whether the store's newest version is a back test's fetch still under way. */
async function fetchUnderWay(sql: Sql): Promise<boolean> {
  const [row] = await sql<{ fetching: boolean }[]>`
    SELECT status = 'running' AND coalesce(detail->>'dataset', '') = 'on-demand' AS fetching
      FROM store.store_version ORDER BY version DESC LIMIT 1`;
  return row?.fetching ?? false;
}

async function lacking(
  sql: Sql,
  requests: readonly BarRequest[],
  options: OnDemandOptions,
): Promise<Lacking> {
  const isIndex = (r: BarRequest) => isIndicatorOnlyClass(r.assetClass);
  const stocks = await lackingBars(
    sql,
    requests.filter((r) => !isIndex(r)),
    options,
  );
  const wanted = [...new Set(requests.filter(isIndex).map((r) => r.symbol))];
  const copies = wanted.length ? await heldIndices(sql) : new Set<string>();
  const final = lastFinalDay((options.now ?? (() => new Date()))());
  const to = requests
    .filter(isIndex)
    .map((r) => lastTradingDayOnOrBefore(r.to < final ? r.to : final))
    .sort()
    .at(-1);
  return {
    ...stocks,
    indices: wanted.filter((s) => !copies.has(s)),
    staleIndices: to
      ? await indicesBehind(
          sql,
          to,
          wanted.filter((s) => copies.has(s)),
        )
      : [],
    options: await lackingOptions(sql, options.optionNeeds ?? [], final),
  };
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const named = (symbols: readonly string[]) =>
  symbols.slice(0, 5).join(', ') + (symbols.length > 5 ? ` and ${symbols.length - 5} more` : '');

/** The sessions after `readThrough` up to `to`: one day, two, or the first and last of more. */
function missingDays(readThrough: string, to: string): string {
  const days = tradingDays(addDays(readThrough, 1), to);
  if (days.length <= 2) return days.join(' and ');
  return `${days[0]} to ${days.at(-1)} (${days.length} sessions)`;
}

/** What is still not held, in words, after a fetch that gave no other reason. */
const lackingText = (l: Lacking) =>
  `It does not hold ${named([
    ...new Set([
      ...l.unknown,
      ...l.daily.map((r) => r.symbol),
      ...(l.behind?.instruments.map((r) => r.symbol) ?? []),
      ...l.intraday.flatMap((g) => g.instruments.map((i) => i.symbol)),
      ...l.indices,
      ...l.options.map((s) => `${s} options`),
    ]),
  ])}`;

/**
 * Fetches what these requests need and the store lacks, once. Returns null when the store then
 * holds it all, else a sentence saying what it lacks and why: the run is not started, so a
 * group member is never left out of a result only because the store lacked it. A symbol Alpaca
 * has no bars for counts as held (its history is empty), and the run treats it as Railway does.
 * `open` is called only when there is something to fetch.
 */
export async function fetchLacking(
  sql: Sql,
  open: () => Promise<RunContext>,
  requests: readonly BarRequest[],
  options: OnDemandOptions = {},
): Promise<string | null> {
  const need = await lacking(sql, requests, options);
  if (nothing(need)) return null;
  // N949: during an update nothing is fetched: the run reads the finished version as it stands.
  if (await writeUnderWay(sql)) {
    const through = need.behind?.readThrough;
    if (need.behind || need.staleIndices.length)
      options.onFetched?.(
        `nothing: the store was being updated, so the run read the finished version` +
          (through ? `, through ${through}` : '') +
          `, without the latest days`,
      );
    const missing = [
      ...new Set([
        ...need.unknown,
        ...need.daily.map((r) => r.symbol),
        ...need.intraday.flatMap((x) => x.instruments.map((r) => r.symbol)),
        ...need.indices,
        ...need.options,
      ]),
    ];
    if (missing.length) options.onLeftOut?.(missing);
    return null;
  }
  let ctx: RunContext;
  try {
    ctx = await open();
  } catch (e) {
    return `The Mac Studio's market store lacks data for this run and could not start a fetch: ${message(e)}`;
  }
  try {
    return await withRunLock(
      sql,
      () => fetchNow(ctx, requests, options),
      options.waitMs ?? FETCH_LOCK_WAIT_MS,
      {
        worthWaiting: () => fetchUnderWay(sql),
        longestMs: options.queueMs ?? FETCH_QUEUE_WAIT_MS,
      },
    );
  } catch (e) {
    return `The Mac Studio's market store lacks data for this run and could not fetch it: ${message(e)}`;
  }
}

async function fetchNow(
  ctx: RunContext,
  requests: readonly BarRequest[],
  options: OnDemandOptions,
): Promise<string | null> {
  const { sql } = ctx;
  let indicesUncopied = false;
  // Again under the lock: the update waited for may have brought it.
  let need = await lacking(sql, requests, options);
  if (nothing(need)) return null;
  const today = nyDate(ctx.now());
  const actionsTo = feedDay(ctx.now());
  const to = lastFinalDay(ctx.now());
  const problems: string[] = [];
  const version = await openVersion(
    sql,
    'backfill',
    {
      dataset: 'on-demand',
      unknown: need.unknown,
      daily: need.daily.map((r) => r.symbol),
      behind: need.behind && {
        readThrough: need.behind.readThrough,
        symbols: need.behind.instruments.map((r) => r.symbol),
      },
      intraday: need.intraday.map((g) => ({
        series: g.series,
        from: g.from,
        to: g.to,
        symbols: g.instruments.map((i) => i.symbol),
      })),
      indices: [...need.indices, ...need.staleIndices],
      options: need.options,
    },
    ctx.commit,
  );
  ctx.log(`Fetching what a back test needs and the store lacks, store version ${version}.`);
  // Each part on its own: one that fails does not lose what the others brought. An instrument
  // whose daily read is cut short has no coverage row, so its bars are not served.
  const part = async (what: string, fn: () => Promise<void>) => {
    const before = problems.length;
    try {
      await fn();
      if (problems.length === before)
        options.onFetched?.(what.charAt(0).toLowerCase() + what.slice(1));
    } catch (e) {
      ctx.log(`Not fetched for a back test (${what}): ${message(e)}`);
      problems.push(`${what} could not be fetched: ${message(e)}`);
    }
  };
  try {
    if (need.unknown.length) {
      await part(`The app's list of instruments`, async () => {
        if (!ctx.universe) throw new Error('no connection to the app');
        await syncUniverse(sql, ctx.universe, { version, today, scopeFrom: ctx.scopeFrom });
        need = await lacking(sql, requests, options);
        if (need.unknown.length)
          problems.push(`The app lists no stock or ETF named ${named(need.unknown)}`);
      });
    }
    const copy = [...need.indices, ...need.staleIndices];
    if (copy.length) {
      indicesUncopied = true;
      await part(`The index history of ${named(copy)}`, async () => {
        if (!ctx.indices) throw new Error('no connection to the app');
        const r = await pullIndexHistories(sql, ctx.indices, { version }, ctx.log);
        const failed = r.failed.filter((f) => copy.includes(f.symbol));
        for (const f of failed) problems.push(`${f.symbol}: ${f.error}`);
        // A fresh copy that still ends early is all Railway has too: the run reads it, and says so.
        indicesUncopied = failed.length > 0;
      });
    }
    if (need.daily.length) {
      const instrumentIds = need.daily.map((r) => r.instrumentId);
      const symbols = named(need.daily.map((r) => r.symbol));
      await part(`Whole daily history of ${symbols}`, async () => {
        const source = { version, vendor: ctx.vendor.vendor, feed: ctx.vendor.feed };
        await readWholeHistory(ctx, need.daily, { today, to }, version);
        await recomputeFactors(sql, { ...source, asOf: actionsTo, instrumentIds }, ctx.log);
        await refreshCoverage(sql, {
          ...source,
          scopeFrom: ctx.scopeFrom,
          through: to,
          instrumentIds,
        });
        const none = await sql<{ symbol: string }[]>`
          SELECT symbol FROM store.coverage
           WHERE series = 'bar_1d' AND rows = 0 AND instrument_id IN ${sql(instrumentIds)}`;
        if (none.length)
          problems.push(`Alpaca has no daily bars for ${named(none.map((r) => r.symbol))}`);
      });
    }
    const behind = need.behind;
    if (behind) {
      const instrumentIds = behind.instruments.map((r) => r.instrumentId);
      const symbols = named(behind.instruments.map((r) => r.symbol));
      const days = missingDays(behind.readThrough, to);
      await part(`Daily bars for ${days} (${symbols})`, async () => {
        const source = { version, vendor: ctx.vendor.vendor, feed: ctx.vendor.feed };
        const { readThrough } = behind;
        await readRecentDays(ctx, behind.instruments, { readThrough, today, to }, version);
        await recomputeFactors(sql, { ...source, asOf: actionsTo, instrumentIds }, ctx.log);
        await refreshCoverage(sql, {
          ...source,
          scopeFrom: ctx.scopeFrom,
          through: to,
          instrumentIds,
        });
      });
    }
    for (const g of need.intraday) {
      const stocks = named(g.instruments.map((i) => i.symbol));
      await part(`Minute bars from ${g.from} to ${g.to} (${stocks})`, async () => {
        if (!ctx.intraday) throw new Error('no source for minute bars');
        // From the month's first day: the ledger counts a month as read up to a day.
        await ingestIntraday(
          sql,
          ctx.intraday,
          g.series,
          g.instruments,
          { from: `${g.from.slice(0, 7)}-01`, to: g.to },
          version,
          { concurrency: ctx.concurrency ?? 1 },
          ctx.log,
        );
      });
    }
    if (need.options.length) {
      const underlyings = need.options;
      await part(`Option contracts and their bars through ${to} (${named(underlyings)})`, () => {
        if (!ctx.options) throw new Error('no source for option bars');
        return fetchOptions(
          sql,
          ctx.options,
          underlyings,
          { today, to, version },
          { concurrency: ctx.concurrency ?? 1 },
          ctx.log,
        );
      });
    }
    await closeVersion(sql, version, 'done', problems.length ? { problems } : {});
    const left = await lacking(sql, requests, options);
    if (held(left) && !indicesUncopied) return null;
    const why = problems.length ? problems.join('. ') : lackingText(left);
    return `The Mac Studio's market store lacks data for this run. ${why}`;
  } catch (e) {
    await closeVersion(sql, version, 'failed', { error: message(e) }).catch(() => {});
    throw e;
  }
}
