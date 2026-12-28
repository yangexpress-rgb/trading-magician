import { addDays } from '@tm/domain';
import type { TransactionSql } from 'postgres';
import type { MadeWorse } from './compare-wide';
import { lastFinalDay, refreshCoverage } from './coverage';
import { closeBatch, closeVersion, openBatch, openVersion, type Sql } from './db';
import { feedDay } from './factors';
import { recomputeFactors } from './ingest';
import { nyDayStart, SERIES } from './intraday';
import {
  checkEveryStock,
  publishCoverage,
  withRunLock,
  type EveryStockCheck,
  type RunContext,
} from './run';
import {
  findGaps,
  findQuickChanges,
  judge,
  presentListing,
  tickerActions,
  type QuickChange,
  type TickerGap,
  type Verdict,
} from './ticker-gaps';
import { CLOUD_FEED, CLOUD_VENDOR } from './universe';
import { must } from './util';
import type { VendorListing } from './vendor';

/**
 * Reused tickers (N837): one ticker, two companies. Alpaca answers by ticker, so Anadarko's bars to
 * 2019 and another company's from 2026 come back as one APC series, and the store wrote them under
 * one instrument. `findReused` finds where a ticker may have changed hands, `judge` weighs what
 * Alpaca's own records say about it, and `splitTicker` gives the former company an instrument of
 * its own. Nothing is split on a gap alone: a halted company comes back under its own ticker too.
 */

export interface MemberPeriod {
  group: string;
  from: string;
  to: string | null;
  /** The company it falls to: the one before the gap, the one after, or both. */
  side: 'before' | 'after' | 'both';
}

export interface CheckedTicker extends TickerGap, Verdict {
  listings: VendorListing[];
  members: MemberPeriod[];
}

/** Each gap with Alpaca's asset records, the verdict and the index memberships it touches. */
export async function checkTickers(
  ctx: Pick<RunContext, 'sql' | 'vendor'>,
  symbols?: readonly string[],
): Promise<{ checked: CheckedTicker[]; quick: QuickChange[]; requests: number }> {
  const all = await findGaps(ctx.sql);
  const gaps = symbols?.length ? all.filter((g) => symbols.includes(g.symbol)) : all;
  const names = [...new Set(gaps.map((g) => g.symbol))];
  const got = names.length ? await ctx.vendor.listings(names) : { data: [], requests: 0 };
  const actions = await tickerActions(ctx.sql, names);
  const periods = names.length
    ? await ctx.sql<{ symbol: string; group_id: string; from: string; to: string | null }[]>`
        SELECT symbol, group_id, from_date::text AS "from", to_date::text AS "to"
          FROM store.membership_period WHERE symbol IN ${ctx.sql(names)}
         ORDER BY symbol, group_id, from_date`
    : [];
  const checked = gaps.map((g) => {
    const listings = got.data.filter((l) => l.symbol === g.symbol);
    return {
      ...g,
      ...judge(
        g,
        listings,
        actions.filter((a) => a.symbol === g.symbol || a.otherSymbol === g.symbol),
      ),
      listings,
      members: periods
        .filter((p) => p.symbol === g.symbol)
        .map((p) => ({
          group: p.group_id,
          from: p.from,
          to: p.to,
          side:
            p.from >= g.first
              ? ('after' as const)
              : p.to !== null && p.to <= g.first
                ? ('before' as const)
                : ('both' as const),
        })),
    };
  });
  const quick = (await findQuickChanges(ctx.sql, all)).filter(
    (q) => !symbols?.length || symbols.includes(q.symbol),
  );
  return { checked, quick, requests: got.requests };
}

// ---------------------------------------------------------------------------
// Splitting

const MOVED_BY_DAY = [
  'store.bar_1d_raw',
  'store.bar_1d_adj',
  'store.bar_1d_adj_prior',
  'store.auction_1d_raw',
  'store.intraday_day',
] as const;

export interface SplitResult {
  symbol: string;
  holder: number;
  former: number;
  /** The first day of the company after the gap. */
  first: string;
  dailyBars: number;
  actions: number;
}

/**
 * Moves an instrument's bars and auctions of the days before `first` to another one, untouched, with
 * their batches and versions, and brings both ledgers of minute bars up to date. Returns the daily bars.
 */
export async function moveDays(
  tx: Sql | TransactionSql,
  source: number,
  former: number,
  first: string,
): Promise<number> {
  const moved: Record<string, number> = {};
  for (const table of MOVED_BY_DAY) {
    const r = await tx`UPDATE ${tx(table)} SET instrument_id = ${former}
      WHERE instrument_id = ${source} AND day < ${first}`;
    moved[table] = r.count;
  }
  for (const [series, spec] of Object.entries(SERIES)) {
    const asked = await tx`
      INSERT INTO store.intraday_progress
        (series, instrument_id, month, through, rows, store_version, vendor, feed, fetched_at, batch_id)
      SELECT series, ${former}, month, through, 0, store_version, vendor, feed, fetched_at, batch_id
        FROM store.intraday_progress
       WHERE series = ${series} AND instrument_id = ${source} AND month < ${first}`;
    if (!asked.count) continue;
    await tx`UPDATE ${tx(spec.table)} SET instrument_id = ${former}
      WHERE instrument_id = ${source} AND ts < ${nyDayStart(first)}`;
    await tx`UPDATE store.intraday_progress p SET rows = coalesce(
        (SELECT sum(d.rows) FROM store.intraday_day d
          WHERE d.series = p.series AND d.instrument_id = p.instrument_id
            AND d.day >= p.month AND d.day < p.month + interval '1 month'), 0)::int
      WHERE p.series = ${series} AND p.instrument_id IN ${tx([source, former])}
        AND p.month < ${first}`;
  }
  return moved['store.bar_1d_raw'] ?? 0;
}

/**
 * Gives the company before the gap an instrument of its own, in one transaction: its bars,
 * auctions, corporate actions and minute bars from before `first` move there untouched, with
 * their batches and versions. The instrument the app knows keeps the ticker and everything from
 * `first` on. Factors and coverage are the caller's.
 */
export async function splitTicker(
  sql: Sql,
  gap: CheckedTicker,
  version: number,
): Promise<SplitResult> {
  const { symbol, first } = gap;
  const source = gap.instrumentId;
  const until = addDays(first, -1);
  const batch = await openBatch(sql, {
    version,
    vendor: CLOUD_VENDOR,
    feed: CLOUD_FEED,
    endpoint: 'derive:ticker-split',
    request: { symbol, last: gap.last, first, why: gap.why },
  });
  const tag = {
    vendor: batch.vendor,
    feed: batch.feed,
    fetched_at: batch.fetchedAt,
    batch_id: batch.batchId,
  };
  const result = await sql.begin(async (tx) => {
    const [row] = await tx<{ holder: string; asset_class: string }[]>`
      SELECT coalesce(ticker_of, instrument_id) AS holder, asset_class
        FROM store.instrument WHERE instrument_id = ${source} FOR UPDATE`;
    const holder = Number(must(row, `instrument ${source}`).holder);
    const present = presentListing(gap.listings);
    const past = gap.listings.find((l) => l !== present && l.name !== present?.name);
    const [made] = await tx<{ id: string }[]>`
      INSERT INTO store.instrument ${tx({
        symbol,
        asset_class: must(row).asset_class,
        name: past?.name ?? null,
        in_scope: false,
        ticker_of: holder,
        ticker_until: until,
        ...tag,
      })} RETURNING instrument_id AS id`;
    const former = Number(must(made).id);
    // Both records, each with its own company.
    for (const [id, l] of [
      [former, past],
      [holder, present],
    ] as const) {
      if (!l || !past) continue;
      const [asked] = await tx<{ n: number }[]>`
        UPDATE store.vendor_listing SET vendor_symbol = ${l.symbol}, status = ${l.status},
               exchange = ${l.exchange}, name = ${l.name}, payload = ${tx.json(l.payload as never)}
         WHERE instrument_id = ${id} RETURNING 1 AS n`;
      if (!asked)
        await tx`INSERT INTO store.vendor_listing
            (instrument_id, vendor_symbol, status, exchange, name, payload,
             vendor, feed, fetched_at, batch_id)
          SELECT ${id}, ${l.symbol}, ${l.status}, ${l.exchange}, ${l.name},
                 ${tx.json(l.payload as never)}, b.vendor, b.feed, b.started_at, b.batch_id
            FROM store.fetch_batch b
           WHERE b.endpoint = '/v2/assets' ORDER BY b.started_at DESC LIMIT 1`;
    }
    // The ticker's own history: the former company to the day before, the present one from then.
    // A ticker a company came from is its own: the former one's when it ended before the gap.
    await tx`UPDATE store.symbol_history SET instrument_id = ${former}
      WHERE instrument_id = ${source}
        AND (CASE WHEN symbol = ${symbol} THEN valid_to < ${first}::date
                  ELSE valid_to < ${gap.last}::date END)`;
    await tx`INSERT INTO store.symbol_history ${tx({
      instrument_id: former,
      symbol,
      valid_from: '2000-01-01',
      valid_to: until,
      ...tag,
    })} ON CONFLICT DO NOTHING`;
    await tx`DELETE FROM store.symbol_history h
      WHERE h.instrument_id = ${source} AND h.symbol = ${symbol} AND h.valid_from < ${first}::date
        AND EXISTS (SELECT 1 FROM store.symbol_history o WHERE o.instrument_id = ${source}
                       AND o.vendor = h.vendor AND o.valid_from >= ${first}::date
                       AND o.symbol = ${symbol})`;
    await tx`UPDATE store.symbol_history h SET valid_from = ${first}
      WHERE h.instrument_id = ${source} AND h.symbol = ${symbol} AND h.valid_from < ${first}::date
        AND NOT EXISTS (SELECT 1 FROM store.symbol_history o WHERE o.instrument_id = ${source}
                           AND o.vendor = h.vendor AND o.valid_from = ${first}::date)`;

    const dailyBars = await moveDays(tx, source, former, first);
    const actions = await tx`UPDATE store.corporate_action SET instrument_id = ${former}
      WHERE instrument_id = ${source} AND ex_date < ${first}
        AND symbol IN (SELECT symbol FROM store.symbol_history WHERE instrument_id = ${former})`;
    return {
      symbol,
      holder,
      former,
      first,
      dailyBars,
      actions: actions.count,
    };
  });
  await closeBatch(sql, batch, { status: 'done', requests: 0, rows: result.dailyBars });
  return result;
}

/**
 * `tickers --split`: checks every gap and splits those that Alpaca's records show to be another
 * company, then works out the factors and coverage of both sides. Gaps already split are not
 * found again, so it can be run again. Bars read by ticker (back tests) do not change. A ticker
 * whose new factors fit Alpaca's bars worse keeps the ones it had, and every stock is checked before
 * the version ends (N875).
 */
export async function splitReusedTickers(ctx: RunContext, symbols?: readonly string[]) {
  return withRunLock(ctx.sql, async () => {
    const { sql } = ctx;
    const check = await checkTickers(ctx, symbols);
    // The oldest gap first, so each company is cut from what is left of the ticker's series.
    const wanted = check.checked
      .filter((c) => c.verdict === 'reused')
      .sort((a, b) => (a.first < b.first ? -1 : a.first > b.first ? 1 : 0));
    if (wanted.length === 0)
      return {
        ...check,
        version: null,
        splits: [] as SplitResult[],
        everyStock: null as EveryStockCheck | null,
        keptFormer: [] as MadeWorse[],
      };
    const version = await openVersion(
      sql,
      'recompute',
      { dataset: 'ticker_split', symbols: wanted.map((c) => c.symbol) },
      ctx.commit,
    );
    try {
      const splits: SplitResult[] = [];
      for (const c of wanted) splits.push(await splitTicker(sql, c, version));
      const source = { version, vendor: ctx.vendor.vendor, feed: ctx.vendor.feed };
      const instrumentIds = [...new Set(splits.map((s) => s.holder))];
      const { keptFormer } = await recomputeFactors(
        sql,
        { ...source, asOf: feedDay(ctx.now()), instrumentIds },
        ctx.log,
      );
      const everyStock = await checkEveryStock(ctx);
      const [read] = await sql<{ through: string | null }[]>`
        SELECT min(wanted_to)::text AS through FROM store.coverage
         WHERE series = 'bar_1d' AND instrument_id IN ${sql(instrumentIds)}`;
      await refreshCoverage(sql, {
        ...source,
        scopeFrom: ctx.scopeFrom,
        through: read?.through ?? lastFinalDay(ctx.now()),
        instrumentIds,
      });
      await closeVersion(sql, version, 'done', { splits, everyStock, keptFormer });
      ctx.log(`${splits.length} reused tickers split: ${splits.map((s) => s.symbol).join(', ')}.`);
      await publishCoverage(ctx);
      return { ...check, version, splits, everyStock, keptFormer };
    } catch (e) {
      await closeVersion(sql, version, 'failed', {
        error: e instanceof Error ? e.message : String(e),
      }).catch(() => {});
      throw e;
    }
  });
}
