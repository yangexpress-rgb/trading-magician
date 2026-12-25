import { addDays, nyDate } from '@tm/domain';
import type { Adjustment, VendorBar } from './adjust';
import { closeBatch, openBatch, type Batch, type Sql } from './db';
import {
  computeFactors,
  factorChanges,
  factorDigest,
  type ActionKind,
  type FactorRow,
  type ServedMove,
} from './factors';
import { holderIndex, ownerOn, tickerOwners, withFormers, type TickerOwners } from './owners';
import { SERVED_SESSIONS, servedFactor, type ServedDay } from './served';
import type { ScopeInstrument } from './universe';
import type { MarketDataVendor, VendorAction } from './vendor';

/**
 * Writing vendor answers into the store, each group of requests under one
 * fetch batch whose id every row carries (ADR 0223, decision 4).
 */

const HOUR = 3_600_000;
/** The New York trading date of a vendor daily bar (as the app's Alpaca code reads it). */
export const barDay = (t: string) => nyDate(new Date(Date.parse(t) + 12 * HOUR));

const INSERT_ROWS = 1_000;

function chunks<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

const text = (n: number | undefined | null) =>
  n === undefined || n === null || !Number.isFinite(n) ? null : String(n);

export interface IngestCounts {
  requests: number;
  inserted: number;
  changed: number;
  symbolsWithData: number;
  /** Instruments, as asked for, with a changed row (a held day answered differently). */
  changedIds?: Set<number>;
}

async function tagged<T>(
  sql: Sql,
  input: {
    version: number;
    vendor: MarketDataVendor;
    endpoint: string;
    request: Record<string, unknown>;
  },
  fn: (batch: Batch) => Promise<{ requests: number; rows: number; result: T }>,
): Promise<T> {
  const batch = await openBatch(sql, {
    version: input.version,
    vendor: input.vendor.vendor,
    feed: input.vendor.feed,
    endpoint: input.endpoint,
    request: input.request,
  });
  try {
    const out = await fn(batch);
    await closeBatch(sql, batch, { status: 'done', requests: out.requests, rows: out.rows });
    return out.result;
  } catch (e) {
    await closeBatch(sql, batch, { status: 'failed', requests: 0, rows: 0 }).catch(() => {});
    throw e;
  }
}

/**
 * Daily bars for these instruments over [from, to], 100 instruments per store batch, one symbol
 * per vendor request (N821). Raw bars go to bar_1d_raw; split-adjusted and split-and-dividend
 * bars as Alpaca serves them go to bar_1d_adj (N823).
 */
export async function ingestDailyBars(
  sql: Sql,
  vendor: MarketDataVendor,
  instruments: readonly ScopeInstrument[],
  range: { from: string; to: string },
  version: number,
  log: (line: string) => void = () => {},
  adjustment: Adjustment = 'raw',
): Promise<IngestCounts> {
  const total: IngestCounts = {
    requests: 0,
    inserted: 0,
    changed: 0,
    symbolsWithData: 0,
    changedIds: new Set(),
  };
  const adjusted = adjustment !== 'raw';
  const holders = instruments.map((i) => i.instrumentId);
  const owners = await tickerOwners(sql, holders);
  const holderOf = holderIndex(owners, holders);
  const groups = chunks(instruments, 100);
  for (const [gi, group] of groups.entries()) {
    const ids = new Map(group.map((i) => [i.symbol, i.instrumentId]));
    const symbols = [...ids.keys()];
    const counts = await tagged(
      sql,
      {
        version,
        vendor,
        endpoint: `/v2/stocks/bars?timeframe=1Day&adjustment=${adjustment}`,
        request: { symbols, from: range.from, to: range.to },
      },
      async (batch) => {
        const got = await vendor.dailyBars(symbols, range.from, range.to, adjustment);
        const changedIds = new Set<number>();
        let inserted = 0;
        let changed = 0;
        let withData = 0;
        const rows: Record<string, unknown>[] = [];
        for (const [symbol, list] of got.data) {
          const id = ids.get(symbol);
          if (id === undefined) continue;
          let any = false;
          for (const b of list as VendorBar[]) {
            const day = barDay(b.t);
            if (day < range.from || day > range.to) continue;
            any = true;
            rows.push({
              instrument_id: ownerOn(owners, id, day),
              ...(adjusted ? { adjustment, version } : {}),
              day,
              symbol,
              t: b.t,
              o: text(b.o),
              h: text(b.h),
              l: text(b.l),
              c: text(b.c),
              v: text(b.v),
              n: text(b.n),
              vw: text(b.vw),
              vendor: batch.vendor,
              feed: batch.feed,
              fetched_at: batch.fetchedAt,
              batch_id: batch.batchId,
            });
          }
          if (any) withData += 1;
        }
        for (const part of chunks(rows, INSERT_ROWS)) {
          const r = adjusted
            ? await sql<{ inserted: boolean; instrument_id: string }[]>`
            INSERT INTO store.bar_1d_adj ${sql(part)}
            ON CONFLICT (instrument_id, adjustment, day) DO UPDATE SET
              symbol = excluded.symbol, t = excluded.t, o = excluded.o, h = excluded.h,
              l = excluded.l, c = excluded.c, v = excluded.v, n = excluded.n, vw = excluded.vw,
              vendor = excluded.vendor, feed = excluded.feed, fetched_at = excluded.fetched_at,
              batch_id = excluded.batch_id, version = excluded.version
            WHERE (bar_1d_adj.t, bar_1d_adj.o, bar_1d_adj.h, bar_1d_adj.l, bar_1d_adj.c,
                   bar_1d_adj.v, bar_1d_adj.n, bar_1d_adj.vw)
              IS DISTINCT FROM (excluded.t, excluded.o, excluded.h, excluded.l, excluded.c,
                   excluded.v, excluded.n, excluded.vw)
            RETURNING (xmax = 0) AS inserted, instrument_id`
            : await sql<{ inserted: boolean; instrument_id: string }[]>`
            INSERT INTO store.bar_1d_raw ${sql(part)}
            ON CONFLICT (instrument_id, day) DO UPDATE SET
              symbol = excluded.symbol, t = excluded.t, o = excluded.o, h = excluded.h,
              l = excluded.l, c = excluded.c, v = excluded.v, n = excluded.n, vw = excluded.vw,
              vendor = excluded.vendor, feed = excluded.feed, fetched_at = excluded.fetched_at,
              batch_id = excluded.batch_id
            WHERE (bar_1d_raw.t, bar_1d_raw.o, bar_1d_raw.h, bar_1d_raw.l, bar_1d_raw.c,
                   bar_1d_raw.v, bar_1d_raw.n, bar_1d_raw.vw)
              IS DISTINCT FROM (excluded.t, excluded.o, excluded.h, excluded.l, excluded.c,
                   excluded.v, excluded.n, excluded.vw)
            RETURNING (xmax = 0) AS inserted, instrument_id`;
          for (const x of r) {
            if (x.inserted) inserted += 1;
            else {
              changed += 1;
              const id = Number(x.instrument_id);
              changedIds.add(holderOf.get(id) ?? id);
            }
          }
        }
        return {
          requests: got.requests,
          rows: inserted + changed,
          result: {
            requests: got.requests,
            inserted,
            changed,
            symbolsWithData: withData,
            changedIds,
          },
        };
      },
    );
    total.requests += counts.requests;
    total.inserted += counts.inserted;
    total.changed += counts.changed;
    total.symbolsWithData += counts.symbolsWithData;
    for (const id of counts.changedIds ?? []) total.changedIds?.add(id);
    log(
      `Daily bars${adjusted ? ` (${adjustment})` : ''} ${gi + 1}/${groups.length}: ` +
        `${counts.symbolsWithData}/${group.length} symbols, ` +
        `${counts.inserted} new rows, ${counts.changed} changed, ${counts.requests} requests.`,
    );
  }
  return total;
}

/** The day's auction prints (official opening auction, N663) for these instruments. */
export async function ingestAuctions(
  sql: Sql,
  vendor: MarketDataVendor,
  instruments: readonly ScopeInstrument[],
  range: { from: string; to: string },
  version: number,
  log: (line: string) => void = () => {},
): Promise<IngestCounts> {
  const total: IngestCounts = { requests: 0, inserted: 0, changed: 0, symbolsWithData: 0 };
  const owners = await tickerOwners(
    sql,
    instruments.map((i) => i.instrumentId),
  );
  const groups = chunks(instruments, 100);
  for (const [gi, group] of groups.entries()) {
    const ids = new Map(group.map((i) => [i.symbol, i.instrumentId]));
    const symbols = [...ids.keys()];
    const counts = await tagged(
      sql,
      {
        version,
        vendor,
        endpoint: '/v2/stocks/auctions',
        request: { symbols, from: range.from, to: range.to },
      },
      async (batch) => {
        const got = await vendor.auctions(symbols, range.from, range.to);
        const rows: Record<string, unknown>[] = [];
        let withData = 0;
        for (const [symbol, days] of got.data) {
          const id = ids.get(symbol);
          if (id === undefined) continue;
          if (days.length) withData += 1;
          for (const d of days) {
            const day = d.d?.slice(0, 10);
            if (!day || day < range.from || day > range.to) continue;
            rows.push({
              instrument_id: ownerOn(owners, id, day),
              day,
              symbol,
              d: d.d,
              open_prints: d.o === undefined ? null : sql.json(d.o as never),
              close_prints: d.c === undefined ? null : sql.json(d.c as never),
              vendor: batch.vendor,
              feed: batch.feed,
              fetched_at: batch.fetchedAt,
              batch_id: batch.batchId,
            });
          }
        }
        let inserted = 0;
        let changed = 0;
        for (const part of chunks(rows, INSERT_ROWS)) {
          const r = await sql<{ inserted: boolean }[]>`
            INSERT INTO store.auction_1d_raw ${sql(part)}
            ON CONFLICT (instrument_id, day) DO UPDATE SET
              symbol = excluded.symbol, d = excluded.d, open_prints = excluded.open_prints,
              close_prints = excluded.close_prints, vendor = excluded.vendor, feed = excluded.feed,
              fetched_at = excluded.fetched_at, batch_id = excluded.batch_id
            WHERE (auction_1d_raw.open_prints, auction_1d_raw.close_prints)
              IS DISTINCT FROM (excluded.open_prints, excluded.close_prints)
            RETURNING (xmax = 0) AS inserted`;
          for (const x of r) {
            if (x.inserted) inserted += 1;
            else changed += 1;
          }
        }
        return {
          requests: got.requests,
          rows: inserted + changed,
          result: { requests: got.requests, inserted, changed, symbolsWithData: withData },
        };
      },
    );
    total.requests += counts.requests;
    total.inserted += counts.inserted;
    total.changed += counts.changed;
    total.symbolsWithData += counts.symbolsWithData;
    log(
      `Auctions ${gi + 1}/${groups.length}: ${counts.symbolsWithData}/${group.length} symbols, ` +
        `${counts.inserted} new days, ${counts.changed} changed, ${counts.requests} requests.`,
    );
  }
  return total;
}

/** The vendor's listing record (status, exchange, name) for instruments by current symbol. */
export async function ingestListings(
  sql: Sql,
  vendor: MarketDataVendor,
  instruments: readonly ScopeInstrument[],
  version: number,
  log: (line: string) => void = () => {},
): Promise<number> {
  return tagged(
    sql,
    { version, vendor, endpoint: '/v2/assets', request: { symbols: instruments.length } },
    async (batch) => {
      const ids = new Map(instruments.map((i) => [i.symbol, i.instrumentId]));
      const got = await vendor.listings([...ids.keys()]);
      let rows = 0;
      // A ticker Alpaca lists twice, active and inactive, had two owners: the active one is this
      // instrument's (N837).
      const active = new Set(got.data.filter((l) => l.status === 'active').map((l) => l.symbol));
      for (const l of got.data) {
        const id = ids.get(l.symbol);
        if (id === undefined || (l.status !== 'active' && active.has(l.symbol))) continue;
        await sql`
          INSERT INTO store.vendor_listing
            (instrument_id, vendor_symbol, status, exchange, name, payload, vendor, feed, fetched_at, batch_id)
          VALUES (${id}, ${l.symbol}, ${l.status}, ${l.exchange}, ${l.name}, ${sql.json(l.payload as never)},
                  ${batch.vendor}, ${batch.feed}, ${batch.fetchedAt}, ${batch.batchId})
          ON CONFLICT (instrument_id, vendor) DO UPDATE SET
            vendor_symbol = excluded.vendor_symbol, status = excluded.status,
            exchange = excluded.exchange, name = excluded.name, payload = excluded.payload,
            fetched_at = excluded.fetched_at, batch_id = excluded.batch_id`;
        rows += 1;
      }
      log(`Listings: ${rows} of ${instruments.length} instruments.`);
      return { requests: got.requests, rows, result: rows };
    },
  );
}

/**
 * N822: a symbol-history row (aliased `h`, its instrument `i`) that belongs to the instrument's
 * own lineage. A ticker the instrument was renamed TO while the instrument keeps its old ticker
 * (open-ended, not the instrument's symbol) is a successor: its corporate actions are another
 * series' and its rows are ignored. Rows a version-2 backfill wrote that way stay in the table
 * (nothing is deleted) and are skipped wherever actions are asked for, mapped or applied.
 */
export function lineageRow(sql: Sql) {
  return sql`NOT (h.valid_to IS NULL AND h.symbol <> i.symbol)`;
}

/** Which instrument a symbol named on a date: its symbol history, else the current symbol. */
async function symbolMap(sql: Sql): Promise<(symbol: string, day: string | null) => number | null> {
  const rows = await sql<
    { instrument_id: string; symbol: string; valid_from: string; valid_to: string | null }[]
  >`SELECT h.instrument_id, h.symbol, h.valid_from::text, h.valid_to::text
      FROM store.symbol_history h JOIN store.instrument i ON i.instrument_id = h.instrument_id
     WHERE ${lineageRow(sql)}`;
  const current = await sql<{ instrument_id: string; symbol: string }[]>`
    SELECT instrument_id, symbol FROM store.instrument
     WHERE ticker_of IS NULL ORDER BY app_instrument_id NULLS LAST`;
  const now = new Map<string, number>();
  for (const r of current) if (!now.has(r.symbol)) now.set(r.symbol, Number(r.instrument_id));
  type HistoryRow = (typeof rows)[number];
  const bySymbol = new Map<string, HistoryRow[]>();
  for (const r of rows) {
    const list = bySymbol.get(r.symbol);
    if (list) list.push(r);
    else bySymbol.set(r.symbol, [r]);
  }
  return (symbol, day) => {
    for (const r of bySymbol.get(symbol) ?? []) {
      if (day && day >= r.valid_from && (r.valid_to === null || day <= r.valid_to))
        return Number(r.instrument_id);
    }
    return now.get(symbol) ?? null;
  };
}

/**
 * Corporate actions for the given symbols (current and past), stored as
 * served. Returns the instruments whose actions are new or changed.
 */
export async function ingestCorporateActions(
  sql: Sql,
  vendor: MarketDataVendor,
  symbols: readonly string[],
  range: { from: string; to: string },
  version: number,
  log: (line: string) => void = () => {},
): Promise<{ requests: number; actions: number; touched: Set<number> }> {
  const touched = new Set<number>();
  const result = await tagged(
    sql,
    {
      version,
      vendor,
      endpoint: '/v1/corporate-actions',
      request: { symbols: symbols.length, from: range.from, to: range.to },
    },
    async (batch) => {
      const got = await vendor.corporateActions(symbols, range.from, range.to);
      const map = await symbolMap(sql);
      const owners = await tickerOwners(sql);
      let rows = 0;
      for (const a of got.data) {
        const instrumentId = map(a.symbol, a.exDate);
        const r = await sql<{ instrument_id: string | null }[]>`
          INSERT INTO store.corporate_action
            (vendor_action_id, kind, instrument_id, symbol, other_symbol, ex_date, record_date,
             payable_date, process_date, old_rate, new_rate, cash_rate, payload,
             vendor, feed, fetched_at, batch_id)
          VALUES (${a.vendorActionId}, ${a.kind}, ${instrumentId}, ${a.symbol}, ${a.otherSymbol},
                  ${a.exDate}, ${a.recordDate}, ${a.payableDate}, ${a.processDate}, ${a.oldRate},
                  ${a.newRate}, ${a.cashRate}, ${sql.json(a.payload as never)},
                  ${batch.vendor}, ${batch.feed}, ${batch.fetchedAt}, ${batch.batchId})
          ON CONFLICT (vendor, vendor_action_id) DO UPDATE SET
            kind = excluded.kind, instrument_id = excluded.instrument_id, symbol = excluded.symbol,
            other_symbol = excluded.other_symbol, ex_date = excluded.ex_date,
            record_date = excluded.record_date, payable_date = excluded.payable_date,
            process_date = excluded.process_date, old_rate = excluded.old_rate,
            new_rate = excluded.new_rate, cash_rate = excluded.cash_rate,
            payload = excluded.payload, changed_at = now(), fetched_at = excluded.fetched_at,
            batch_id = excluded.batch_id
          WHERE corporate_action.payload IS DISTINCT FROM excluded.payload
             OR corporate_action.instrument_id IS DISTINCT FROM excluded.instrument_id
          RETURNING instrument_id`;
        for (const x of r) {
          rows += 1;
          if (x.instrument_id !== null) touched.add(Number(x.instrument_id));
        }
        if (a.kind === 'name_change' && a.otherSymbol && a.exDate && instrumentId !== null) {
          await recordRename(sql, batch, owners, instrumentId, a);
        }
      }
      return { requests: got.requests, rows, result: { requests: got.requests, actions: rows } };
    },
  );
  log(
    `Corporate actions: ${result.actions} new or changed, ${touched.size} instruments, ${result.requests} requests.`,
  );
  return { ...result, touched };
}

/**
 * A vendor rename: the old symbol until the day before, the new one from its date. Recorded
 * only for the instrument that now trades under the new symbol (its history came along under
 * the old one). An instrument still known by the old symbol keeps it alone (N822): the
 * successor ticker's later actions are not its own series'.
 */
async function recordRename(
  sql: Sql,
  batch: Batch,
  owners: TickerOwners,
  holder: number,
  a: VendorAction,
) {
  const day = a.exDate as string;
  // A rename from before another company took the ticker is its former owner's (N837).
  const instrumentId = ownerOn(owners, holder, day);
  const until = owners.get(holder)?.find((f) => f.instrumentId === instrumentId)?.until ?? null;
  const [own] = await sql<{ symbol: string }[]>`
    SELECT symbol FROM store.instrument WHERE instrument_id = ${instrumentId}`;
  if (!own || own.symbol !== a.otherSymbol) return;
  await sql`
    INSERT INTO store.symbol_history
      (instrument_id, symbol, valid_from, valid_to, vendor, feed, fetched_at, batch_id)
    VALUES (${instrumentId}, ${a.symbol}, '2000-01-01', ${addDays(day, -1)},
            ${batch.vendor}, ${batch.feed}, ${batch.fetchedAt}, ${batch.batchId}),
           (${instrumentId}, ${a.otherSymbol}, ${day}, ${until},
            ${batch.vendor}, ${batch.feed}, ${batch.fetchedAt}, ${batch.batchId})
    ON CONFLICT (instrument_id, valid_from, vendor) DO UPDATE SET
      symbol = excluded.symbol, valid_to = excluded.valid_to`;
}

export interface RecomputeResult {
  instruments: number;
  readjusted: number;
  unpriced: number;
  /** Events that took the factor Alpaca itself applied (N838). */
  served: number;
}

/**
 * What Alpaca's own adjusted bars say about the events of `rows` that have no price (N838), by
 * ex-date. A factor the current set already took from them is kept while the bars still agree
 * with it: every later dividend re-rounds the whole served series, and that is no re-adjustment.
 */
async function servedMoves(
  sql: Sql,
  id: number,
  rows: readonly FactorRow[],
  current: readonly FactorRow[],
  log: (line: string) => void,
): Promise<Map<string, ServedMove>> {
  const moves = new Map<string, ServedMove>();
  const open = rows.filter((r) => r.status === 'unpriced' && r.prevClose !== null);
  if (!open.length) return moves;
  const exDates = rows.filter((r) => r.status !== 'pending').map((r) => r.exDate);
  for (const r of open) {
    const days = await sql<ServedDay[]>`
      SELECT b.day::text AS day, ARRAY[b.o, b.h, b.l, b.c]::float8[] AS raw,
             ARRAY[s.o, s.h, s.l, s.c]::float8[] AS split,
             ARRAY[a.o, a.h, a.l, a.c]::float8[] AS "all"
        FROM ((SELECT * FROM store.bar_1d_raw WHERE instrument_id = ${id} AND day < ${r.exDate}
                ORDER BY day DESC LIMIT ${SERVED_SESSIONS})
              UNION ALL
              (SELECT * FROM store.bar_1d_raw WHERE instrument_id = ${id} AND day >= ${r.exDate}
                ORDER BY day LIMIT ${SERVED_SESSIONS})) b
        JOIN store.bar_1d_adj s
          ON s.instrument_id = b.instrument_id AND s.day = b.day AND s.adjustment = 'split'
        JOIN store.bar_1d_adj a
          ON a.instrument_id = b.instrument_id AND a.day = b.day AND a.adjustment = 'all'
       ORDER BY b.day`;
    const read = servedFactor(days, r.exDate, exDates, Number(r.splitRatio));
    if (read.factor === null) {
      log(`Factor of instrument ${id} on ${r.exDate} not known: ${read.reason}.`);
      continue;
    }
    const { factor, tolerance } = read;
    const kept = current.find((c) => c.exDate === r.exDate && c.status === 'vendor_adjusted');
    const held = kept ? Number(kept.dividendFactor) * Number(kept.spinoffFactor) : null;
    const same = held !== null && Math.abs(held / factor - 1) <= 2 * tolerance;
    moves.set(r.exDate, { factor: same ? held : factor, tolerance });
  }
  return moves;
}

/**
 * Recomputes each instrument's factors from its raw closes and actions; a
 * changed set gets a new set number and a dated readjustment row.
 */
export async function recomputeFactors(
  sql: Sql,
  input: { version: number; vendor: string; feed: string; asOf: string; instrumentIds?: number[] },
  log: (line: string) => void = () => {},
): Promise<RecomputeResult> {
  const ids = input.instrumentIds?.length
    ? [...new Set(withFormers(await tickerOwners(sql, input.instrumentIds), input.instrumentIds))]
    : (await sql<{ id: string }[]>`SELECT instrument_id AS id FROM store.instrument`).map((r) =>
        Number(r.id),
      );
  const batch = await openBatch(sql, {
    version: input.version,
    vendor: input.vendor,
    feed: input.feed,
    endpoint: 'derive:factors',
    request: { instruments: ids.length, asOf: input.asOf },
  });
  let readjusted = 0;
  let unpriced = 0;
  let served = 0;
  for (const id of ids) {
    const closes = await sql<{ day: string; c: string }[]>`
      SELECT day::text AS day, c::text AS c FROM store.bar_1d_raw
      WHERE instrument_id = ${id} ORDER BY day`;
    const actions = await sql<
      {
        id: string;
        kind: ActionKind;
        ex_date: string | null;
        old_rate: string | null;
        new_rate: string | null;
        cash_rate: string | null;
        child_close: string | null;
      }[]
    >`
      SELECT a.vendor_action_id AS id, a.kind, a.ex_date::text AS ex_date,
             a.old_rate::text AS old_rate, a.new_rate::text AS new_rate,
             a.cash_rate::text AS cash_rate,
             (SELECT b.c::text FROM store.instrument ci
                JOIN store.bar_1d_raw b ON b.instrument_id = ci.instrument_id AND b.day = a.ex_date
               WHERE a.kind = 'spin_off' AND ci.symbol = a.other_symbol LIMIT 1) AS child_close
      FROM store.corporate_action a
      WHERE a.instrument_id = ${id} AND a.vendor = ${input.vendor}
        AND (a.symbol = (SELECT symbol FROM store.instrument WHERE instrument_id = ${id})
          OR a.symbol IN (SELECT h.symbol FROM store.symbol_history h
                            JOIN store.instrument i ON i.instrument_id = h.instrument_id
                           WHERE h.instrument_id = ${id} AND ${lineageRow(sql)}))`;
    const events = actions.map((a) => ({
      id: a.id,
      kind: a.kind,
      exDate: a.ex_date,
      oldRate: a.old_rate,
      newRate: a.new_rate,
      cashRate: a.cash_rate,
      childClose: a.child_close,
    }));
    const [current] = await sql<{ set_no: number; digest: string }[]>`
      SELECT set_no, digest FROM store.factor_set WHERE instrument_id = ${id} AND is_current`;
    const before = current ? await loadFactorRows(sql, id, current.set_no) : [];
    let rows = computeFactors(closes, events, input.asOf);
    const moves = await servedMoves(sql, id, rows, before, log);
    if (moves.size) rows = computeFactors(closes, events, input.asOf, moves);
    unpriced += rows.filter((r) => r.status === 'unpriced').length;
    served += rows.filter((r) => r.status === 'vendor_adjusted').length;
    const digest = factorDigest(rows);
    if (current?.digest === digest) continue;
    const setNo = (current?.set_no ?? 0) + 1;
    const changes = factorChanges(before, rows);
    await sql.begin(async (tx) => {
      const tag = {
        vendor: batch.vendor,
        feed: batch.feed,
        fetched_at: batch.fetchedAt,
        batch_id: batch.batchId,
      };
      await tx`UPDATE store.factor_set SET is_current = false WHERE instrument_id = ${id} AND is_current`;
      await tx`INSERT INTO store.factor_set ${tx({
        instrument_id: id,
        set_no: setNo,
        store_version: input.version,
        digest,
        is_current: true,
        ...tag,
      })}`;
      for (const part of chunks(rows, INSERT_ROWS)) {
        await tx`INSERT INTO store.factor ${tx(
          part.map((r) => ({
            instrument_id: id,
            set_no: setNo,
            ex_date: r.exDate,
            split_ratio: r.splitRatio,
            dividend_factor: r.dividendFactor,
            spinoff_factor: r.spinoffFactor,
            cum_split: r.cumSplit,
            cum_all: r.cumAll,
            cash_amount: r.cashAmount,
            prev_close: r.prevClose,
            status: r.status,
            action_ids: r.actionIds,
            ...tag,
          })),
        )}`;
      }
      await tx`INSERT INTO store.readjustment ${tx({
        instrument_id: id,
        store_version: input.version,
        from_set: current?.set_no ?? null,
        to_set: setNo,
        affects_before: changes.affectsBefore,
        reason: current
          ? `factors changed: ${changes.added.length} added, ${changes.changed.length} changed, ${changes.removed.length} removed`
          : 'first factor set',
        before: tx.json({ rows: before } as never),
        after: tx.json({ rows, changes } as never),
        ...tag,
      })}`;
    });
    if (current) readjusted += 1;
  }
  await closeBatch(sql, batch, { status: 'done', requests: 0, rows: ids.length });
  log(
    `Factors: ${ids.length} instruments checked, ${readjusted} re-adjusted, ${unpriced} events unpriced, ` +
      `${served} with Alpaca's own factor.`,
  );
  return { instruments: ids.length, readjusted, unpriced, served };
}

export async function loadFactorRows(sql: Sql, id: number, setNo: number): Promise<FactorRow[]> {
  const rows = await sql<
    {
      ex_date: string;
      split_ratio: string;
      dividend_factor: string;
      spinoff_factor: string;
      cum_split: string;
      cum_all: string;
      cash_amount: string | null;
      prev_close: string | null;
      status: FactorRow['status'];
      action_ids: string[];
    }[]
  >`SELECT ex_date::text AS ex_date, split_ratio::text AS split_ratio,
           dividend_factor::text AS dividend_factor, spinoff_factor::text AS spinoff_factor,
           cum_split::text AS cum_split, cum_all::text AS cum_all,
           cash_amount::text AS cash_amount, prev_close::text AS prev_close, status, action_ids
    FROM store.factor WHERE instrument_id = ${id} AND set_no = ${setNo} ORDER BY ex_date`;
  return rows.map((r) => ({
    exDate: r.ex_date,
    splitRatio: r.split_ratio,
    dividendFactor: r.dividend_factor,
    spinoffFactor: r.spinoff_factor,
    cumSplit: r.cum_split,
    cumAll: r.cum_all,
    cashAmount: r.cash_amount,
    prevClose: r.prev_close,
    status: r.status,
    actionIds: r.action_ids,
  }));
}
