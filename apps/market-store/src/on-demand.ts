import { isIndicatorOnlyClass, nyDate, type BarRequest } from '@tm/domain';
import { lastFinalDay, refreshCoverage } from './coverage';
import { closeVersion, openVersion, type Sql } from './db';
import { heldIndices, pullIndexHistories } from './index-history';
import { recomputeFactors } from './ingest';
import { ingestIntraday } from './intraday';
import { lackingBars, type LackingBars } from './read';
import { readWholeHistory, withRunLock, type RunContext } from './run';
import { syncUniverse } from './universe';

/**
 * What a back test needs and the store does not hold is fetched at once, under
 * the store's own request cap and outlook windows, before the run reads its
 * bars (N834). The run itself still reads only the store: this fills it. What
 * cannot be fetched is said in a sentence that the run's failure carries.
 */

/** How long a fetch waits for a backfill or nightly update that is writing. */
export const FETCH_LOCK_WAIT_MS = 10 * 60_000;

interface Lacking extends LackingBars {
  indices: string[];
}

const nothing = (l: Lacking) =>
  !l.unknown.length && !l.daily.length && !l.intraday.length && !l.indices.length;

export interface OnDemandOptions {
  fiveMinute?: 'aggregate' | 'stored';
  now?: () => Date;
  waitMs?: number;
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
  const held = wanted.length ? await heldIndices(sql) : new Set<string>();
  return { ...stocks, indices: wanted.filter((s) => !held.has(s)) };
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const named = (symbols: readonly string[]) =>
  symbols.slice(0, 5).join(', ') + (symbols.length > 5 ? ` and ${symbols.length - 5} more` : '');

/** What is still not held, in words, after a fetch that gave no other reason. */
const lackingText = (l: Lacking) =>
  `It does not hold ${named([
    ...new Set([
      ...l.unknown,
      ...l.daily.map((r) => r.symbol),
      ...l.intraday.flatMap((g) => g.instruments.map((i) => i.symbol)),
      ...l.indices,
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
  if (nothing(await lacking(sql, requests, options))) return null;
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
  // Again under the lock: the update waited for may have brought it.
  let need = await lacking(sql, requests, options);
  if (nothing(need)) return null;
  const today = nyDate(ctx.now());
  const to = lastFinalDay(ctx.now());
  const problems: string[] = [];
  const version = await openVersion(
    sql,
    'backfill',
    {
      dataset: 'on-demand',
      unknown: need.unknown,
      daily: need.daily.map((r) => r.symbol),
      intraday: need.intraday.map((g) => ({
        series: g.series,
        from: g.from,
        to: g.to,
        symbols: g.instruments.map((i) => i.symbol),
      })),
      indices: need.indices,
    },
    ctx.commit,
  );
  ctx.log(`Fetching what a back test needs and the store lacks, store version ${version}.`);
  // Each part on its own: one that fails does not lose what the others brought. An instrument
  // whose daily read is cut short has no coverage row, so its bars are not served.
  const part = async (what: string, fn: () => Promise<void>) => {
    try {
      await fn();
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
    if (need.indices.length) {
      await part(`The history of ${named(need.indices)}`, async () => {
        if (!ctx.indices) throw new Error('no connection to the app');
        const r = await pullIndexHistories(sql, ctx.indices, { version }, ctx.log);
        for (const f of r.failed)
          if (need.indices.includes(f.symbol)) problems.push(`${f.symbol}: ${f.error}`);
      });
    }
    if (need.daily.length) {
      const instrumentIds = need.daily.map((r) => r.instrumentId);
      const symbols = named(need.daily.map((r) => r.symbol));
      await part(`Daily bars for ${symbols}`, async () => {
        const source = { version, vendor: ctx.vendor.vendor, feed: ctx.vendor.feed };
        await readWholeHistory(ctx, need.daily, { today, to }, version);
        await recomputeFactors(sql, { ...source, asOf: today, instrumentIds }, ctx.log);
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
    for (const g of need.intraday) {
      await part(`Minute bars for ${named(g.instruments.map((i) => i.symbol))}`, async () => {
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
    await closeVersion(sql, version, 'done', problems.length ? { problems } : {});
    const left = await lacking(sql, requests, options);
    if (nothing(left)) return null;
    const why = problems.length ? problems.join('. ') : lackingText(left);
    return `The Mac Studio's market store lacks data for this run. ${why}`;
  } catch (e) {
    await closeVersion(sql, version, 'failed', { error: message(e) }).catch(() => {});
    throw e;
  }
}
