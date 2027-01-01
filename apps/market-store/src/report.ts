import {
  MARKET_STORE_DIFFERENCES_MAX,
  MARKET_STORE_GAP_SAMPLE_MAX,
  MARKET_STORE_KNOWN_MAX,
  type MarketStoreActivity,
  type MarketStoreCoveragePush,
  type MarketStoreDatasetCoverage,
  type MarketStoreKnownEvent,
  addDays,
  isTradingDay,
  tradingDays,
} from '@tm/domain';
import type { NightlyResult } from './compare-wide';
import { currentStoreVersion, type Sql } from './db';
import type { MarketDataVendor } from './vendor';

/**
 * What the store can say about its own holes (N835): the trading days missing
 * inside an instrument's daily bars, the corporate-action events its own
 * factor table could not price, and the summary of both that the app's
 * coverage page shows. Symbols, dates and counts only: no price leaves here.
 */

/** The first trading day on or after a month's first day (a progress row's month). */
function firstSessionFrom(day: string): string {
  let d = day;
  for (let i = 0; i < 10 && !isTradingDay(d); i++) d = addDays(d, 1);
  return d;
}

export interface GapRow {
  instrumentId: number;
  symbol: string;
  from: string;
  to: string;
  /** Trading days missing in from..to. */
  days: string[];
  firstDay: string;
  lastDay: string;
}

/** Every missing stretch of the daily bars, by symbol. */
export async function gapList(sql: Sql): Promise<GapRow[]> {
  const rows = await sql<
    { id: string; symbol: string; gaps: [string, string][]; first_day: string; last_day: string }[]
  >`SELECT instrument_id AS id, symbol, gaps, first_day::text, last_day::text
      FROM store.coverage
     WHERE series = 'bar_1d' AND jsonb_array_length(gaps) > 0
     ORDER BY symbol, instrument_id`;
  return rows.flatMap((r) =>
    r.gaps.map(([from, to]) => ({
      instrumentId: Number(r.id),
      symbol: r.symbol,
      from,
      to,
      days: tradingDays(from, to),
      firstDay: r.first_day,
      lastDay: r.last_day,
    })),
  );
}

export interface GapCheck extends GapRow {
  /** Missing days Alpaca has a daily bar for: the store missed them. */
  vendorHas: string[];
  /** Missing days without a daily bar on which Alpaca still lists an auction print. */
  auctionOnly: string[];
}

/** Asks the vendor for each gap's days again (raw daily bars and auctions); writes nothing. */
export async function checkGaps(
  vendor: MarketDataVendor,
  gaps: readonly GapRow[],
): Promise<{ checked: GapCheck[]; requests: number }> {
  const checked: GapCheck[] = [];
  let requests = 0;
  for (const g of gaps) {
    const missing = new Set(g.days);
    const bars = await vendor.dailyBars([g.symbol], g.from, g.to, 'raw');
    const auctions = await vendor.auctions([g.symbol], g.from, g.to);
    requests += bars.requests + auctions.requests;
    const has = new Set((bars.data.get(g.symbol) ?? []).map((b) => b.t.slice(0, 10)));
    const printed = new Set(
      (auctions.data.get(g.symbol) ?? [])
        .filter((a) => a.o?.length || a.c?.length)
        .map((a) => a.d.slice(0, 10)),
    );
    checked.push({
      ...g,
      vendorHas: [...missing].filter((d) => has.has(d)),
      auctionOnly: [...missing].filter((d) => !has.has(d) && printed.has(d)),
    });
  }
  return { checked, requests };
}

const KIND_WORDS: Record<string, string> = {
  cash_dividend: 'cash dividend',
  stock_dividend: 'stock dividend',
  forward_split: 'forward split',
  reverse_split: 'reverse split',
  spin_off: 'spin-off',
};

/** The events of the current factor sets with no price to compute a factor from. */
export async function unpricedEvents(sql: Sql): Promise<MarketStoreKnownEvent[]> {
  const rows = await sql<
    {
      symbol: string;
      ex_date: string;
      prev_close: string | null;
      has_cash: boolean;
      cash_priced: boolean;
      kinds: string[] | null;
      children: string[] | null;
    }[]
  >`SELECT i.symbol, f.ex_date::text, f.prev_close::text,
           f.cash_amount IS NOT NULL AS has_cash, f.dividend_factor <> 1 AS cash_priced,
           (SELECT array_agg(DISTINCT a.kind ORDER BY a.kind) FROM store.corporate_action a
             WHERE a.vendor = f.vendor AND a.vendor_action_id = ANY (f.action_ids)) AS kinds,
           (SELECT array_agg(DISTINCT a.other_symbol) FROM store.corporate_action a
             WHERE a.vendor = f.vendor AND a.vendor_action_id = ANY (f.action_ids)
               AND a.kind = 'spin_off' AND a.other_symbol IS NOT NULL) AS children
      FROM store.factor f
      JOIN store.factor_set s ON s.instrument_id = f.instrument_id AND s.set_no = f.set_no
      JOIN store.instrument i ON i.instrument_id = f.instrument_id
     WHERE s.is_current AND f.status = 'unpriced'
     ORDER BY i.symbol, f.ex_date`;
  return rows.map((r) => {
    // Without a bar before the ex-date there is nothing the factor would adjust.
    const affectsBars = r.prev_close !== null;
    const reason = !affectsBars
      ? 'no bar held before this day, so no bar needs the factor'
      : r.has_cash && !r.cash_priced
        ? 'the cash paid is not below the close before'
        : `no usable close for the spun-off company${r.children?.length ? ` (${r.children.join(', ')})` : ''}`;
    return {
      symbol: r.symbol.slice(0, 40),
      day: r.ex_date,
      event: (r.kinds ?? []).map((k) => KIND_WORDS[k] ?? k).join(' and ') || 'corporate action',
      reason: reason.slice(0, 200),
      affectsBars,
    };
  });
}

export interface ServedEvent {
  symbol: string;
  day: string;
  event: string;
  /** What the event multiplies every earlier price by: split, dividend and spin-off together. */
  factor: number;
}

/** The events of the current factor sets that took Alpaca's own factor (N838, N852). */
export async function servedEvents(sql: Sql): Promise<ServedEvent[]> {
  const rows = await sql<
    { symbol: string; day: string; factor: string; kinds: string[] | null }[]
  >`SELECT i.symbol, f.ex_date::text AS day,
           (f.split_ratio * f.dividend_factor * f.spinoff_factor)::text AS factor,
           (SELECT array_agg(DISTINCT a.kind ORDER BY a.kind) FROM store.corporate_action a
             WHERE a.vendor = f.vendor AND a.vendor_action_id = ANY (f.action_ids)) AS kinds
      FROM store.factor f
      JOIN store.factor_set s ON s.instrument_id = f.instrument_id AND s.set_no = f.set_no
      JOIN store.instrument i ON i.instrument_id = f.instrument_id
     WHERE s.is_current AND f.status = 'vendor_adjusted'
     ORDER BY i.symbol, f.ex_date`;
  return rows.map((r) => ({
    symbol: r.symbol,
    day: r.day,
    event:
      (r.kinds ?? []).map((k) => KIND_WORDS[k] ?? k).join(' and ') ||
      'move in Alpaca’s bars that its list does not name',
    factor: Number(r.factor),
  }));
}

/** The night's second part, the options, as its store version names it (N992). */
export const NIGHT_OPTIONS = 'night-options';

/** How the options part's last try went, or null before the first. */
async function lastNightOptions(sql: Sql): Promise<MarketStoreCoveragePush['nightOptions']> {
  const [row] = await sql<
    { started_at: Date; finished_at: Date; status: string; error: string | null }[]
  >`SELECT started_at, finished_at, status, detail->>'error' AS error FROM store.store_version
     WHERE kind = 'backfill' AND detail->>'dataset' = ${NIGHT_OPTIONS} AND finished_at IS NOT NULL
     ORDER BY version DESC LIMIT 1`;
  return row
    ? {
        startedAt: row.started_at.toISOString(),
        endedAt: row.finished_at.toISOString(),
        ok: row.status === 'done',
        error: row.error?.slice(0, 300) ?? null,
      }
    : null;
}

/** A night's price check as its store version keeps it (N849). */
export type StoredPriceCheck = Pick<NightlyResult, 'check' | 'again'>;

/** The newest price check a finished update kept, or null before the first. */
export async function lastPriceCheck(sql: Sql): Promise<StoredPriceCheck | null> {
  const [row] = await sql<{ prices: StoredPriceCheck }[]>`
    SELECT detail->'prices' AS prices FROM store.store_version
     WHERE status = 'done' AND detail ? 'prices' ORDER BY version DESC LIMIT 1`;
  return row?.prices ?? null;
}

/**
 * Bars within tolerance on the last `nights` price checks, oldest first (N884): the drift note's
 * baseline. Checks from before N884 carry no count and are left out.
 */
export async function recentWithin(sql: Sql, nights: number): Promise<number[]> {
  const rows = await sql<{ within: string | null }[]>`
    SELECT detail->'prices'->'check'->'known'->'tolerance'->>'within' AS within
      FROM store.store_version
     WHERE status = 'done' AND kind = 'update' AND detail ? 'prices'
     ORDER BY version DESC LIMIT ${nights}`;
  return rows.flatMap((r) => (r.within === null ? [] : [Number(r.within)])).reverse();
}

/** N911: the store's tables behind each dataset of the summary. A name ending in "_" is a prefix
 * (the monthly partitions of the minute bars). */
export const DATASET_TABLES: Record<string, readonly string[]> = {
  daily_bars: ['bar_1d_raw', 'bar_1d_adj', 'bar_1d_adj_prior', 'auction_1d_raw'],
  minute_bars: ['bar_1m_raw', 'bar_1m_raw_', 'bar_5m_raw', 'bar_5m_raw_', 'intraday_day'],
  option_daily_bars: ['option_bar_1d_raw', 'option_bar_open30_raw', 'option_contract'],
  corporate_actions: ['corporate_action'],
  adjustment_factors: ['factor', 'factor_set', 'readjustment'],
  index_history: ['index_history'],
};

/** Each dataset's size on disk from its tables' sizes (indexes and TOAST included). */
export function datasetBytes(tables: { name: string; bytes: number }[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [id, names] of Object.entries(DATASET_TABLES))
    out[id] = tables
      .filter((t) => names.some((n) => (n.endsWith('_') ? t.name.startsWith(n) : t.name === n)))
      .reduce((a, t) => a + t.bytes, 0);
  return out;
}

/** The coverage summary for the app (`market_store_coverage`), from the finished store version. */
export async function coveragePush(
  sql: Sql,
  input: { now: Date; commit: string | null; activity?: MarketStoreActivity | null },
): Promise<MarketStoreCoveragePush> {
  const version = await currentStoreVersion(sql);
  if (!version) throw new Error('The store has no finished version yet.');
  const gaps = await gapList(sql);
  const known = await unpricedEvents(sql);
  const prices = await lastPriceCheck(sql);
  const iso = (d: Date | null | undefined) => d?.toISOString() ?? null;
  const [bars] = await sql<
    { n: string; rows: string | null; first: string | null; last: string | null; at: Date | null }[]
  >`SELECT count(*) FILTER (WHERE rows > 0) AS n, sum(rows) AS rows, min(first_day)::text AS first,
           max(last_day)::text AS last, max(checked_at) AS at
      FROM store.coverage WHERE series = 'bar_1d'`;
  const [misses] = await sql<{ n: string }[]>`
    SELECT count(*) AS n FROM store.coverage
     WHERE series = 'bar_1d' AND miss_reason IS NOT NULL`;
  const [actions] = await sql<
    { n: string; rows: string; first: string | null; last: string | null; at: Date | null }[]
  >`SELECT count(DISTINCT instrument_id) AS n, count(*) AS rows, min(ex_date)::text AS first,
           max(ex_date)::text AS last, max(fetched_at) AS at FROM store.corporate_action`;
  const [factors] = await sql<
    { n: string; rows: string; first: string | null; last: string | null; at: Date | null }[]
  >`SELECT count(DISTINCT f.instrument_id) AS n, count(*) AS rows, min(f.ex_date)::text AS first,
           max(f.ex_date)::text AS last, max(f.fetched_at) AS at
      FROM store.factor f JOIN store.factor_set s
        ON s.instrument_id = f.instrument_id AND s.set_no = f.set_no AND s.is_current`;
  const [source] = await sql<{ vendor: string; feed: string }[]>`
    SELECT vendor, feed FROM store.bar_1d_raw LIMIT 1`;
  const vendor = source?.vendor ?? 'alpaca';
  const feed = source?.feed ?? null;
  const sizes = datasetBytes(
    (
      await sql<{ name: string; bytes: string }[]>`
        SELECT c.relname AS name, pg_total_relation_size(c.oid)::text AS bytes
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'store' AND c.relkind = 'r'`
    ).map((t) => ({ name: t.name, bytes: Number(t.bytes) })),
  );
  const missed = Number(misses?.n ?? 0);
  const inert = known.filter((k) => !k.affectsBars).length;
  const none = { gapCount: 0, gapSample: [] };
  const datasets: MarketStoreDatasetCoverage[] = [
    {
      id: 'daily_bars',
      label: 'Daily bars',
      vendor,
      feed,
      symbols: Number(bars?.n ?? 0),
      rows: Number(bars?.rows ?? 0),
      firstDay: bars?.first ?? null,
      lastDay: bars?.last ?? null,
      dataThrough: version.dataThrough,
      updatedAt: iso(bars?.at),
      gapCount: gaps.length,
      gapSample: gaps.slice(0, MARKET_STORE_GAP_SAMPLE_MAX).map((g) => ({
        symbol: g.symbol.slice(0, 40),
        from: g.from,
        to: g.to,
        ...(g.days.length ? { days: g.days.length } : {}),
      })),
      note: missed ? `${missed} symbols in scope have no bars at the vendor` : null,
    },
    {
      id: 'corporate_actions',
      label: 'Corporate actions',
      vendor,
      feed,
      symbols: Number(actions?.n ?? 0),
      rows: Number(actions?.rows ?? 0),
      firstDay: actions?.first ?? null,
      lastDay: actions?.last ?? null,
      dataThrough: version.dataThrough,
      updatedAt: iso(actions?.at),
      ...none,
    },
    {
      id: 'adjustment_factors',
      label: 'Adjustment factors (the store’s own)',
      vendor,
      feed,
      symbols: Number(factors?.n ?? 0),
      rows: Number(factors?.rows ?? 0),
      firstDay: factors?.first ?? null,
      lastDay: factors?.last ?? null,
      dataThrough: version.dataThrough,
      updatedAt: iso(factors?.at),
      ...none,
      knownCount: known.length,
      // Those that change bars come first, so a cut list never hides one.
      known: [...known]
        .sort((a, b) => Number(b.affectsBars) - Number(a.affectsBars))
        .slice(0, MARKET_STORE_KNOWN_MAX),
      note: known.length
        ? `${known.length} events have no price to compute a factor from; ${inert} of them change no bar held`
        : null,
    },
  ];
  // N909: the 1-minute and option bars' coverage, from the backfills' own progress rows (one per
  // stock and month, or per underlying and month), so Patterns › Setup shows what the store holds.
  const [minutes] = await sql<
    { n: string; rows: string | null; first: string | null; last: string | null; at: Date | null }[]
  >`SELECT count(DISTINCT instrument_id) AS n, sum(rows) AS rows, min(month)::text AS first,
           max(through)::text AS last, max(fetched_at) AS at
      FROM store.intraday_progress WHERE series = 'bar_1m' AND rows > 0`;
  if (minutes && Number(minutes.n) > 0)
    datasets.push({
      id: 'minute_bars',
      label: '1-minute bars',
      vendor,
      feed,
      symbols: Number(minutes.n),
      rows: Number(minutes.rows ?? 0),
      firstDay: minutes.first ? firstSessionFrom(minutes.first) : null,
      lastDay: minutes.last,
      dataThrough: minutes.last,
      updatedAt: iso(minutes.at),
      ...none,
    });
  const [options] = await sql<
    { n: string; rows: string | null; last: string | null; at: Date | null }[]
  >`SELECT count(DISTINCT underlying) AS n, sum(rows) AS rows, max(through)::text AS last,
           max(fetched_at) AS at
      FROM store.option_progress WHERE series = 'option_1d' AND rows > 0`;
  if (options && Number(options.n) > 0)
    datasets.push({
      id: 'option_daily_bars',
      label: 'Option daily bars',
      vendor,
      feed: 'opra',
      symbols: Number(options.n),
      rows: Number(options.rows ?? 0),
      firstDay: null,
      lastDay: options.last,
      dataThrough: options.last,
      updatedAt: iso(options.at),
      ...none,
      note: 'Counted by underlying; the store keeps no first day for these.',
    });
  const indices = await sql<
    { symbol: string; rows: number; first: string | null; last: string | null; at: Date }[]
  >`SELECT DISTINCT ON (symbol) symbol, rows, first_day::text AS first, last_day::text AS last,
           fetched_at AS at
      FROM store.index_history ORDER BY symbol, version DESC`;
  if (indices.length) {
    const lasts = indices.map((i) => i.last ?? '').sort();
    datasets.push({
      id: 'index_history',
      label: `Index histories (${indices.map((i) => i.symbol).join(', ')})`,
      vendor: 'core',
      feed: null,
      symbols: indices.length,
      rows: indices.reduce((a, i) => a + i.rows, 0),
      firstDay: indices.map((i) => i.first ?? '9999-12-31').sort()[0] ?? null,
      lastDay: lasts.at(-1) || null,
      dataThrough: lasts[0] || null,
      updatedAt: iso(indices.map((i) => i.at).sort((a, b) => b.getTime() - a.getTime())[0]),
      ...none,
    });
  }
  for (const d of datasets) if (d.id in sizes) d.bytes = sizes[d.id] ?? null;
  return {
    madeAt: input.now.toISOString(),
    storeVersion: String(version.version),
    storeCommit: input.commit,
    dataThrough: version.dataThrough,
    datasets,
    prices: prices && {
      ...prices.check,
      differences: prices.check.differences.slice(0, MARKET_STORE_DIFFERENCES_MAX),
    },
    activity: input.activity ?? null,
    nightOptions: await lastNightOptions(sql),
  };
}
