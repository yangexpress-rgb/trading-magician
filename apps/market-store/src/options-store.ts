import {
  addDays,
  isRequestableOptionSymbol,
  nyDate,
  OPTION_SEED_SYMBOLS,
  regularSession,
  stockGroupSymbols,
} from '@tm/domain';
import { AlpacaRequestError } from '@tm/alpaca';
import { lastTradingDayOnOrBefore } from './coverage';
import { closeBatch, openBatch, type Batch, type Sql } from './db';
import { monthEnd, monthOf, monthsBetween, pool } from './intraday';
import type { OptionsVendor, VendorOptionBar, VendorOptionContract } from './vendor';
import { insertParts } from './util';

/**
 * Options daily bars in the store (ADR 0223 P2, N818): the contracts back
 * tests need, listed through Alpaca's contracts endpoint (active and expired),
 * and their OPRA bars from the first day Alpaca serves them (February 2024),
 * raw and tagged. Beside each daily bar the store keeps the session's first
 * 30-minute bar, whose VWAP is the fill price Railway's options back tests use
 * (N664, ADR 0183).
 *
 * The underlyings are the app's options seed list (OPTION_SEED_SYMBOLS) and
 * every S&P 500 member since February 2024 (the universe's `sp500` periods,
 * and the app's current list), as Railway records chains for (ADR 0134). An
 * underlying a back test had fetched (N846), such as a sector ETF, is kept up
 * with them (N873).
 *
 * Resumable and idempotent: contracts per underlying, bars per underlying and
 * expiry month, each a row in `store.option_progress` with the last day asked.
 */

/** Alpaca's option bars begin in February 2024 (options data brief v2 §5.2; options-history.ts). */
export const OPTION_BARS_FROM = '2024-02-01';
/** How far ahead listed expiries are read (LEAPS run about three years). */
export const CONTRACTS_AHEAD_DAYS = 3 * 366;
/** Contracts per option bars request. */
export const OPTION_SYMBOLS = 100;
const INSERT_ROWS = 2_000;

export type OptionBarSeries = 'option_1d' | 'option_open30';

export const OPTION_SERIES: Record<
  OptionBarSeries,
  { table: string; timeframe: '1Day' | '30Min'; endpoint: string }
> = {
  option_1d: {
    table: 'store.option_bar_1d_raw',
    timeframe: '1Day',
    endpoint: '/v1beta1/options/bars?timeframe=1Day',
  },
  option_open30: {
    table: 'store.option_bar_open30_raw',
    timeframe: '30Min',
    endpoint: '/v1beta1/options/bars?timeframe=30Min (session-opening bar only)',
  },
};

const HOUR = 3_600_000;
/** The New York date of an option bar: daily bars by their noon, 30-minute bars by their start. */
export const optionBarDay = (series: OptionBarSeries, t: string) =>
  nyDate(new Date(Date.parse(t) + (series === 'option_1d' ? 12 * HOUR : 0)));

/** The underlyings whose contracts the store holds (pure over the membership periods given). */
export function optionUnderlyings(
  sp500Periods: readonly { symbol: string; toDate: string | null }[],
  current: readonly string[] = stockGroupSymbols('sp500'),
): string[] {
  const out = new Set<string>(OPTION_SEED_SYMBOLS);
  for (const s of current) out.add(s);
  for (const p of sp500Periods)
    if (p.toDate === null || p.toDate >= OPTION_BARS_FROM) out.add(p.symbol);
  return [...out].sort();
}

export async function storeOptionUnderlyings(sql: Sql): Promise<string[]> {
  const rows = await sql<{ symbol: string; to_date: string | null }[]>`
    SELECT symbol, to_date::text AS to_date FROM store.membership_period WHERE group_id = 'sp500'`;
  const listed = optionUnderlyings(rows.map((r) => ({ symbol: r.symbol, toDate: r.to_date })));
  return [...new Set([...listed, ...(await listedThrough(sql)).keys()])].sort();
}

async function tag(
  sql: Sql,
  vendor: OptionsVendor,
  version: number,
  endpoint: string,
  request: Record<string, unknown>,
): Promise<Batch> {
  return openBatch(sql, {
    version,
    vendor: vendor.vendor,
    feed: vendor.optionsFeed,
    endpoint,
    request,
  });
}

async function markProgress(
  sql: Sql,
  batch: Batch,
  row: { series: string; underlying: string; unit: string; through: string; rows: number },
  version: number,
) {
  await sql`
    INSERT INTO store.option_progress
      (series, underlying, unit, through, rows, store_version, vendor, feed, fetched_at, batch_id)
    VALUES (${row.series}, ${row.underlying}, ${row.unit}, ${row.through}, ${row.rows}, ${version},
            ${batch.vendor}, ${batch.feed}, ${batch.fetchedAt}, ${batch.batchId})
    ON CONFLICT (series, underlying, unit) DO UPDATE SET
      through = greatest(option_progress.through, excluded.through), rows = excluded.rows,
      store_version = excluded.store_version, fetched_at = excluded.fetched_at,
      batch_id = excluded.batch_id, vendor = excluded.vendor, feed = excluded.feed`;
}

async function writeContracts(sql: Sql, batch: Batch, list: readonly VendorOptionContract[]) {
  let rows = 0;
  for (const contracts of insertParts(list, INSERT_ROWS)) {
    const part = contracts.map((c) => ({
      symbol: c.symbol,
      underlying_symbol: c.underlying,
      root_symbol: c.rootSymbol,
      expiry: c.expiry,
      option_right: c.right,
      strike: c.strike,
      status: c.status,
      payload: sql.json(c.payload as never),
      vendor: batch.vendor,
      feed: batch.feed,
      fetched_at: batch.fetchedAt,
      batch_id: batch.batchId,
    }));
    const r = await sql`
      INSERT INTO store.option_contract ${sql(part)}
      ON CONFLICT (vendor, symbol) DO UPDATE SET
        underlying_symbol = excluded.underlying_symbol, root_symbol = excluded.root_symbol,
        expiry = excluded.expiry, option_right = excluded.option_right, strike = excluded.strike,
        status = excluded.status, payload = excluded.payload, fetched_at = excluded.fetched_at,
        batch_id = excluded.batch_id
      WHERE (option_contract.status, option_contract.payload)
        IS DISTINCT FROM (excluded.status, excluded.payload)`;
    rows += r.count;
  }
  return rows;
}

/** The day each underlying's contracts were last listed. */
export async function listedThrough(sql: Sql): Promise<Map<string, string>> {
  const rows = await sql<{ underlying: string; through: string }[]>`
    SELECT underlying, through::text AS through FROM store.option_progress
     WHERE series = 'contracts' AND unit = 'all'`;
  return new Map(rows.map((r) => [r.underlying, r.through]));
}

export interface ContractCounts {
  requests: number;
  contracts: number;
  underlyings: number;
  /** The names Alpaca does not list options for, left out of the listing (N869). */
  refused?: string[];
}

/**
 * Alpaca's answer to a name it lists no options for, such as a former ticker (BK since it became
 * BNY): "invalid underlying symbols: BK". Every other error stays an error.
 */
export const isRefusedUnderlying = (e: unknown): boolean =>
  e instanceof AlpacaRequestError &&
  e.status >= 400 &&
  e.status < 500 &&
  /invalid underlying symbol/i.test(e.message);

/**
 * Lists each underlying's contracts (expired, then active) with expiries from
 * February 2024 to three years ahead. `activeOnly` (the nightly increment)
 * lists only active contracts expiring from `today` on, for new listings, and
 * after a night missed also those that expired since the last listing (N846).
 * Underlyings already listed are skipped unless `refresh`.
 *
 * With `skipRefused` (the backfill and the nightly update) a name Alpaca refuses is left out and
 * named in the counts, and the others go on (N869). It is not marked as listed, so a back test on
 * it still says that the store does not hold its options.
 */
export async function discoverContracts(
  sql: Sql,
  vendor: OptionsVendor,
  underlyings: readonly string[],
  input: {
    today: string;
    version: number;
    activeOnly?: boolean;
    refresh?: boolean;
    skipRefused?: boolean | undefined;
  },
  options: { concurrency?: number } = {},
  log: (line: string) => void = () => {},
): Promise<ContractCounts> {
  const done = await listedThrough(sql);
  const lastNight = lastTradingDayOnOrBefore(addDays(input.today, -1));
  const todo = underlyings.filter((u) => input.refresh || input.activeOnly || !done.has(u));
  const total: ContractCounts = { requests: 0, contracts: 0, underlyings: 0 };
  const lte = addDays(input.today, CONTRACTS_AHEAD_DAYS);
  await pool(todo, options.concurrency ?? 1, async (underlying) => {
    const batch = await tag(sql, vendor, input.version, '/v2/options/contracts', {
      underlying,
      activeOnly: !!input.activeOnly,
    });
    try {
      let requests = 0;
      let rows = 0;
      const since = done.get(underlying);
      const missed = since !== undefined && since < lastNight;
      const statuses =
        input.activeOnly && !missed ? (['active'] as const) : (['inactive', 'active'] as const);
      for (const status of statuses) {
        const recent = status === 'inactive' ? (since ?? input.today) : input.today;
        const r = await vendor.optionContracts(
          underlying,
          {
            status,
            expirationGte: input.activeOnly ? recent : OPTION_BARS_FROM,
            expirationLte: lte,
          },
          async (page) => {
            rows += await writeContracts(sql, batch, page);
          },
        );
        requests += r.requests;
      }
      const [n] = await sql<{ n: string }[]>`
        SELECT count(*) AS n FROM store.option_contract
        WHERE underlying_symbol = ${underlying} AND vendor = ${vendor.vendor}`;
      // Expired contracts are listed once; the nightly pass keeps `through` at today.
      if (!input.activeOnly || done.has(underlying))
        await markProgress(
          sql,
          batch,
          {
            series: 'contracts',
            underlying,
            unit: 'all',
            through: input.today,
            rows: Number(n?.n ?? 0),
          },
          input.version,
        );
      await closeBatch(sql, batch, { status: 'done', requests, rows });
      total.requests += requests;
      total.contracts += rows;
      total.underlyings += 1;
      log(`Contracts ${underlying}: ${rows} new or changed, ${requests} requests.`);
    } catch (e) {
      await closeBatch(sql, batch, { status: 'failed', requests: 0, rows: 0 }).catch(() => {});
      if (!input.skipRefused || !isRefusedUnderlying(e)) throw e;
      (total.refused ??= []).push(underlying);
      log(`Contracts ${underlying}: left out, Alpaca lists no options under this name.`);
    }
  });
  total.refused?.sort();
  return total;
}

/** One unit of option bars: an underlying's contracts expiring in one month, and the days to ask. */
export interface OptionUnit {
  underlying: string;
  month: string;
  from: string;
  to: string;
  contracts: { contractId: number; symbol: string }[];
}

/**
 * The option bar units still to do (pure): for each underlying and expiry
 * month, the days from February 2024 (or after the ledger's `through`) to the
 * month's end or `to`, whichever is first. `refetchFrom` asks again from that
 * day; `knownOnlyRecent` limits underlyings already in the ledger to the months
 * that reach it. A unit always starts no later than the first day not yet read,
 * because the ledger counts every day up to `through` as read (N845).
 */
export function planOptionUnits(
  contracts: readonly { contractId: number; symbol: string; underlying: string; expiry: string }[],
  done: ReadonlyMap<string, ReadonlyMap<string, string>>,
  to: string,
  options: { refetchFrom?: string; knownOnlyRecent?: boolean } = {},
): OptionUnit[] {
  const groups = new Map<string, OptionUnit>();
  for (const c of contracts) {
    if (c.expiry < OPTION_BARS_FROM || !isRequestableOptionSymbol(c.symbol)) continue;
    const month = monthOf(c.expiry);
    const unitTo = monthEnd(month) < to ? monthEnd(month) : to;
    const ledger = done.get(c.underlying);
    const through = ledger?.get(month);
    let from = OPTION_BARS_FROM;
    if (through !== undefined) from = addDays(through, 1);
    if (options.knownOnlyRecent && ledger && ledger.size > 0) {
      if (!options.refetchFrom) continue;
      const partly = through !== undefined && through < unitTo;
      if (unitTo < options.refetchFrom && !partly) continue;
    }
    if (options.refetchFrom && options.refetchFrom < from) {
      from = options.refetchFrom > OPTION_BARS_FROM ? options.refetchFrom : OPTION_BARS_FROM;
    }
    if (from > unitTo) continue;
    const key = `${c.underlying}|${month}`;
    const g = groups.get(key) ?? {
      underlying: c.underlying,
      month,
      from,
      to: unitTo,
      contracts: [],
    };
    if (from < g.from) g.from = from;
    g.contracts.push({ contractId: c.contractId, symbol: c.symbol });
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) =>
    a.month !== b.month ? (a.month < b.month ? -1 : 1) : a.underlying < b.underlying ? -1 : 1,
  );
}

async function optionLedger(sql: Sql, series: OptionBarSeries) {
  const rows = await sql<{ underlying: string; unit: string; through: string }[]>`
    SELECT underlying, unit, through::text AS through FROM store.option_progress
     WHERE series = ${series}`;
  const out = new Map<string, Map<string, string>>();
  for (const r of rows) {
    const m = out.get(r.underlying) ?? new Map<string, string>();
    m.set(r.unit, r.through);
    out.set(r.underlying, m);
  }
  return out;
}

async function writeOptionBars(
  sql: Sql,
  series: OptionBarSeries,
  batch: Batch,
  rows: Record<string, unknown>[],
): Promise<{ inserted: number; changed: number }> {
  const table = OPTION_SERIES[series].table;
  let inserted = 0;
  let changed = 0;
  for (const part of insertParts(rows, INSERT_ROWS)) {
    const r = await sql<{ inserted: boolean }[]>`
      INSERT INTO ${sql(table)} ${sql(part)}
      ON CONFLICT (contract_id, day) DO UPDATE SET
        t = excluded.t, o = excluded.o, h = excluded.h, l = excluded.l, c = excluded.c,
        v = excluded.v, n = excluded.n, vw = excluded.vw, vendor = excluded.vendor,
        feed = excluded.feed, fetched_at = excluded.fetched_at, batch_id = excluded.batch_id
      WHERE (${sql(table)}.t, ${sql(table)}.o, ${sql(table)}.h, ${sql(table)}.l, ${sql(table)}.c,
             ${sql(table)}.v, ${sql(table)}.n, ${sql(table)}.vw)
        IS DISTINCT FROM (excluded.t, excluded.o, excluded.h, excluded.l, excluded.c,
             excluded.v, excluded.n, excluded.vw)
      RETURNING (xmax = 0) AS inserted`;
    for (const x of r) {
      if (x.inserted) inserted += 1;
      else changed += 1;
    }
  }
  return { inserted, changed };
}

const num = (n: number | undefined) =>
  n === undefined || n === null || !Number.isFinite(n) ? null : String(n);

/** The session-opening 30-minute bar, or undefined for any other (pure). */
export function isOpeningBar(t: string): boolean {
  const start = new Date(Date.parse(t)).toISOString();
  return regularSession(nyDate(new Date(Date.parse(t))))?.open === start;
}

/** The stored contracts of these underlyings, in symbol order. */
async function contractsOf(sql: Sql, underlyings: readonly string[]) {
  const rows = await sql<{ id: string; symbol: string; underlying: string; expiry: string }[]>`
    SELECT contract_id AS id, symbol, underlying_symbol AS underlying, expiry::text AS expiry
      FROM store.option_contract
     WHERE underlying_symbol IN ${sql(underlyings as string[])}
     ORDER BY symbol`;
  return rows.map((r) => ({
    contractId: Number(r.id),
    symbol: r.symbol,
    underlying: r.underlying,
    expiry: r.expiry,
  }));
}

/** An options back test's need (N846): an underlying's contracts and their bars to a day. */
export interface OptionNeed {
  underlying: string;
  to: string;
}

/**
 * The underlyings whose contracts were not listed since the day asked, or whose contract bars
 * (daily, or the session-opening ones) are not read to it. Days after `final` are not required.
 */
export async function lackingOptions(
  sql: Sql,
  needs: readonly OptionNeed[],
  final: string,
): Promise<string[]> {
  const listed = needs.length ? await listedThrough(sql) : new Map<string, string>();
  const out = new Set<string>();
  const ledgers = needs.length
    ? [await optionLedger(sql, 'option_1d'), await optionLedger(sql, 'option_open30')]
    : [];
  for (const need of needs) {
    if (out.has(need.underlying)) continue;
    const to = need.to < final ? need.to : final;
    const through = listed.get(need.underlying);
    if (through === undefined || through < to) {
      out.add(need.underlying);
      continue;
    }
    const contracts = await contractsOf(sql, [need.underlying]);
    if (ledgers.some((ledger) => planOptionUnits(contracts, ledger, to).length > 0))
      out.add(need.underlying);
  }
  return [...out];
}

/**
 * Lists these underlyings' contracts and reads what their bars lack through `to` (N846), for a
 * back test that needs them now. `backfill-options` and the nightly update do the rest.
 */
export async function fetchOptions(
  sql: Sql,
  vendor: OptionsVendor,
  underlyings: readonly string[],
  input: { today: string; to: string; version: number },
  options: { concurrency?: number } = {},
  log: (line: string) => void = () => {},
): Promise<void> {
  await listAll(sql, vendor, underlyings, input, options, log);
  for (const series of ['option_1d', 'option_open30'] as const)
    await ingestOptionBars(sql, vendor, series, underlyings, input, options, log);
}

/** Every contract of the underlyings never listed, and the new ones of those listed before. */
export async function listAll(
  sql: Sql,
  vendor: OptionsVendor,
  underlyings: readonly string[],
  input: { today: string; version: number; skipRefused?: boolean },
  options: { concurrency?: number } = {},
  log: (line: string) => void = () => {},
): Promise<{ added: ContractCounts; listedAgain: ContractCounts }> {
  const listed = await listedThrough(sql);
  const { today, version, skipRefused } = input;
  const fresh = underlyings.filter((u) => !listed.has(u));
  const known = underlyings.filter((u) => (listed.get(u) ?? today) < today);
  return {
    added: await discoverContracts(
      sql,
      vendor,
      fresh,
      { today, version, skipRefused },
      options,
      log,
    ),
    listedAgain: await discoverContracts(
      sql,
      vendor,
      known,
      { today, version, activeOnly: true, skipRefused },
      options,
      log,
    ),
  };
}

export interface OptionBarCounts {
  requests: number;
  inserted: number;
  changed: number;
  units: number;
}

export async function ingestOptionBars(
  sql: Sql,
  vendor: OptionsVendor,
  series: OptionBarSeries,
  underlyings: readonly string[],
  input: { to: string; version: number; refetchFrom?: string; knownOnlyRecent?: boolean },
  options: { concurrency?: number } = {},
  log: (line: string) => void = () => {},
): Promise<OptionBarCounts> {
  const spec = OPTION_SERIES[series];
  const contracts = await contractsOf(sql, underlyings);
  const units = planOptionUnits(contracts, await optionLedger(sql, series), input.to, input);
  const total: OptionBarCounts = { requests: 0, inserted: 0, changed: 0, units: 0 };
  log(`${series}: ${units.length} units (underlying × expiry month) to fetch.`);
  await pool(units, options.concurrency ?? 1, async (unit, i) => {
    const ids = new Map(unit.contracts.map((c) => [c.symbol, c.contractId]));
    const batch = await tag(sql, vendor, input.version, spec.endpoint, {
      underlying: unit.underlying,
      expiryMonth: unit.month,
      contracts: ids.size,
      from: unit.from,
      to: unit.to,
    });
    try {
      let inserted = 0;
      let changed = 0;
      let kept = 0;
      const got = await vendor.optionBars(
        [...ids.keys()],
        spec.timeframe,
        unit.from,
        unit.to,
        async (page) => {
          const rows: Record<string, unknown>[] = [];
          for (const [symbol, list] of page) {
            const id = ids.get(symbol);
            if (id === undefined) continue;
            for (const b of list as VendorOptionBar[]) {
              if (series === 'option_open30' && !isOpeningBar(b.t)) continue;
              const day = optionBarDay(series, b.t);
              if (day < unit.from || day > unit.to) continue;
              rows.push({
                contract_id: id,
                day,
                t: b.t,
                o: num(b.o),
                h: num(b.h),
                l: num(b.l),
                c: num(b.c),
                v: num(b.v),
                n: num(b.n),
                vw: num(b.vw),
                vendor: batch.vendor,
                feed: batch.feed,
                fetched_at: batch.fetchedAt,
                batch_id: batch.batchId,
              });
            }
          }
          kept += rows.length;
          const w = await writeOptionBars(sql, series, batch, rows);
          inserted += w.inserted;
          changed += w.changed;
        },
      );
      await markProgress(
        sql,
        batch,
        { series, underlying: unit.underlying, unit: unit.month, through: unit.to, rows: kept },
        input.version,
      );
      await closeBatch(sql, batch, {
        status: 'done',
        requests: got.requests,
        rows: inserted + changed,
      });
      total.requests += got.requests;
      total.inserted += inserted;
      total.changed += changed;
      total.units += 1;
      log(
        `${series} ${i + 1}/${units.length} ${unit.underlying} ${unit.month} (${ids.size} contracts): ` +
          `${inserted} new, ${changed} changed, ${got.requests} requests.`,
      );
    } catch (e) {
      await closeBatch(sql, batch, { status: 'failed', requests: 0, rows: 0 }).catch(() => {});
      throw e;
    }
  });
  return total;
}

/** The newest day option bars of a series are held through store-wide. */
export async function optionThrough(sql: Sql, series: OptionBarSeries): Promise<string | null> {
  const [r] = await sql<{ d: string | null }[]>`
    SELECT max(through)::text AS d FROM store.option_progress WHERE series = ${series}`;
  return r?.d ?? null;
}

/** Every month whose expiries an option range touches (for the plan). */
export const expiryMonths = (from: string, to: string) => monthsBetween(from, to);
