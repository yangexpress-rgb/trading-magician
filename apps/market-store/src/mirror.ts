import { closeBatch, openBatch, type Sql } from './db';
import type { ChainMirrorSource, MirrorChainDay } from './cloud';
import { insertParts } from './util';

/**
 * The nightly mirror of Railway's recorded option chains (ADR 0223 decision
 * 7, N818): the CBOE or Alpaca chains Railway records each evening because
 * they cannot be fetched again. Pulled page by page through core_mirror
 * `option_chains`; each underlying-day replaces the store's copy of it.
 *
 * Rows carry the cloud's tag (vendor `tm-cloud`, feed `core-mirror`) and keep
 * the chain's own source, feed, file time, fetch time and data version; the
 * market-data vendor behind the chain is `origin_vendor`, which the deletion
 * drill reads, so an Alpaca-sourced chain is deleted with Alpaca's rows.
 *
 * Changed pulls start from the last pull's `nextUpdatedSince`; `full` pulls
 * (the first, or `--full`) replace the whole table with what they listed.
 */

export const MIRROR_VENDOR = 'tm-cloud';
export const MIRROR_FEED = 'core-mirror';
export const CHAIN_DATASET = 'option_chains';

/** The market-data vendor behind a recorded chain's feed. */
export function originVendor(feed: string): string {
  if (feed === 'opra' || feed === 'alpaca_indicative' || feed === 'alpaca_bars') return 'alpaca';
  if (feed === 'cboe') return 'cboe';
  return feed;
}

const INSERT_ROWS = 1_000;

export interface ChainMirrorResult {
  mode: 'full' | 'changed';
  pages: number;
  days: number;
  rows: number;
  removed: number;
}

async function writeDay(sql: Sql, day: MirrorChainDay, tag: Record<string, unknown>) {
  await sql.begin(async (tx) => {
    await tx`DELETE FROM store.option_chain_mirror
      WHERE underlying_app_id = ${day.underlyingId} AND as_of_date = ${day.asOfDate}`;
    const origin = {
      underlying_app_id: day.underlyingId,
      symbol: day.symbol,
      as_of_date: day.asOfDate,
      underlying_close: day.underlyingClose,
      origin_source: day.source,
      origin_feed: day.feed,
      origin_vendor: originVendor(day.feed),
      origin_file_timestamp: day.fileTimestamp,
      origin_fetched_at: day.fetchedAt,
      origin_data_version: day.dataVersion,
      ...tag,
    };
    // A chain lists a contract once; if a page ever repeats one, the last copy stands.
    const unique = new Map(day.contracts.map((c) => [`${c[1]}|${c[2]}|${c[3]}`, c]));
    const rows = [...unique.values()].map((c) => ({
      ...origin,
      occ_symbol: c[0],
      expiry: c[1],
      strike: c[2],
      option_right: c[3],
      bid: c[4],
      ask: c[5],
      last: c[6],
      volume: c[7],
      open_interest: c[8],
      open_interest_date: c[9],
      iv: c[10],
      delta: c[11],
      gamma: c[12],
      vega: c[13],
      theta: c[14],
      rho: c[15],
      theo: c[16],
      iv_calc: c[17],
      delta_calc: c[18],
      gamma_calc: c[19],
    }));
    for (const part of insertParts(rows, INSERT_ROWS))
      await tx`INSERT INTO store.option_chain_mirror ${tx(part)}`;
  });
  return day.contracts.length;
}

export async function pullChainMirror(
  sql: Sql,
  source: ChainMirrorSource,
  input: {
    version: number | null;
    full?: boolean;
    pageLimit?: number;
    /** Waited for before each page: the outlook windows (N835). */
    quiet?: (() => Promise<void>) | undefined;
  },
  log: (line: string) => void = () => {},
): Promise<ChainMirrorResult> {
  const [state] = await sql<{ next_updated_since: Date | null }[]>`
    SELECT next_updated_since FROM store.mirror_state WHERE dataset = ${CHAIN_DATASET}`;
  const since = input.full ? undefined : state?.next_updated_since?.toISOString();
  const batch = await openBatch(sql, {
    version: input.version,
    vendor: MIRROR_VENDOR,
    feed: MIRROR_FEED,
    endpoint: `core_mirror:${CHAIN_DATASET}`,
    request: { updatedSince: since ?? null },
  });
  const tag = {
    vendor: batch.vendor,
    feed: batch.feed,
    fetched_at: batch.fetchedAt,
    batch_id: batch.batchId,
  };
  let cursor: string | undefined;
  let nextSince: string | undefined;
  let mode: 'full' | 'changed' = since ? 'changed' : 'full';
  const result: ChainMirrorResult = { mode, pages: 0, days: 0, rows: 0, removed: 0 };
  try {
    for (let i = 0; i < 1_000_000; i++) {
      await input.quiet?.();
      const page = await source.chainPage({
        dataset: CHAIN_DATASET,
        ...(cursor ? { cursor } : {}),
        ...(since ? { updatedSince: since } : {}),
        ...(input.pageLimit ? { limit: input.pageLimit } : {}),
      });
      if (i === 0) {
        nextSince = page.nextUpdatedSince;
        mode = page.mode;
      }
      result.pages += 1;
      for (const day of page.rows) {
        result.rows += await writeDay(sql, day, tag);
        result.days += 1;
      }
      if (!page.next) break;
      cursor = page.next;
    }
    if (mode === 'full') {
      const r = await sql`DELETE FROM store.option_chain_mirror WHERE batch_id <> ${batch.batchId}`;
      result.removed = r.count;
    }
    result.mode = mode;
    await sql`
      INSERT INTO store.mirror_state
        (dataset, next_updated_since, last_full_at, last_pull_at, last_batch, pages, entities)
      VALUES (${CHAIN_DATASET}, ${nextSince ?? null}, ${mode === 'full' ? new Date() : null}, now(),
              ${batch.batchId}, ${result.pages}, ${result.days})
      ON CONFLICT (dataset) DO UPDATE SET
        next_updated_since = excluded.next_updated_since,
        last_full_at = coalesce(excluded.last_full_at, mirror_state.last_full_at),
        last_pull_at = excluded.last_pull_at, last_batch = excluded.last_batch,
        pages = excluded.pages, entities = excluded.entities`;
    await closeBatch(sql, batch, { status: 'done', requests: result.pages, rows: result.rows });
    log(
      `Option chains (${mode}): ${result.days} underlying-days, ${result.rows} contracts, ` +
        `${result.pages} pages${mode === 'full' ? `, ${result.removed} stale rows removed` : ''}.`,
    );
    return result;
  } catch (e) {
    await closeBatch(sql, batch, { status: 'failed', requests: result.pages, rows: 0 }).catch(
      () => {},
    );
    throw e;
  }
}
