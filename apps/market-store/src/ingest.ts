import { strayPrintsOf, type StraySide } from '@tm/alpaca';
import { addDays, nyDate } from '@tm/domain';
import type { Adjustment, VendorBar } from './adjust';
import { madeWorse, type MadeWorse } from './compare-wide';
import { closeBatch, openBatch, type Batch, type Sql } from './db';
import {
  computeFactors,
  factorChanges,
  factorDigest,
  type ActionKind,
  type FactorAction,
  type FactorRow,
} from './factors';
import { holderIndex, ownerOn, tickerOwners, withFormers } from './owners';
import { rowsAsServed, type ServedDay, type ServedRead } from './served';
import type { ScopeInstrument } from './universe';
import { insertParts } from './util';
import type { MarketDataVendor } from './vendor';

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
        for (const part of insertParts(rows, INSERT_ROWS)) {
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
        for (const part of insertParts(rows, INSERT_ROWS)) {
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

/**
 * Which instrument a symbol named on a date: its symbol history, else the current symbol. Where
 * the store has the old ticker as a stock of its own beside the renamed company, the action is
 * filed under the former; the renamed company finds it by its ticker's history (N852).
 */
async function symbolMap(sql: Sql): Promise<(symbol: string, day: string | null) => number | null> {
  const rows = await sql<
    { instrument_id: string; symbol: string; valid_from: string; valid_to: string | null }[]
  >`SELECT h.instrument_id, h.symbol, h.valid_from::text, h.valid_to::text
      FROM store.symbol_history h JOIN store.instrument i ON i.instrument_id = h.instrument_id
     WHERE ${lineageRow(sql)}
     ORDER BY h.symbol <> i.symbol, h.instrument_id, h.valid_from`;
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
      }
      return { requests: got.requests, rows, result: { requests: got.requests, actions: rows } };
    },
  );
  log(
    `Corporate actions: ${result.actions} new or changed, ${touched.size} instruments, ${result.requests} requests.`,
  );
  return { ...result, touched };
}

interface Rename {
  instrumentId: number;
  /** The ticker given up, the one taken, and the first day of the latter. */
  from: string;
  to: string;
  day: string;
  /** The last day the instrument had `to` (null: it has it now). */
  until: string | null;
}

/**
 * The renames in Alpaca's list that led to a ticker these instruments have or had, and that their
 * symbol history does not name yet. Only towards the instrument's own ticker: one still known by
 * the old ticker keeps it alone (N822), as the successor's later actions are not its series'.
 */
async function newRenames(sql: Sql, ids: readonly number[], today: string): Promise<Rename[]> {
  if (!ids.length) return [];
  const owners = await tickerOwners(sql, ids);
  const rows = await sql<
    { id: string; from: string; to: string; day: string; until: string | null }[]
  >`SELECT DISTINCT ON (t.instrument_id, a.symbol) t.instrument_id AS id, a.symbol AS "from",
           a.other_symbol AS "to", a.ex_date::text AS day, t.until::text AS until
      FROM (SELECT instrument_id, symbol, NULL::date AS since, NULL::date AS until
              FROM store.instrument WHERE instrument_id IN ${sql(ids as number[])}
            UNION ALL
            SELECT h.instrument_id, h.symbol, h.valid_from, h.valid_to
              FROM store.symbol_history h JOIN store.instrument i USING (instrument_id)
             WHERE h.instrument_id IN ${sql(ids as number[])} AND h.symbol <> i.symbol
               AND ${lineageRow(sql)}) t
      JOIN store.corporate_action a ON a.kind = 'name_change' AND a.other_symbol = t.symbol
     WHERE a.ex_date <= ${today} AND a.symbol <> a.other_symbol
       AND (t.since IS NULL OR a.ex_date >= t.since) AND (t.until IS NULL OR a.ex_date <= t.until)
     ORDER BY t.instrument_id, a.symbol, a.ex_date DESC`;
  const known = new Set(
    (
      await sql<{ id: string; symbol: string }[]>`
        SELECT instrument_id AS id, symbol FROM store.symbol_history`
    ).map((h) => `${h.id}|${h.symbol}`),
  );
  return rows
    .map((r) => {
      // A rename from before another company took the ticker is its former owner's (N837).
      const holder = Number(r.id);
      const instrumentId = r.until === null ? ownerOn(owners, holder, r.day) : holder;
      const former = owners.get(holder)?.find((f) => f.instrumentId === instrumentId);
      const { from, to, day } = r;
      return { instrumentId, from, to, day, until: r.until ?? former?.until ?? null };
    })
    .filter((r) => !known.has(`${r.instrumentId}|${r.from}`));
}

/**
 * The splits and dividends an instrument had under its former tickers (N852). Alpaca lists an
 * action under the ticker of its day, while the bars come back under today's, adjusted for all of
 * them. Each former ticker is asked for its whole history once, and only then written to the
 * symbol history, so a run cut short asks again. A company renamed twice takes two rounds.
 */
export async function adoptFormerTickers(
  sql: Sql,
  vendor: MarketDataVendor,
  ids: readonly number[],
  range: { from: string; to: string; today: string },
  version: number,
  log: (line: string) => void = () => {},
): Promise<{ renames: number; requests: number; actions: number }> {
  let renames = 0;
  let actions = 0;
  let requests = 0;
  for (let round = 0; round < 5; round++) {
    const found = await newRenames(sql, ids, range.today);
    if (!found.length) break;
    log(
      `Former tickers: ${found.map((r) => `${r.from} (now ${r.to}, ${r.day})`).join(', ')}; ` +
        'reading their splits and dividends.',
    );
    const symbols = [...new Set(found.map((r) => r.from))].sort();
    const got = await ingestCorporateActions(sql, vendor, symbols, range, version, log);
    requests += got.requests;
    actions += got.actions;
    renames += found.length;
    await tagged(
      sql,
      { version, vendor, endpoint: 'derive:former-tickers', request: { symbols } },
      async (batch) => {
        await sql.begin(async (tx) => {
          for (const r of found) {
            const until = addDays(r.day, -1);
            await tx`
              INSERT INTO store.symbol_history
                (instrument_id, symbol, valid_from, valid_to, vendor, feed, fetched_at, batch_id)
              VALUES (${r.instrumentId}, ${r.from}, '2000-01-01', ${until},
                      ${batch.vendor}, ${batch.feed}, ${batch.fetchedAt}, ${batch.batchId}),
                     (${r.instrumentId}, ${r.to}, ${r.day}, ${r.until},
                      ${batch.vendor}, ${batch.feed}, ${batch.fetchedAt}, ${batch.batchId})
              ON CONFLICT (instrument_id, valid_from, vendor) DO UPDATE SET
                symbol = excluded.symbol, valid_to = excluded.valid_to`;
            await tx`
              UPDATE store.corporate_action SET instrument_id = ${r.instrumentId}
               WHERE vendor = ${batch.vendor} AND symbol = ${r.from} AND instrument_id IS NULL
                 AND ex_date <= ${until}`;
          }
        });
        return { requests: 0, rows: found.length, result: null };
      },
    );
  }
  return { renames, requests, actions };
}

export interface RecomputeResult {
  instruments: number;
  readjusted: number;
  unpriced: number;
  /** Events whose factor is the one Alpaca itself applied, not the arithmetic's (N838, N852). */
  served: number;
  /** Prices of Alpaca's split-and-dividend bars, and those the factors reproduce. */
  prices: number;
  reproduced: number;
  /** Stocks that keep the factors they had, as the new ones fit Alpaca's daily bars worse (N875). */
  keptFormer: MadeWorse[];
}

/** An instrument's daily bars with both of Alpaca's adjusted versions, for days that have all three. */
async function servedDays(sql: Sql, id: number): Promise<ServedDay[]> {
  const rows = await sql<(ServedDay & { symbol: string })[]>`
    SELECT b.day::text AS day, b.symbol, ARRAY[b.o, b.h, b.l, b.c]::float8[] AS raw,
           ARRAY[s.o, s.h, s.l, s.c]::float8[] AS split,
           ARRAY[a.o, a.h, a.l, a.c]::float8[] AS "all", ARRAY[b.v, s.v]::float8[] AS volume
      FROM store.bar_1d_raw b
      JOIN store.bar_1d_adj s
        ON s.instrument_id = b.instrument_id AND s.day = b.day AND s.adjustment = 'split'
      JOIN store.bar_1d_adj a
        ON a.instrument_id = b.instrument_id AND a.day = b.day AND a.adjustment = 'all'
     WHERE b.instrument_id = ${id} ORDER BY b.day`;
  return rows.map(({ symbol, ...d }) => withoutStrayFigures(d, symbol));
}

/** Where each side stands among a day's open, high, low and close. */
const SIDE_AT: Record<StraySide, number> = { high: 1, low: 2, close: 3 };

/**
 * A price brought back from a stray print (N921) is worked out in each adjustment by itself, so the
 * two can be a cent off the day's factor. The open stands in for it where factors are read.
 */
function withoutStrayFigures(d: ServedDay, symbol: string): ServedDay {
  const wrong = strayPrintsOf(symbol)?.get(d.day);
  if (!wrong) return d;
  const at = wrong.map(([, , side]) => SIDE_AT[side]);
  const open = (four: readonly number[]) =>
    four.map((x, i) => (at.includes(i) ? (four[0] as number) : x));
  return { ...d, raw: open(d.raw), split: open(d.split), all: open(d.all) };
}

/**
 * The actions that belong to an instrument's series: under its own ticker, and under its former
 * tickers while it had them, also when the store files those under a stock of the old name. One
 * event listed under both tickers counts once.
 */
async function actionsOf(sql: Sql, id: number, vendor: string): Promise<FactorAction[]> {
  const rows = await sql<
    {
      id: string;
      symbol: string;
      kind: ActionKind;
      ex_date: string | null;
      old_rate: string | null;
      new_rate: string | null;
      cash_rate: string | null;
      child_close: string | null;
    }[]
  >`
    SELECT a.vendor_action_id AS id, a.symbol, a.kind, a.ex_date::text AS ex_date,
           a.old_rate::text AS old_rate, a.new_rate::text AS new_rate,
           a.cash_rate::text AS cash_rate,
           (SELECT b.c::text FROM store.instrument ci
              JOIN store.bar_1d_raw b ON b.instrument_id = ci.instrument_id AND b.day = a.ex_date
             WHERE a.kind = 'spin_off' AND ci.symbol = a.other_symbol LIMIT 1) AS child_close
      FROM store.corporate_action a
     WHERE a.vendor = ${vendor} AND a.vendor_action_id IN (
       SELECT x.vendor_action_id FROM store.corporate_action x
         JOIN store.instrument i ON i.instrument_id = x.instrument_id AND i.symbol = x.symbol
        WHERE x.instrument_id = ${id} AND x.vendor = ${vendor}
       UNION
       SELECT x.vendor_action_id FROM store.symbol_history h
         JOIN store.instrument i ON i.instrument_id = h.instrument_id
         JOIN store.corporate_action x ON x.symbol = h.symbol AND x.vendor = ${vendor}
        WHERE h.instrument_id = ${id} AND ${lineageRow(sql)} AND h.symbol <> i.symbol
          AND (x.instrument_id = ${id}
               OR (x.ex_date >= h.valid_from AND (h.valid_to IS NULL OR x.ex_date <= h.valid_to))))
     ORDER BY a.vendor_action_id`;
  const seen = new Map<string, string>();
  return rows
    .filter((r) => {
      const event = [r.kind, r.ex_date, r.old_rate, r.new_rate, r.cash_rate].join('|');
      const under = seen.get(event);
      if (under === undefined) seen.set(event, r.symbol);
      return under === undefined || under === r.symbol;
    })
    .map((r) => ({
      id: r.id,
      kind: r.kind,
      exDate: r.ex_date,
      oldRate: r.old_rate,
      newRate: r.new_rate,
      cashRate: r.cash_rate,
      childClose: r.child_close,
    }));
}

/**
 * Alpaca adjusts a ticker's whole series, so a former owner's bars carry the later owners' factors.
 * `from` is the day an owner took the ticker over; null for the first owner.
 */
async function newestOwnerFirst(sql: Sql, ids: readonly number[]) {
  const owners = await tickerOwners(sql);
  const wanted = new Set(ids);
  const out: { id: number; after: number | null; from: string | null }[] = [];
  for (const [holder, formers] of owners) {
    let after: number | null = null;
    const line = [...formers.map((f) => f.instrumentId), holder];
    for (let k = line.length - 1; k >= 0; k--) {
      const id = line[k] as number;
      const until = formers[k - 1]?.until;
      if (wanted.delete(id)) out.push({ id, after, from: until ? addDays(until, 1) : null });
      after = id;
    }
  }
  return [...[...wanted].map((id) => ({ id, after: null, from: null })), ...out];
}

const allInstruments = async (sql: Sql) =>
  (await sql<{ id: string }[]>`SELECT instrument_id AS id FROM store.instrument`).map((r) =>
    Number(r.id),
  );

interface WorkedOut {
  id: number;
  current: { set_no: number; digest: string } | undefined;
  /** The rows of the current set, and those the store's data give now. */
  before: FactorRow[];
  read: ServedRead;
}

/** Each instrument's factors worked out anew, a ticker's newest owner first. Writes nothing. */
async function* workedOut(
  sql: Sql,
  ids: readonly number[],
  input: { vendor: string; asOf: string },
): AsyncGenerator<WorkedOut> {
  // What each instrument's own factors multiply its oldest bars by, with its ticker's later owners'.
  const whole = new Map<number, { split: number; all: number }>();
  let earlier: FactorAction[] = [];
  for (const { id, after, from } of await newestOwnerFirst(sql, ids)) {
    const closes = await sql<{ day: string; c: string }[]>`
      SELECT day::text AS day, c::text AS c FROM store.bar_1d_raw
      WHERE instrument_id = ${id} ORDER BY day`;
    // What Alpaca lists for a company before it took the ticker over falls among the days of the
    // owner before it (N874). Whether those bars carry it, only they can say: Chesapeake's split of
    // 2020 is in the bars of the old Chesapeake, KBSF's of 2017 is not in those of L3, whose ticker
    // it took in 2021.
    const listed = [...(await actionsOf(sql, id, input.vendor)), ...earlier];
    const own = (a: FactorAction) => from === null || a.exDate === null || a.exDate >= from;
    const events = [...new Map(listed.filter(own).map((a) => [a.id, a])).values()];
    earlier = listed.filter((a) => !own(a));
    const [current] = await sql<{ set_no: number; digest: string }[]>`
      SELECT set_no, digest FROM store.factor_set WHERE instrument_id = ${id} AND is_current`;
    const before = current ? await loadFactorRows(sql, id, current.set_no) : [];
    const base = (after !== null && whole.get(after)) || { split: 1, all: 1 };
    const read = rowsAsServed({
      days: await servedDays(sql, id),
      rowsWith: (moves) => computeFactors(closes, events, input.asOf, moves),
      actions: events,
      current: before,
      asOf: input.asOf,
      base,
    });
    whole.set(id, {
      split: base.split * Number(read.rows[0]?.cumSplit ?? 1),
      all: base.all * Number(read.rows[0]?.cumAll ?? 1),
    });
    yield { id, current, before, read };
  }
}

/** The factors every instrument would have if they were worked out now (`compare --wide --refit`). */
export async function refitEvents(
  sql: Sql,
  input: { vendor: string; asOf: string },
): Promise<Map<number, FactorRow[]>> {
  const out = new Map<number, FactorRow[]>();
  const ids = await allInstruments(sql);
  for await (const { id, read } of workedOut(sql, ids, input)) out.set(id, read.rows);
  return out;
}

/**
 * Recomputes each instrument's factors from its raw closes and actions, corrected where Alpaca's
 * own adjusted bars show another factor (`served.ts`); a changed set gets a new set number and a
 * dated readjustment row.
 *
 * Every stock with a changed set is checked on all its daily bars first (N875): readers use a stored
 * set at once, so one that fits Alpaca's bars worse than the present one is not stored.
 */
export async function recomputeFactors(
  sql: Sql,
  input: { version: number; vendor: string; feed: string; asOf: string; instrumentIds?: number[] },
  log: (line: string) => void = () => {},
): Promise<RecomputeResult> {
  const ids = input.instrumentIds?.length
    ? [...new Set(withFormers(await tickerOwners(sql, input.instrumentIds), input.instrumentIds))]
    : await allInstruments(sql);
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
  let prices = 0;
  let reproduced = 0;
  let corrected = 0;
  const all: (WorkedOut & { digest: string })[] = [];
  for await (const w of workedOut(sql, ids, input))
    all.push({ ...w, digest: factorDigest(w.read.rows) });
  const changedIds = all.filter((w) => w.current?.digest !== w.digest).map((w) => w.id);
  const holders = changedIds.length
    ? await sql<{ id: string; holder: string; symbol: string }[]>`
        SELECT i.instrument_id AS id, h.instrument_id AS holder, h.symbol
          FROM store.instrument i
          JOIN store.instrument h ON h.instrument_id = coalesce(i.ticker_of, i.instrument_id)
         WHERE i.instrument_id IN ${sql(changedIds)} ORDER BY h.symbol`
    : [];
  const keptFormer = await madeWorse(
    sql,
    [...new Map(holders.map((h) => [h.holder, h])).values()].map((h) => ({
      instrumentId: Number(h.holder),
      symbol: h.symbol,
    })),
    input.asOf,
    new Map(all.map((w) => [w.id, w.read.rows])),
  );
  // A ticker's owners are adjusted as one series, so they keep their sets together.
  const kept = new Set(keptFormer.map((k) => k.instrumentId));
  const keeps = new Set(holders.filter((h) => kept.has(Number(h.holder))).map((h) => Number(h.id)));
  for (const { id, current, before, read, digest } of all) {
    const { rows } = read;
    prices += read.prices;
    reproduced += read.after;
    if (read.corrected) corrected += 1;
    unpriced += rows.filter((r) => r.status === 'unpriced').length;
    served += rows.filter((r) => r.status === 'vendor_adjusted').length;
    if (current?.digest === digest || keeps.has(id)) continue;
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
      for (const part of insertParts(rows, INSERT_ROWS)) {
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
  if (prices)
    log(
      `Factors reproduce ${reproduced} of ${prices} of Alpaca's adjusted prices; ` +
        `its bars corrected ${corrected} instruments.`,
    );
  for (const k of keptFormer) log(keptText(k));
  return { instruments: ids.length, readjusted, unpriced, served, prices, reproduced, keptFormer };
}

export const keptText = (k: MadeWorse) =>
  `${k.symbol} keeps its former factors: with the new ones ${k.after} daily bars would differ from ` +
  `Alpaca's, with these ${k.before} do.`;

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
