import { createHash } from 'node:crypto';
import type { InstrumentRef } from '@tm/backtest';
import type {
  CboeDay,
  DealSignal,
  EarningsSignal,
  FundamentalObservation,
  IndexHistory,
  MlPrediction,
  OptionSignal,
  RatePoint,
  ScheduledEarnings,
  SeriesPoint,
  ShortInterestPoint,
  StoredFngDay,
} from '@tm/domain';
import { FNG_SYMBOL, INDEX_LISTINGS, RATE_SERIES } from '@tm/domain';
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { instrumentRefs } from './backtests';
import type { Database, Transaction } from './client';
import { loadEventData, loadRateSeries, loadRates } from './events';
import { loadFundamentals } from './fundamentals';
import { listMlModelRows, loadMlPredictions, type MlModelRow } from './ml';
import { loadOptionSignals } from './options';
import { loadSentimentDays } from './sentiment';
import { loadShortInterest } from './short-interest';

/**
 * The mirror of Core's non-bar inputs to the Mac Studio's market-data store
 * (ADR 0223 decision 7, N816). The store asks through the Local Companion's
 * outbound fetch (`core_mirror`); the worker answers one bounded page at a
 * time with the very functions a Railway back test calls (loadEventData,
 * loadOptionSignals, loadFundamentals, loadMlPredictions, instrumentRefs…), so
 * what the Studio's back tests read equals what Railway's read. No database
 * port is opened and nothing connects to the Studio.
 *
 * Paging and the nightly pull:
 *  - Without `updatedSince` the pull is `full`: page through with `next` until
 *    it is null, then replace the whole dataset with the union of the pages.
 *  - With `updatedSince` the pull is `changed`: only the entities (instrument,
 *    company, model × instrument) with a row recorded since then are listed,
 *    each with its whole current list; replace each listed entity's rows.
 *    Datasets that cannot tell what changed (membership) answer `full`.
 *    Deletions Core makes (option history past its retention, superseded ML
 *    runs dropping an instrument, merged deals) reach the store in changed
 *    pulls only where the stamp moves, so a weekly full pull reconciles; the
 *    page digests show where the two copies differ. Not for recorded option
 *    chains: the store keeps what Core's retention deletes, and compares the
 *    counts of `option_chain_days` instead of pulling them whole (N991).
 *  - Each page is read in one repeatable-read, read-only transaction and
 *    carries `asOf` (the database clock at the read) and `nextUpdatedSince`
 *    (asOf less an overlap, for rows committed late): keep the first page's
 *    nextUpdatedSince as the next night's updatedSince.
 */

export const CORE_MIRROR_DATASETS = [
  'instruments',
  'group_membership',
  'earnings',
  'deals',
  'rates',
  'short_interest',
  'option_signals',
  'fundamentals',
  'ml_predictions',
  // N818: Railway's recorded option chains (Research Store), which cannot be fetched again.
  'option_chains',
  // N991: what Railway holds of them, a line per underlying and day, to compare with a copy.
  'option_chain_days',
  // N834: the indices' daily histories as Railway's back tests read them (VIX, SPX, NDX, FNG).
  'index_history',
] as const;
export type CoreMirrorDataset = (typeof CORE_MIRROR_DATASETS)[number];

/** The rows' shape; bumped when any dataset's row shape changes. */
export const CORE_MIRROR_FORMAT = 1;
/** Entities in one page, so an answer stays a few MB. A request may ask for fewer. */
export const CORE_MIRROR_PAGE: Record<CoreMirrorDataset, number> = {
  instruments: 1000,
  group_membership: 5000,
  earnings: 200,
  deals: 200,
  rates: 1,
  short_interest: 100,
  option_signals: 10,
  fundamentals: 5,
  ml_predictions: 25,
  option_chains: 50,
  option_chain_days: 5000,
  index_history: 1,
};
/**
 * option_chains: contract rows in one page at most (a page holds whole
 * underlying-days, so one big chain may pass it alone). About 120 bytes a row
 * as JSON tuples: a page stays a few MB.
 */
export const CORE_MIRROR_CHAIN_ROWS = 20_000;
/**
 * option_chains changed pulls also resend every underlying-day from this many
 * days before `updatedSince`: the app's own IV and greeks (iv_calc…) are
 * filled into a stored day later without a new stamp.
 */
export const CORE_MIRROR_CHAIN_RESEND_DAYS = 10;
/** How far nextUpdatedSince reaches back before asOf, for rows committed after a stamp was taken. */
export const CORE_MIRROR_OVERLAP_MS = 15 * 60_000;

export const CoreMirrorRequest = z.object({
  dataset: z.enum(CORE_MIRROR_DATASETS),
  /** The previous page's `next`; absent for the first page. */
  cursor: z.string().min(1).max(200).optional(),
  /** Only entities with a row recorded after this instant (the last pull's nextUpdatedSince). */
  updatedSince: z.iso.datetime({ offset: true }).optional(),
  /** Fewer entities than the dataset's page. */
  limit: z.number().int().min(1).max(5000).optional(),
  /** option_chains only (N991): these underlying-days and no others, [day, underlying id] each. */
  days: z
    .array(z.tuple([z.iso.date(), z.uuid()]))
    .min(1)
    .max(CORE_MIRROR_PAGE.option_chains)
    .optional(),
});
export type CoreMirrorRequest = z.infer<typeof CoreMirrorRequest>;

export type MirrorInstrumentRow = {
  id: string;
  assetClass: string;
  symbol: string;
  venue: string;
  currency: string;
  displayName: string;
  kind: string;
  tickSize: string;
  lotSize: string;
  multiplier: string;
  underlyingId: string | null;
  expiry: string | null;
  strike: string | null;
  optionRight: string | null;
  futureRoot: string | null;
  contractMonth: string | null;
  providerIds: unknown;
  shortable: boolean | null;
  isDemo: boolean;
  createdAt: string;
  updatedAt: string;
  /** What a back test's market view holds for it (instrumentRefs). */
  ref: InstrumentRef | null;
};

export type MirrorMembershipRow = {
  groupId: string;
  symbol: string;
  instrumentId: string | null;
  fromDate: string;
  toDate: string | null;
  source: string;
  recordedAt: string;
};

export interface MirrorFundamentalsRow {
  cik: number;
  /** The ticker the company was last synced under (the back test maps tickers to CIKs by SEC's list). */
  symbol: string;
  syncedAt: string;
  status: string;
  observations: FundamentalObservation[];
}

/**
 * One contract of a recorded chain, as a tuple in `MIRROR_CHAIN_COLUMNS` order:
 * numbers as decimal text, exactly as stored.
 */
export type MirrorChainContract = [
  occSymbol: string | null,
  expiry: string,
  strike: string,
  right: string,
  bid: string | null,
  ask: string | null,
  last: string | null,
  volume: number | null,
  openInterest: number | null,
  openInterestDate: string | null,
  iv: string | null,
  delta: string | null,
  gamma: string | null,
  vega: string | null,
  theta: string | null,
  rho: string | null,
  theo: string | null,
  ivCalc: string | null,
  deltaCalc: string | null,
  gammaCalc: string | null,
];
export const MIRROR_CHAIN_COLUMNS = [
  'occSymbol',
  'expiry',
  'strike',
  'right',
  'bid',
  'ask',
  'last',
  'volume',
  'openInterest',
  'openInterestDate',
  'iv',
  'delta',
  'gamma',
  'vega',
  'theta',
  'rho',
  'theo',
  'ivCalc',
  'deltaCalc',
  'gammaCalc',
] as const;

/** One underlying's recorded chain on one day (option_chain_snapshot with its contracts). */
export interface MirrorOptionChainRow {
  underlyingId: string;
  /** The underlying's symbol in Core now; null if Core no longer lists it. */
  symbol: string | null;
  asOfDate: string;
  /** Where Railway took the chain from (option_chain_snapshot.source and .feed). */
  source: string;
  feed: string;
  underlyingClose: string | null;
  fileTimestamp: string;
  fetchedAt: string;
  dataVersion: string;
  contracts: MirrorChainContract[];
}

/**
 * What Railway holds of one underlying's chain on one day (N991): its contracts counted, and when
 * it was recorded. A copy that holds the same is not pulled again.
 */
export type MirrorChainDayCount = [
  asOfDate: string,
  underlyingId: string,
  contracts: number,
  fetchedAt: string,
];

/** One day of an index's history: [date, open, high, low, close], decimals as in the file. */
export type MirrorIndexDay = [date: string, open: string, high: string, low: string, close: string];

/**
 * An index's whole daily history (N834), as the feed that serves Railway's
 * back tests holds it (Cboe's file, or FRED's), or the app's own stored days
 * for a platform index (FNG). `error`: Railway could not read it now, so the
 * store keeps the copy it has.
 */
export type MirrorIndexHistoryRow = { symbol: string } & (
  | ({ kind: 'file'; days: MirrorIndexDay[] } & Omit<IndexHistory, 'days'>)
  | { kind: 'platform'; days: StoredFngDay[] }
  | { kind: 'error'; error: string }
);

/** An index's history from the worker's feed; the dataset is refused where there is none. */
export type IndexHistoryReader = (providerId: string) => Promise<IndexHistory>;

const indexDay = (d: CboeDay): MirrorIndexDay => [d.date, d.open, d.high, d.low, d.close];

export interface CoreMirrorRows {
  instruments: MirrorInstrumentRow[];
  group_membership: MirrorMembershipRow[];
  /** [instrumentId, what loadEventData gives a back test reading earnings.*] */
  earnings: [string, { earnings: EarningsSignal[]; calendar: ScheduledEarnings[] }][];
  deals: [string, DealSignal[]][];
  rates: { rates: RatePoint[]; rateSeries: [string, SeriesPoint[]][] }[];
  short_interest: [string, ShortInterestPoint[]][];
  option_signals: [string, OptionSignal[]][];
  fundamentals: MirrorFundamentalsRow[];
  /** [modelKey, instrumentId, active-run predictions as loadMlPredictions gives them] */
  ml_predictions: [string, string, MlPrediction[]][];
  option_chains: MirrorOptionChainRow[];
  option_chain_days: MirrorChainDayCount[];
  index_history: MirrorIndexHistoryRow[];
}

export interface CoreMirrorMeta {
  /** deals: the first day the deal tracker covers (loadEventData's dealsFrom). */
  dealsFrom?: string | null;
  /** ml_predictions: the registered models as the cloud lists them. */
  models?: MlModelRow[];
}

export interface CoreMirrorAnswer<D extends CoreMirrorDataset = CoreMirrorDataset> {
  dataset: D;
  format: typeof CORE_MIRROR_FORMAT;
  /** full: replace the dataset with the pages' union; changed: replace each listed entity. */
  mode: 'full' | 'changed';
  updatedSince: string | null;
  /** The database clock when this page was read. */
  asOf: string;
  /** The updatedSince for the next pull (asOf less CORE_MIRROR_OVERLAP_MS). */
  nextUpdatedSince: string;
  /** The cursor for the next page; null on the last one. */
  next: string | null;
  /** Entities in this page (instruments, periods, companies, model × instrument pairs, days). */
  count: number;
  /** On the first page: entities in the whole pull, where cheap to count. */
  total?: number;
  /** sha256 of the page's rows as JSON: the same rows give the same digest. */
  digest: string;
  rows: CoreMirrorRows[D];
  meta?: CoreMirrorMeta;
}

export class MirrorRequestRefused extends Error {}

const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const dayRe = /^\d{4}-\d{2}-\d{2}$/;

function uuidCursor(cursor: string | undefined): string | undefined {
  if (cursor === undefined) return undefined;
  if (!uuidRe.test(cursor)) throw new MirrorRequestRefused('The cursor does not fit this dataset');
  return cursor;
}

const digestOf = (rows: unknown) => createHash('sha256').update(JSON.stringify(rows)).digest('hex');

/** A chain page's cursor: the last underlying-day before it. */
function chainCursor(cursor: string | undefined): { day: string; id: string } | undefined {
  if (cursor === undefined) return undefined;
  const [day, id, extra] = cursor.split('|');
  if (!day || !dayRe.test(day) || !id || !uuidRe.test(id) || extra !== undefined)
    throw new MirrorRequestRefused('The cursor does not fit this dataset');
  return { day, id };
}

/** The instruments with rows in an instrument-keyed dataset, in id order, one page. */
async function instrumentPage(
  tx: Transaction,
  has: SQL,
  cursor: string | undefined,
  limit: number,
  first: boolean,
): Promise<{ ids: string[]; next: string | null; total?: number }> {
  const rows = await tx.execute<{ id: string }>(sql`
    select i.id::text as id from instrument i
    where (${has}) ${cursor ? sql`and i.id > ${cursor}::uuid` : sql``}
    order by i.id limit ${limit + 1}`);
  const ids = rows.map((r) => r.id).slice(0, limit);
  const next = rows.length > limit ? (ids.at(-1) ?? null) : null;
  if (!first) return { ids, next };
  const [n] = await tx.execute<{ n: number }>(
    sql`select count(*)::int as n from instrument i where (${has})`,
  );
  return { ids, next, total: n?.n ?? 0 };
}

/** What "has rows" (full) or "has rows recorded since" (changed) means per instrument-keyed dataset. */
function instrumentCondition(dataset: CoreMirrorDataset, since: string | undefined): SQL {
  const after = (col: string) => (since ? sql`and ${sql.raw(col)} > ${since}::timestamptz` : sql``);
  switch (dataset) {
    case 'earnings':
      return since
        ? sql`exists (select 1 from earnings_release r where r.symbol = i.symbol ${after('r.recorded_at')})
           or exists (select 1 from earnings_sue s where s.symbol = i.symbol ${after('s.computed_at')})
           or exists (select 1 from earnings_calendar c where c.symbol = i.symbol
                        and (c.last_seen_at > ${since}::timestamptz or c.first_seen_at > ${since}::timestamptz))`
        : sql`exists (select 1 from earnings_release r where r.symbol = i.symbol)
           or exists (select 1 from earnings_calendar c where c.symbol = i.symbol)`;
    case 'deals':
      // A merged deal moves to the kept one: in a changed pull its target is listed too.
      return since
        ? sql`exists (select 1 from deal_event d where d.target_symbol = i.symbol
                        and (d.last_updated > ${since}::timestamptz or d.checked_at > ${since}::timestamptz))`
        : sql`exists (select 1 from deal_event d where d.target_symbol = i.symbol and d.merged_into is null)`;
    case 'short_interest':
      return sql`exists (select 1 from short_interest s where s.instrument_id = i.id ${after('s.recorded_at')})`;
    case 'option_signals':
      return sql`exists (select 1 from option_daily_signal s where s.underlying_id = i.id ${after('s.computed_at')})`;
    case 'instruments':
      return since
        ? sql`i.updated_at > ${since}::timestamptz or i.created_at > ${since}::timestamptz`
        : sql`true`;
    default:
      throw new Error(`${dataset} is not keyed by instrument`);
  }
}

const eventReads = (ids: readonly string[], metric: string) =>
  new Map(ids.map((id) => [id, new Set([metric])]));

/** One index a page, in the listings' order; `row` is null for the platform index read from Core. */
interface IndexPage {
  row: MirrorIndexHistoryRow | null;
  next: string | null;
}

async function indexPage(
  cursor: string | undefined,
  read: IndexHistoryReader | undefined,
): Promise<IndexPage> {
  if (!read) throw new MirrorRequestRefused('The index histories are not set up on this server');
  const at = cursor === undefined ? 0 : INDEX_LISTINGS.findIndex((l) => l.symbol === cursor) + 1;
  const listing = at === 0 && cursor !== undefined ? undefined : INDEX_LISTINGS[at];
  if (!listing) throw new MirrorRequestRefused('The cursor does not fit this dataset');
  const next = at + 1 < INDEX_LISTINGS.length ? listing.symbol : null;
  if (listing.platform) return { row: null, next };
  const { symbol } = listing;
  try {
    const { days, ...history } = await read(listing.providerId);
    return { row: { symbol, kind: 'file', ...history, days: days.map(indexDay) }, next };
  } catch (e) {
    const error = (e instanceof Error ? e.message : String(e)).slice(0, 300);
    return { row: { symbol, kind: 'error', error }, next };
  }
}

async function readPage(
  tx: Transaction,
  request: CoreMirrorRequest,
  research: ResearchReader,
  indexRow: IndexPage | undefined,
): Promise<
  Omit<CoreMirrorAnswer, 'format' | 'updatedSince' | 'asOf' | 'nextUpdatedSince' | 'digest'>
> {
  const { dataset, cursor } = request;
  const since = request.updatedSince;
  const limit = Math.min(request.limit ?? CORE_MIRROR_PAGE[dataset], CORE_MIRROR_PAGE[dataset]);
  const first = cursor === undefined;
  const mode = since ? ('changed' as const) : ('full' as const);
  switch (dataset) {
    case 'index_history': {
      // Read before the transaction (a download must not hold one open); FNG is Core's own table.
      if (!indexRow) throw new Error('The index history was not read');
      const { row, next } = indexRow;
      const rows: MirrorIndexHistoryRow[] = [
        row ?? {
          symbol: FNG_SYMBOL,
          kind: 'platform',
          days: await loadSentimentDays(tx, '1900-01-01', '9999-12-31'),
        },
      ];
      return {
        dataset,
        mode: 'full',
        next,
        count: rows.length,
        total: INDEX_LISTINGS.length,
        rows,
      };
    }
    case 'instruments': {
      const page = await instrumentPage(
        tx,
        instrumentCondition(dataset, since),
        uuidCursor(cursor),
        limit,
        first,
      );
      const refs = await instrumentRefs(tx, page.ids);
      const rows = page.ids.length
        ? await tx.execute<Omit<MirrorInstrumentRow, 'ref'>>(sql`
            select id::text as "id", asset_class::text as "assetClass", symbol, venue,
              currency::text as currency, display_name as "displayName", kind::text as kind,
              tick_size::text as "tickSize", lot_size::text as "lotSize", multiplier::text as multiplier,
              underlying_id::text as "underlyingId", expiry::text as expiry, strike::text as strike,
              option_right::text as "optionRight", future_root as "futureRoot",
              contract_month::text as "contractMonth", provider_ids as "providerIds", shortable,
              is_demo as "isDemo",
              to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "createdAt",
              to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "updatedAt"
            from instrument
            where id in (${sql.join(
              page.ids.map((id) => sql`${id}::uuid`),
              sql`, `,
            )})
            order by id`)
        : [];
      return {
        dataset,
        mode,
        next: page.next,
        count: rows.length,
        ...(page.total !== undefined ? { total: page.total } : {}),
        rows: rows.map((r) => ({ ...r, ref: refs.get(r.id) ?? null })),
      };
    }
    case 'group_membership': {
      // Membership sync may replace periods, which no stamp shows: always the whole list.
      let after: SQL = sql``;
      if (cursor !== undefined) {
        const [groupId, symbol, fromDate, extra] = cursor.split('|');
        if (!groupId || !symbol || !fromDate || extra !== undefined || !dayRe.test(fromDate))
          throw new MirrorRequestRefused('The cursor does not fit this dataset');
        after = sql`where (group_id, symbol, from_date) > (${groupId}, ${symbol}, ${fromDate}::date)`;
      }
      const rows = await tx.execute<MirrorMembershipRow>(sql`
        select group_id as "groupId", symbol, instrument_id::text as "instrumentId",
          from_date::text as "fromDate", to_date::text as "toDate", source,
          to_char(recorded_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "recordedAt"
        from group_membership_period ${after}
        order by group_id, symbol, from_date limit ${limit + 1}`);
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      let total: number | undefined;
      if (first) {
        const [n] = await tx.execute<{ n: number }>(
          sql`select count(*)::int as n from group_membership_period`,
        );
        total = n?.n ?? 0;
      }
      return {
        dataset,
        mode: 'full',
        next:
          rows.length > limit && last ? `${last.groupId}|${last.symbol}|${last.fromDate}` : null,
        count: page.length,
        ...(total !== undefined ? { total } : {}),
        rows: [...page],
      };
    }
    case 'earnings':
    case 'deals':
    case 'short_interest':
    case 'option_signals': {
      const page = await instrumentPage(
        tx,
        instrumentCondition(dataset, since),
        uuidCursor(cursor),
        limit,
        first,
      );
      const base = {
        dataset,
        mode,
        next: page.next,
        count: page.ids.length,
        ...(page.total !== undefined ? { total: page.total } : {}),
      };
      if (dataset === 'earnings') {
        const data = await loadEventData(tx, eventReads(page.ids, 'earnings.mirror'));
        return {
          ...base,
          rows: page.ids.map((id): CoreMirrorRows['earnings'][number] => [
            id,
            {
              earnings: [...(data.earnings.get(id) ?? [])],
              calendar: [...(data.calendar.get(id) ?? [])],
            },
          ]),
        };
      }
      if (dataset === 'deals') {
        const data = await loadEventData(tx, eventReads(page.ids, 'deals.mirror'));
        return {
          ...base,
          rows: page.ids.map((id): [string, DealSignal[]] => [id, [...(data.deals.get(id) ?? [])]]),
          meta: { dealsFrom: data.dealsFrom ?? null },
        };
      }
      if (dataset === 'short_interest') {
        const data = await loadShortInterest(tx, page.ids);
        return {
          ...base,
          rows: page.ids.map((id): [string, ShortInterestPoint[]] => [id, data.get(id) ?? []]),
        };
      }
      const data = await loadOptionSignals(tx, page.ids);
      return {
        ...base,
        rows: page.ids.map((id): [string, OptionSignal[]] => [id, data.get(id) ?? []]),
      };
    }
    case 'rates': {
      if (cursor !== undefined) throw new MirrorRequestRefused('Rates come in one page');
      if (since) {
        const [moved] = await tx.execute<{ n: number }>(
          sql`select count(*)::int as n from rates_daily where recorded_at > ${since}::timestamptz`,
        );
        if ((moved?.n ?? 0) === 0)
          return { dataset, mode: 'changed', next: null, count: 0, rows: [] };
      }
      // Any change sends every day: a back test reads the whole series.
      const rates = await loadRates(tx);
      const series = await loadRateSeries(
        tx,
        RATE_SERIES.map((s) => s.metric),
      );
      return {
        dataset,
        mode: 'full',
        next: null,
        count: rates.length,
        rows: [{ rates, rateSeries: [...series] }],
      };
    }
    case 'fundamentals': {
      let after: number | undefined;
      if (cursor !== undefined) {
        if (!/^\d{1,10}$/.test(cursor))
          throw new MirrorRequestRefused('The cursor does not fit this dataset');
        after = Number(cursor);
      }
      const where = sql.join(
        [
          since ? sql`synced_at > ${since}::timestamptz` : undefined,
          after !== undefined ? sql`cik > ${after}` : undefined,
        ].filter((s): s is SQL => s !== undefined),
        sql` and `,
      );
      const companies = await tx.execute<{
        cik: number;
        symbol: string;
        synced_at: string;
        status: string;
      }>(sql`
        select cik, symbol,
          to_char(synced_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as synced_at, status
        from fundamental_company ${since || after !== undefined ? sql`where ${where}` : sql``}
        order by cik limit ${limit + 1}`);
      const page = companies.slice(0, limit);
      const observations = await loadFundamentals(
        tx,
        page.map((c) => c.cik),
      );
      let total: number | undefined;
      if (first) {
        const [n] = await tx.execute<{ n: number }>(
          sql`select count(*)::int as n from fundamental_company ${since ? sql`where synced_at > ${since}::timestamptz` : sql``}`,
        );
        total = n?.n ?? 0;
      }
      const last = page.at(-1);
      return {
        dataset,
        mode,
        next: companies.length > limit && last ? String(last.cik) : null,
        count: page.length,
        ...(total !== undefined ? { total } : {}),
        rows: page.map((c) => ({
          cik: c.cik,
          symbol: c.symbol,
          syncedAt: c.synced_at,
          status: c.status,
          observations: observations.get(c.cik) ?? [],
        })),
      };
    }
    case 'option_chains': {
      const after = chainCursor(cursor);
      const page = await research((r) => readChainPage(r, after, since, limit, request.days));
      const ids = [...new Set(page.rows.map((x) => x.underlyingId))];
      const symbols = ids.length
        ? new Map(
            (
              await tx.execute<{ id: string; symbol: string }>(sql`
                select id::text as id, symbol from instrument
                where id in (${sql.join(
                  ids.map((id) => sql`${id}::uuid`),
                  sql`, `,
                )})`)
            ).map((x) => [x.id, x.symbol]),
          )
        : new Map<string, string>();
      return {
        dataset,
        mode,
        next: page.next,
        count: page.rows.length,
        rows: page.rows.map((x) => ({ ...x, symbol: symbols.get(x.underlyingId) ?? null })),
      };
    }
    case 'option_chain_days': {
      const after = chainCursor(cursor);
      const found = await research((r) =>
        r.execute<{ day: string; id: string; n: number; at: string }>(sql`
          select s.as_of_date::text as day, s.underlying_id::text as id, count(*)::int as n,
                 ${utcText(sql`max(s.fetched_at)`)} as at
            from option_chain_snapshot s
            ${after ? sql`where (s.as_of_date, s.underlying_id) > (${after.day}::date, ${after.id}::uuid)` : sql``}
           group by s.as_of_date, s.underlying_id
           order by s.as_of_date, s.underlying_id
           limit ${limit + 1}`),
      );
      const page = found.slice(0, limit);
      const last = page.at(-1);
      return {
        dataset,
        mode: 'full',
        next: found.length > limit && last ? `${last.day}|${last.id}` : null,
        count: page.length,
        rows: page.map((x): MirrorChainDayCount => [x.day, x.id, x.n, x.at]),
      };
    }
    case 'ml_predictions': {
      // Pages walk the models in key order and, within one, its instruments in id order.
      let modelKey: string | undefined;
      let afterId: string | undefined;
      if (cursor !== undefined) {
        const [key, id, extra] = cursor.split('|');
        if (!key || extra !== undefined || (id !== '' && !uuidRe.test(id ?? '')))
          throw new MirrorRequestRefused('The cursor does not fit this dataset');
        modelKey = key;
        afterId = id || undefined;
      }
      const models = await listMlModelRows(tx, false);
      const changedModels = since
        ? new Set(
            (
              await tx.execute<{ model_key: string }>(sql`
                select distinct m.model_key from ml_model_run r join ml_model m on m.id = r.model_id
                where r.created_at > ${since}::timestamptz or r.superseded_at > ${since}::timestamptz`)
            ).map((r) => r.model_key),
          )
        : undefined;
      const keys = models
        .map((m) => m.modelKey)
        .filter((k) => !changedModels || changedModels.has(k))
        .sort();
      const key = modelKey ?? keys[0];
      const meta = { models };
      if (key === undefined || (modelKey !== undefined && !keys.includes(modelKey)))
        return { dataset, mode, next: null, count: 0, rows: [], meta };
      // A changed pull lists instruments of superseded runs too, so one left
      // with no active score comes back with an empty list.
      const ids = (
        await tx.execute<{ id: string }>(sql`
          select distinct p.instrument_id::text as id from ml_prediction p
          where p.model_run_id in (
            select r.id from ml_model_run r join ml_model m on m.id = r.model_id
            where m.model_key = ${key} ${since ? sql`` : sql`and r.status = 'active'`})
            ${afterId ? sql`and p.instrument_id > ${afterId}::uuid` : sql``}
          order by 1 limit ${limit + 1}`)
      ).map((r) => r.id);
      const page = ids.slice(0, limit);
      const preds = (await loadMlPredictions(tx, new Map([[key, new Set(page)]]))).get(key);
      const nextKey = keys[keys.indexOf(key) + 1];
      const next =
        ids.length > limit ? `${key}|${page.at(-1)}` : nextKey !== undefined ? `${nextKey}|` : null;
      return {
        dataset,
        mode,
        next,
        count: page.length,
        rows: page.map((id): [string, string, MlPrediction[]] => [key, id, preds?.get(id) ?? []]),
        meta,
      };
    }
  }
}

/** An instant as ISO text in UTC, to the microsecond. */
const utcText = (at: SQL) =>
  sql`to_char(${at} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** Runs a read on the Research Store (its own read-only snapshot) or in Core's transaction. */
type ResearchReader = <T>(fn: (tx: Transaction) => Promise<T>) => Promise<T>;

/**
 * One page of recorded chains (N818): whole underlying-days in (date,
 * underlying) order, up to CORE_MIRROR_PAGE.option_chains of them and
 * CORE_MIRROR_CHAIN_ROWS contract rows (at least one day a page). A changed
 * pull lists the days fetched since `since`, and every day from
 * CORE_MIRROR_CHAIN_RESEND_DAYS before it (later IV fills carry no stamp).
 * `only` lists the named underlying-days and no others (N991).
 */
async function readChainPage(
  tx: Transaction,
  after: { day: string; id: string } | undefined,
  since: string | undefined,
  limit: number,
  only?: readonly [day: string, id: string][],
): Promise<{ rows: Omit<MirrorOptionChainRow, 'symbol'>[]; next: string | null }> {
  const where = sql.join(
    [
      after
        ? sql`(s.as_of_date, s.underlying_id) > (${after.day}::date, ${after.id}::uuid)`
        : undefined,
      since
        ? sql`(s.fetched_at > ${since}::timestamptz
               or s.as_of_date >= (${since}::timestamptz)::date - ${CORE_MIRROR_CHAIN_RESEND_DAYS}::int)`
        : undefined,
      only
        ? sql`(s.as_of_date, s.underlying_id) in (${sql.join(
            only.map(([day, id]) => sql`(${day}::date, ${id}::uuid)`),
            sql`, `,
          )})`
        : undefined,
    ].filter((x): x is SQL => x !== undefined),
    sql` and `,
  );
  const keys = await tx.execute<{ day: string; id: string; n: number }>(sql`
    select s.as_of_date::text as day, s.underlying_id::text as id, count(*)::int as n
      from option_chain_snapshot s
      ${after || since || only ? sql`where ${where}` : sql``}
     group by s.as_of_date, s.underlying_id
     order by s.as_of_date, s.underlying_id
     limit ${limit + 1}`);
  const chosen: { day: string; id: string }[] = [];
  let rows = 0;
  for (const k of keys.slice(0, limit)) {
    if (chosen.length > 0 && rows + k.n > CORE_MIRROR_CHAIN_ROWS) break;
    chosen.push(k);
    rows += k.n;
  }
  const more = keys.length > chosen.length;
  const last = chosen.at(-1);
  if (!chosen.length) return { rows: [], next: null };
  const data = await tx.execute<{
    underlying_id: string;
    as_of_date: string;
    source: string;
    feed: string;
    underlying_close: string | null;
    file_timestamp: string;
    fetched_at: string;
    data_version: string;
    occ_symbol: string | null;
    expiry: string;
    strike: string;
    right: string;
    bid: string | null;
    ask: string | null;
    last: string | null;
    volume: number | null;
    open_interest: number | null;
    open_interest_date: string | null;
    iv: string | null;
    delta: string | null;
    gamma: string | null;
    vega: string | null;
    theta: string | null;
    rho: string | null;
    theo: string | null;
    iv_calc: string | null;
    delta_calc: string | null;
    gamma_calc: string | null;
  }>(sql`
    select s.underlying_id::text as underlying_id, s.as_of_date::text as as_of_date, s.source, s.feed,
      s.underlying_close::text as underlying_close,
      ${utcText(sql`s.file_timestamp`)} as file_timestamp,
      ${utcText(sql`s.fetched_at`)} as fetched_at,
      s.data_version, c.occ_symbol, c.expiry::text as expiry, c.strike::text as strike,
      c.right::text as right, s.bid::text as bid, s.ask::text as ask, s.last::text as last,
      s.volume, s.open_interest, s.open_interest_date::text as open_interest_date,
      s.iv::text as iv, s.delta::text as delta, s.gamma::text as gamma, s.vega::text as vega,
      s.theta::text as theta, s.rho::text as rho, s.theo::text as theo,
      s.iv_calc::text as iv_calc, s.delta_calc::text as delta_calc, s.gamma_calc::text as gamma_calc
    from option_chain_snapshot s join option_contract c on c.id = s.contract_id
    where (s.as_of_date, s.underlying_id) in (${sql.join(
      chosen.map((k) => sql`(${k.day}::date, ${k.id}::uuid)`),
      sql`, `,
    )})
    order by s.as_of_date, s.underlying_id, c.expiry, c.strike, c.right`);
  const out = new Map<string, Omit<MirrorOptionChainRow, 'symbol'>>();
  for (const d of data) {
    const key = `${d.as_of_date}|${d.underlying_id}`;
    let day = out.get(key);
    if (!day) {
      day = {
        underlyingId: d.underlying_id,
        asOfDate: d.as_of_date,
        source: d.source,
        feed: d.feed,
        underlyingClose: d.underlying_close,
        fileTimestamp: d.file_timestamp,
        fetchedAt: d.fetched_at,
        dataVersion: d.data_version,
        contracts: [],
      };
      out.set(key, day);
    }
    // The newest of its rows, as option_chain_days counts it.
    if (d.fetched_at > day.fetchedAt) day.fetchedAt = d.fetched_at;
    day.contracts.push([
      d.occ_symbol,
      d.expiry,
      d.strike,
      d.right,
      d.bid,
      d.ask,
      d.last,
      d.volume,
      d.open_interest,
      d.open_interest_date,
      d.iv,
      d.delta,
      d.gamma,
      d.vega,
      d.theta,
      d.rho,
      d.theo,
      d.iv_calc,
      d.delta_calc,
      d.gamma_calc,
    ]);
  }
  return {
    rows: chosen.map((k) => out.get(`${k.day}|${k.id}`)).filter((x) => x !== undefined),
    next: more && last ? `${last.day}|${last.id}` : null,
  };
}

/**
 * One page of a mirrored dataset, read as Railway's back tests read it (N816).
 * Read with the worker's login (fundamentals are granted to it alone).
 * `research`: the Research Store, where the recorded option chains live (ADR
 * 0115); without it they are read from Core (a Core that still holds them).
 */
export async function readCoreMirrorPage(
  db: Database,
  request: CoreMirrorRequest,
  options: {
    research?: Database | undefined;
    /** index_history (N834): the worker's index feed. */
    indexHistory?: IndexHistoryReader | undefined;
  } = {},
): Promise<CoreMirrorAnswer> {
  const parsed = CoreMirrorRequest.parse(request);
  const indexRow =
    parsed.dataset === 'index_history'
      ? await indexPage(parsed.cursor, options.indexHistory)
      : undefined;
  return db.transaction(
    async (tx) => {
      const [clock] = await tx.execute<{ ms: number }>(
        sql`select (extract(epoch from now()) * 1000)::float8 as ms`,
      );
      const asOfMs = Math.floor(Number(clock?.ms ?? Date.now()));
      const research: ResearchReader = options.research
        ? (fn) =>
            (options.research as Database).transaction(fn, {
              isolationLevel: 'repeatable read',
              accessMode: 'read only',
            })
        : (fn) => fn(tx);
      const page = await readPage(tx, parsed, research, indexRow);
      return {
        ...page,
        format: CORE_MIRROR_FORMAT,
        updatedSince: parsed.updatedSince ?? null,
        asOf: new Date(asOfMs).toISOString(),
        nextUpdatedSince: new Date(asOfMs - CORE_MIRROR_OVERLAP_MS).toISOString(),
        digest: digestOf(page.rows),
      } as CoreMirrorAnswer;
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}
