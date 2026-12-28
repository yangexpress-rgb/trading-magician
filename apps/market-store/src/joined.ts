import { addDays, nyDate, PRICE_SOURCES, type PriceSource } from '@tm/domain';
import { lastFinalDay, refreshCoverage, refreshIntradayCoverage } from './coverage';
import { closeBatch, closeVersion, openBatch, openVersion, type Sql } from './db';
import { feedDay } from './factors';
import { recomputeFactors } from './ingest';
import { ingestIntradayUnit, planUnits, pool, SERIES, type IntradaySeries } from './intraday';
import {
  checkEveryStock,
  publishCoverage,
  readWholeHistory,
  withRunLock,
  type EveryStockCheck,
  type RunContext,
} from './run';
import { moveDays } from './tickers';
import { CLOUD_FEED, CLOUD_VENDOR, scopeInstruments, type ScopeInstrument } from './universe';
import { must } from './util';

/**
 * Gives the companies of `PRICE_SOURCES` (@tm/domain) their own days in the store (N880):
 * `sources --apply`. A company the store does not know gets an instrument. Where a symbol's days
 * before a join were read by ticker, and so may be another company's (Contura Energy's under CTRA),
 * they move to an instrument outside the scope, `CTRA.2021`, and nothing is deleted. Then daily bars,
 * auctions, actions and minute bars are read as every other symbol's are; the vendor answers with
 * the company's (`sourcedData` in @tm/alpaca).
 */

const ENDPOINT = 'derive:company';
/** Where the tickers of a company's first days count from, before any bar of Alpaca's. */
const ALWAYS = '2000-01-01';

/** The first day a symbol's own ticker gives the company; null when the last part names its day. */
export function joinedOn(source: PriceSource): string | null {
  const last = source.segments.at(-1);
  return last?.asOf ? null : (source.segments.at(-2)?.until ?? source.first ?? null);
}

export interface PreparedCompany {
  symbol: string;
  instrumentId: number;
  /** The instrument its former days by ticker moved to, and how many daily bars. */
  moved: { symbol: string; dailyBars: number } | null;
}

/** An instrument, the tickers it had and, once, a clean stretch before the join. */
async function prepare(
  sql: Sql,
  source: PriceSource,
  version: number,
): Promise<PreparedCompany & { fresh: boolean }> {
  const { symbol } = source;
  const [done] = await sql`
    SELECT 1 FROM store.fetch_batch
     WHERE endpoint = ${ENDPOINT} AND status = 'done' AND request->>'symbol' = ${symbol} LIMIT 1`;
  const batch = await openBatch(sql, {
    version,
    vendor: CLOUD_VENDOR,
    feed: CLOUD_FEED,
    endpoint: ENDPOINT,
    request: { symbol, note: source.note },
  });
  const tag = {
    vendor: batch.vendor,
    feed: batch.feed,
    fetched_at: batch.fetchedAt,
    batch_id: batch.batchId,
  };
  const prepared = await sql.begin(async (tx) => {
    const [held] = await tx<{ id: string }[]>`
      SELECT instrument_id AS id FROM store.instrument
       WHERE symbol = ${symbol} AND ticker_of IS NULL
       ORDER BY app_instrument_id NULLS LAST LIMIT 1 FOR UPDATE`;
    const [made] = held
      ? [held]
      : await tx<{ id: string }[]>`
          INSERT INTO store.instrument
            ${tx({ symbol, asset_class: 'stock', name: source.name, in_scope: true, ...tag })}
          RETURNING instrument_id AS id`;
    const id = Number(must(made, symbol).id);
    if (!held)
      await tx`INSERT INTO store.symbol_history
        ${tx({ instrument_id: id, symbol, valid_from: '2016-01-01', ...tag })}`;
    const join = joinedOn(source);
    const ownBefore = source.segments.slice(0, -1).some((s) => s.ticker === symbol);
    let moved: PreparedCompany['moved'] = null;
    if (join && held && !done) {
      // What a split of the ticker had set apart leaves it, by the last day it counted for. A company
      // with a first day only keeps the ticker's former owner as a split leaves it, so that a reader
      // of the ticker on an earlier day still finds that company (L Brands under LB, N910).
      if (!source.first)
        await tx`UPDATE store.instrument
          SET symbol = ${symbol} || '.' || extract(year FROM ticker_until)::int,
              ticker_of = NULL, ticker_until = NULL, in_scope = false
        WHERE ticker_of = ${id}`;
      const [bars] = await tx`SELECT 1 FROM store.bar_1d_raw
        WHERE instrument_id = ${id} AND day < ${join} LIMIT 1`;
      if (bars) {
        const until = addDays(join, -1);
        const name = source.first ? symbol : `${symbol}.${until.slice(0, 4)}`;
        const [apart] = source.first
          ? []
          : await tx<{ id: string }[]>`
              SELECT instrument_id AS id FROM store.instrument
               WHERE symbol = ${name} AND app_instrument_id IS NULL AND ticker_of IS NULL`;
        const [former] = apart
          ? [apart]
          : await tx<{ id: string }[]>`
              INSERT INTO store.instrument ${tx({
                symbol: name,
                asset_class: 'stock',
                name: `What the feed gives for ${symbol} before ${join}`,
                in_scope: false,
                ...(source.first ? { ticker_of: id, ticker_until: until } : {}),
                ...tag,
              })} RETURNING instrument_id AS id`;
        const formerId = Number(must(former, name).id);
        moved = { symbol: name, dailyBars: await moveDays(tx, id, formerId, join) };
        if (!ownBefore) {
          // Splits and dividends listed under the ticker before the join are the other company's.
          await tx`UPDATE store.corporate_action SET instrument_id = ${formerId}
            WHERE instrument_id = ${id} AND symbol = ${symbol} AND ex_date < ${join}`;
          await tx`INSERT INTO store.symbol_history ${tx({
            instrument_id: formerId,
            symbol,
            valid_from: ALWAYS,
            valid_to: addDays(join, -1),
            ...tag,
          })} ON CONFLICT DO NOTHING`;
          await tx`UPDATE store.symbol_history h SET valid_from = ${join}
            WHERE h.instrument_id = ${id} AND h.symbol = ${symbol} AND h.valid_from < ${join}::date
              AND NOT EXISTS (SELECT 1 FROM store.symbol_history o
                               WHERE o.instrument_id = ${id} AND o.vendor = h.vendor
                                 AND o.valid_from = ${join}::date)`;
        }
      }
    }
    // Alpaca lists a split or dividend under the ticker of its day.
    let from = source.first ?? ALWAYS;
    for (const s of source.segments) {
      const until = s.until ? addDays(s.until, -1) : (source.last ?? null);
      if (s.ticker !== symbol && until)
        await tx`INSERT INTO store.symbol_history ${tx({
          instrument_id: id,
          symbol: s.ticker,
          valid_from: from,
          valid_to: until,
          ...tag,
        })} ON CONFLICT (instrument_id, valid_from, vendor) DO UPDATE SET
          symbol = excluded.symbol, valid_to = excluded.valid_to`;
      from = s.until ?? from;
    }
    return { symbol, instrumentId: id, moved, fresh: !done };
  });
  await closeBatch(sql, batch, {
    status: 'done',
    requests: 0,
    rows: prepared.moved?.dailyBars ?? 0,
  });
  return prepared;
}

/**
 * The minute bars of the days that today's ticker does not give, for each series the store holds.
 * The ledger says those months were read, by ticker; they are asked again whatever it says.
 */
async function minutesOf(
  ctx: RunContext,
  companies: readonly { source: PriceSource; instrument: ScopeInstrument }[],
  version: number,
) {
  const vendor = ctx.intraday;
  const out: Record<string, { requests: number; inserted: number; changed: number }> = {};
  if (!vendor) return out;
  for (const series of Object.keys(SERIES) as IntradaySeries[]) {
    const [held] = await ctx.sql<{ first: string | null; through: string | null }[]>`
      SELECT min(month)::text AS first, max(through)::text AS through
        FROM store.intraday_progress WHERE series = ${series}`;
    if (!held?.first || !held.through) continue;
    const { first, through } = held;
    const units = companies.flatMap(({ source, instrument }) => {
      const join = joinedOn(source);
      const end = source.last ?? (join ? addDays(join, -1) : through);
      return end < first ? [] : planUnits([instrument], new Map(), { from: first, to: end });
    });
    const total = { requests: 0, inserted: 0, changed: 0 };
    ctx.log(`${series}: ${units.length} company-months to read.`);
    await pool(units, ctx.concurrency ?? 1, async (unit) => {
      const c = await ingestIntradayUnit(ctx.sql, vendor, series, unit, version);
      total.requests += c.requests;
      total.inserted += c.inserted;
      total.changed += c.changed;
    });
    ctx.log(
      `${series}: ${total.inserted} new, ${total.changed} changed, ${total.requests} requests.`,
    );
    await refreshIntradayCoverage(ctx.sql, {
      version,
      vendor: vendor.vendor,
      feed: vendor.feed,
      series,
      scopeFrom: ctx.minuteFrom ?? first,
      through,
    });
    out[series] = total;
  }
  return out;
}

/** `sources --apply`. Run again it reads again and moves nothing; every stock is checked at the end. */
export async function applySources(ctx: RunContext, symbols?: readonly string[]) {
  const wanted = PRICE_SOURCES.filter((s) => !symbols?.length || symbols.includes(s.symbol));
  if (!wanted.length) throw new Error('No such company in PRICE_SOURCES');
  return withRunLock(ctx.sql, async () => {
    const { sql } = ctx;
    const today = nyDate(ctx.now());
    const to = lastFinalDay(ctx.now());
    const version = await openVersion(
      sql,
      'backfill',
      { dataset: 'companies', symbols: wanted.map((s) => s.symbol) },
      ctx.commit,
    );
    try {
      const companies: PreparedCompany[] = [];
      for (const s of wanted) {
        const { fresh, ...c } = await prepare(sql, s, version);
        companies.push(c);
        ctx.log(
          `${c.symbol}: instrument ${c.instrumentId}` +
            (c.moved ? `, ${c.moved.dailyBars} daily bars moved to ${c.moved.symbol}` : '') +
            (fresh ? '' : ', prepared before'),
        );
      }
      const instruments = await scopeInstruments(
        sql,
        wanted.map((s) => s.symbol),
      );
      await readWholeHistory(ctx, instruments, { today, to }, version);
      const source = { version, vendor: ctx.vendor.vendor, feed: ctx.vendor.feed };
      const { keptFormer } = await recomputeFactors(
        sql,
        { ...source, asOf: feedDay(ctx.now()) },
        ctx.log,
      );
      const minutes = await minutesOf(
        ctx,
        wanted.flatMap((s) => {
          const instrument = instruments.find((i) => i.symbol === s.symbol);
          return instrument ? [{ source: s, instrument }] : [];
        }),
        version,
      );
      const everyStock: EveryStockCheck = await checkEveryStock(ctx);
      await refreshCoverage(sql, {
        ...source,
        scopeFrom: ctx.scopeFrom,
        through: to,
        instrumentIds: instruments.map((i) => i.instrumentId),
      });
      await closeVersion(sql, version, 'done', { companies, minutes, everyStock, keptFormer });
      await publishCoverage(ctx);
      return { version, companies, minutes, everyStock, keptFormer };
    } catch (e) {
      await closeVersion(sql, version, 'failed', {
        error: e instanceof Error ? e.message : String(e),
      }).catch(() => {});
      throw e;
    }
  });
}
