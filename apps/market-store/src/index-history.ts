import { createHash } from 'node:crypto';
import {
  checkPlatformIndexRequest,
  indexHistorySeries,
  INDEX_LISTINGS,
  indexListingFor,
  isIndicatorOnlyClass,
  isPlatformIndex,
  nyDate,
  platformIndexSeries,
  regularSession,
  UnsupportedBarRequestError,
  type BarRequest,
  type BarSeries,
  type HistoricalDataProvider,
  type StoredFngDay,
} from '@tm/domain';
import type { IndexMirrorSource, MirrorIndexHistory } from './cloud';
import { lastTradingDayOnOrBefore } from './coverage';
import { closeBatch, openBatch, type Sql } from './db';
import { MIRROR_FEED, MIRROR_VENDOR } from './mirror';

/**
 * The indices a strategy can watch (VIX, SPX, NDX, FNG) in the store (N834).
 * Alpaca has none of them: Railway reads Cboe's and FRED's daily files and
 * its own stored Fear & Greed days. The store copies those histories from
 * Railway through core_mirror `index_history`, so the Studio contacts no
 * further vendor, and serves them with the same code (`indexHistorySeries`,
 * `platformIndexSeries` of @tm/domain): same history, same bars.
 *
 * A row is one index's whole history and is added only when it differs from
 * the newest one held. A back test reads the newest row up to the store
 * version it recorded, as it does the adjusted bars (N825).
 */

export const INDEX_DATASET = 'index_history';

export interface HeldIndex {
  symbol: string;
  source: string;
  rows: number;
  firstDay: string | null;
  lastDay: string | null;
  /** Whether this pull brought a history the store did not hold. */
  changed: boolean;
}

export interface IndexMirrorResult {
  held: HeldIndex[];
  failed: { symbol: string; error: string }[];
}

type HeldHistory = Exclude<MirrorIndexHistory, { kind: 'error' }>;

const dayOf = (d: HeldHistory['days'][number]) => (Array.isArray(d) ? d[0] : d.date);

function rowOf(h: HeldHistory) {
  const shape =
    h.kind === 'file'
      ? {
          source: h.source,
          digest: h.digest,
          skipped: h.skipped,
          close_only: h.closeOnly,
          fred_by_design: h.fredByDesign,
        }
      : {
          source: 'cnn',
          digest: createHash('sha256').update(JSON.stringify(h.days)).digest('hex').slice(0, 16),
          skipped: 0,
          close_only: false,
          fred_by_design: false,
        };
  const dates = h.days.map(dayOf).sort();
  return {
    symbol: h.symbol,
    kind: h.kind,
    ...shape,
    first_day: dates[0] ?? null,
    last_day: dates.at(-1) ?? null,
    rows: h.days.length,
    origin_vendor: shape.source,
  };
}

/** Copies every index's history from Railway; one that Railway could not read keeps its old copy. */
export async function pullIndexHistories(
  sql: Sql,
  source: IndexMirrorSource,
  input: { version: number; quiet?: (() => Promise<void>) | undefined },
  log: (line: string) => void = () => {},
): Promise<IndexMirrorResult> {
  const batch = await openBatch(sql, {
    version: input.version,
    vendor: MIRROR_VENDOR,
    feed: MIRROR_FEED,
    endpoint: `core_mirror:${INDEX_DATASET}`,
  });
  const result: IndexMirrorResult = { held: [], failed: [] };
  let pages = 0;
  try {
    let cursor: string | undefined;
    do {
      await input.quiet?.();
      const page = await source.indexPage(cursor ? { cursor } : {});
      pages += 1;
      for (const h of page.rows) {
        if (h.kind === 'error') {
          result.failed.push({ symbol: h.symbol, error: h.error });
          continue;
        }
        const row = rowOf(h);
        const [newest] = await sql<{ digest: string; source: string }[]>`
          SELECT digest, source FROM store.index_history
          WHERE symbol = ${h.symbol} ORDER BY version DESC LIMIT 1`;
        const changed = newest?.digest !== row.digest || newest.source !== row.source;
        if (changed) {
          await sql`INSERT INTO store.index_history ${sql({
            ...row,
            version: input.version,
            days: sql.json(h.days as never) as never,
            vendor: batch.vendor,
            feed: batch.feed,
            fetched_at: batch.fetchedAt,
            batch_id: batch.batchId,
          })}`;
        }
        result.held.push({
          symbol: h.symbol,
          source: row.source,
          rows: row.rows,
          firstDay: row.first_day,
          lastDay: row.last_day,
          changed,
        });
      }
      if (page.next !== null && page.next === cursor)
        throw new Error('The index histories did not page forward');
      cursor = page.next ?? undefined;
    } while (cursor);
    await sql`
      INSERT INTO store.mirror_state (dataset, last_full_at, last_pull_at, last_batch, pages, entities)
      VALUES (${INDEX_DATASET}, now(), now(), ${batch.batchId}, ${pages}, ${result.held.length})
      ON CONFLICT (dataset) DO UPDATE SET
        last_full_at = excluded.last_full_at, last_pull_at = excluded.last_pull_at,
        last_batch = excluded.last_batch, pages = excluded.pages, entities = excluded.entities`;
    await closeBatch(sql, batch, {
      status: 'done',
      requests: pages,
      rows: result.held.filter((h) => h.changed).length,
    });
  } catch (e) {
    await closeBatch(sql, batch, { status: 'failed', requests: pages, rows: 0 }).catch(() => {});
    throw e;
  }
  log(
    `Index histories: ${result.held.map((h) => `${h.symbol} to ${h.lastDay ?? 'none'}`).join(', ') || 'none'}` +
      `${result.failed.length ? `; not copied: ${result.failed.map((f) => `${f.symbol} (${f.error})`).join(', ')}` : ''}.`,
  );
  return result;
}

/** The indices the store holds a history of. */
export async function heldIndices(sql: Sql): Promise<Set<string>> {
  const rows = await sql<{ symbol: string }[]>`SELECT DISTINCT symbol FROM store.index_history`;
  return new Set(rows.map((r) => r.symbol));
}

/**
 * The indices whose copy lacks `day`, or holds FRED's stand-in for a Cboe file
 * that could not be read. The Fear & Greed days are left out: the app no
 * longer collects them (N806).
 */
export async function indicesBehind(
  sql: Sql,
  day: string,
  only?: readonly string[],
): Promise<string[]> {
  const rows = await sql<
    { symbol: string; last_day: string | null; source: string; fred_by_design: boolean }[]
  >`SELECT DISTINCT ON (symbol) symbol, last_day::text AS last_day, source, fred_by_design
      FROM store.index_history ORDER BY symbol, version DESC`;
  const held = new Map(rows.map((r) => [r.symbol, r]));
  return INDEX_LISTINGS.filter((l) => !l.platform && (!only || only.includes(l.symbol)))
    .filter((l) => {
      const h = held.get(l.symbol);
      return !h || (h.last_day ?? '') < day || (h.source === 'fred' && !h.fred_by_design);
    })
    .map((l) => l.symbol);
}

interface StoredIndexRow {
  kind: 'file' | 'platform';
  source: 'cboe' | 'fred' | 'cnn';
  digest: string;
  skipped: number;
  close_only: boolean;
  fred_by_design: boolean;
  last_day: string | null;
  days: unknown;
}

/** Index bars from the stored histories, as Railway's index feed gives them. */
export function createIndexStoreHistory(
  sql: Sql,
  options: {
    now?: () => Date;
    /** Read the histories as they stood in this store version; null or absent: the newest. */
    asOfVersion?: () => number | null;
  } = {},
): Pick<HistoricalDataProvider, 'getBars'> {
  const now = options.now ?? (() => new Date());
  const read = async (symbol: string): Promise<StoredIndexRow> => {
    const version = options.asOfVersion?.() ?? null;
    const [row] = await sql<StoredIndexRow[]>`
      SELECT kind, source, digest, skipped, close_only, fred_by_design,
             last_day::text AS last_day, days
        FROM store.index_history
       WHERE symbol = ${symbol} ${version === null ? sql`` : sql`AND version <= ${version}`}
       ORDER BY version DESC LIMIT 1`;
    if (!row)
      throw new UnsupportedBarRequestError(
        `the Mac Studio's market store does not hold ${symbol}'s history yet. ` +
          'Its nightly update copies it from the app',
      );
    return row;
  };
  return {
    async getBars(req: BarRequest): Promise<BarSeries> {
      if (isPlatformIndex(req.assetClass, req.symbol)) {
        checkPlatformIndexRequest(req);
        const row = await read(req.symbol);
        return platformIndexSeries(row.days as StoredFngDay[], req, now());
      }
      const listing = indexListingFor(req);
      const row = await read(req.symbol);
      const at = now();
      const series = indexHistorySeries(
        listing,
        {
          days: (row.days as [string, string, string, string, string][]).map(
            ([date, open, high, low, close]) => ({ date, open, high, low, close }),
          ),
          digest: row.digest,
          source: row.source as 'cboe' | 'fred',
          skipped: row.skipped,
          closeOnly: row.close_only,
          fredByDesign: row.fred_by_design,
        },
        req,
        at,
      );
      // A run past the copy's last day would read that day's value for the days after it.
      const last = lastClosedSession(req.to, at);
      if (row.last_day && row.last_day < last)
        series.warnings.push(
          `The Mac Studio's copy of ${req.symbol} ends on ${row.last_day}: later days read its value of that day`,
        );
      return series;
    },
  };
}

/** The last NYSE session on or before `to` that has closed by `now`. */
function lastClosedSession(to: string, now: Date): string {
  const today = nyDate(now);
  let day = lastTradingDayOnOrBefore(to < today ? to : today);
  const close = regularSession(day)?.close;
  if (close && Date.parse(close) > now.getTime()) {
    const before = new Date(Date.parse(`${day}T12:00:00Z`) - 86_400_000);
    day = lastTradingDayOnOrBefore(before.toISOString().slice(0, 10));
  }
  return day;
}

/** One bar source: indices from `indices`, everything else from `stocks`. */
export function withIndexHistory(
  stocks: HistoricalDataProvider,
  indices: Pick<HistoricalDataProvider, 'getBars'>,
): HistoricalDataProvider {
  const isIndex = (r: BarRequest) => isIndicatorOnlyClass(r.assetClass);
  const getBars = (r: BarRequest) => (isIndex(r) ? indices.getBars(r) : stocks.getBars(r));
  const settled = (r: BarRequest) =>
    getBars(r).catch((e: unknown) => (e instanceof Error ? e : new Error(String(e))));
  return {
    id: stocks.id,
    intervals: stocks.intervals,
    getBars,
    async getBarsMany(requests) {
      const rest = requests.filter((r) => !isIndex(r));
      const many = stocks.getBarsMany
        ? await stocks.getBarsMany(rest)
        : await Promise.all(rest.map(settled));
      let next = 0;
      return Promise.all(
        requests.map((r) => (isIndex(r) ? settled(r) : (many[next++] as BarSeries | Error))),
      );
    },
  };
}
