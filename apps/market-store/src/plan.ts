import { tradingDays } from '@tm/domain';
import type { Sql } from './db';
import { MINUTE_FROM, monthsBetween } from './intraday';
import { OPTION_BARS_FROM, storeOptionUnderlyings } from './options-store';

/**
 * `plan` (N818): request counts, run time and size of the full backfills and
 * the nightly increments, from what the store holds now and the assumptions
 * below. It sends no request. The assumptions are rough; the backfills log
 * their real counts as they go, and `plan` read again mid-way uses the ledger.
 */

export const ASSUME = {
  /** Instruments in scope (b) when the store has none yet (ADR 0223: about 1,300). */
  instruments: 1_300,
  /** 1-minute bars a symbol has on an average trading day, extended hours included (±30%). */
  minuteBarsPerDay: 600,
  /** Alpaca 5Min bars a symbol has on an average trading day (16 hours, thin early and late). */
  fiveMinuteBarsPerDay: 150,
  /** Bars a page holds (limit=10,000). */
  pageBars: 10_000,
  /** Round trip of one full page (about 1 MB of JSON) from the Studio. */
  secondsPerPage: 0.6,
  /** Rows a second the store writes (upserts of 2,000 rows, one index). */
  rowsPerSecond: 50_000,
  /**
   * On-disk bytes of one intraday row, table and primary key, source tag included: measured
   * on Postgres 18 (400,000 rows: 149 bytes of heap, 36 of primary key).
   */
  bytesPerMinuteRow: 185,
  /** S&P 500 and seed underlyings' contracts listed with expiries from February 2024 on. */
  contracts: 2_500_000,
  /** Days with trades a contract has in its life (most strikes trade on few days). */
  optionBarsPerContract: 25,
  /** Opening 30-minute bars per contract (the days its first half hour traded). */
  openBarsPerContract: 12,
  /** 30-minute bars a contract has per traded day, of which the store keeps the first. */
  thirtyMinuteBarsPerDay: 4,
  bytesPerOptionRow: 160,
} as const;

export interface PlanLine {
  dataset: string;
  requests: number;
  /** Requests still to send (from the ledger), where the store can tell. */
  remaining: number;
  rows: number;
  bytes: number;
  /** Minutes at the store's cap alone, and at `concurrency` pages in flight. */
  minutesAtCap: number;
  minutesExpected: number;
  /** Hours to write the rows. */
  writeHours: number;
  note: string;
}

const ceil = Math.ceil;

function line(
  dataset: string,
  requests: number,
  remaining: number,
  rows: number,
  bytes: number,
  cap: number,
  concurrency: number,
  note: string,
): PlanLine {
  const perMinute = Math.min(cap, (concurrency * 60) / ASSUME.secondsPerPage);
  return {
    dataset,
    requests,
    remaining,
    rows,
    bytes,
    minutesAtCap: remaining / cap,
    minutesExpected: remaining / perMinute,
    writeHours: rows / ASSUME.rowsPerSecond / 3600,
    note,
  };
}

/** The estimates (pure) from counts the store gives. */
export function planEstimates(input: {
  instruments: number;
  minuteFrom: string;
  to: string;
  /** Instrument-months of 1-minute bars already done. */
  minuteUnitsDone: number;
  underlyings: number;
  contracts: number | null;
  optionUnitsDone: number;
  optionUnitsTotal: number | null;
  cap: number;
  concurrency: number;
}): PlanLine[] {
  const days = tradingDays(input.minuteFrom, input.to).length;
  const months = monthsBetween(input.minuteFrom, input.to).length;
  const n = input.instruments;
  // Requests per (100 symbols × month): its bars over 10,000 a page, at least one.
  const unitBars = (perDay: number) => (Math.min(100, n) * days * perDay) / months;
  const unitRequests = (perDay: number) => Math.max(1, ceil(unitBars(perDay) / ASSUME.pageBars));
  const groups = ceil(n / 100);
  const minuteReq = groups * months * unitRequests(ASSUME.minuteBarsPerDay);
  const minuteDone = Math.min(1, input.minuteUnitsDone / Math.max(1, n * months));
  const minuteRows = n * days * ASSUME.minuteBarsPerDay;
  const fiveReq = groups * months * unitRequests(ASSUME.fiveMinuteBarsPerDay);
  const fiveRows = n * days * ASSUME.fiveMinuteBarsPerDay;

  const contracts = input.contracts ?? ASSUME.contracts;
  const contractReq = input.underlyings * 2 + ceil(contracts / ASSUME.pageBars);
  // One request a 100 contracts of a month, more pages where bars exceed 10,000.
  const optionBatches = ceil(contracts / 100);
  const dailyPages = Math.max(1, ceil((100 * ASSUME.optionBarsPerContract) / ASSUME.pageBars));
  const openPages = Math.max(
    1,
    ceil((100 * ASSUME.optionBarsPerContract * ASSUME.thirtyMinuteBarsPerDay) / ASSUME.pageBars),
  );
  const optionDone =
    input.optionUnitsTotal && input.optionUnitsTotal > 0
      ? Math.min(1, input.optionUnitsDone / input.optionUnitsTotal)
      : 0;
  const optRows = contracts * ASSUME.optionBarsPerContract;
  const openRows = contracts * ASSUME.openBarsPerContract;

  const nightlyMinute =
    groups * ceil((Math.min(100, n) * 8 * ASSUME.minuteBarsPerDay) / ASSUME.pageBars);
  // Contracts alive on a night: about a third of those listed over the period.
  const alive = ceil(contracts / 3);
  const nightlyOptions = input.underlyings + 2 * ceil(alive / 100);
  const c = input.cap;
  const k = input.concurrency;
  const minuteYears = `${input.minuteFrom} to ${input.to}`;
  return [
    line(
      '1-minute bars',
      minuteReq,
      Math.round(minuteReq * (1 - minuteDone)),
      minuteRows,
      minuteRows * ASSUME.bytesPerMinuteRow,
      c,
      k,
      `${n} instruments × ${days} trading days (${minuteYears}) × ~${ASSUME.minuteBarsPerDay} bars a day; ${Math.round(minuteDone * 100)}% of symbol-months done`,
    ),
    line(
      "Alpaca's 5Min bars (only with --series 5m)",
      fiveReq,
      fiveReq,
      fiveRows,
      fiveRows * ASSUME.bytesPerMinuteRow,
      c,
      k,
      `needed only if compare-5m finds the 5-minute bars built from 1-minute differ from Alpaca's`,
    ),
    line(
      'option contracts',
      contractReq,
      contractReq,
      contracts,
      contracts * 400,
      c,
      k,
      `${input.underlyings} underlyings, ${input.contracts === null ? `~${contracts} contracts (assumed; not listed yet)` : `${contracts} contracts listed`}`,
    ),
    line(
      'option daily bars',
      optionBatches * dailyPages,
      Math.round(optionBatches * dailyPages * (1 - optionDone)),
      optRows,
      optRows * ASSUME.bytesPerOptionRow,
      c,
      k,
      `from ${OPTION_BARS_FROM}, ~${ASSUME.optionBarsPerContract} traded days a contract`,
    ),
    line(
      'option opening 30-minute bars',
      optionBatches * openPages,
      Math.round(optionBatches * openPages * (1 - optionDone)),
      openRows,
      openRows * ASSUME.bytesPerOptionRow,
      c,
      k,
      'the fill VWAP of options back tests (N664); --without-opening leaves them out',
    ),
    line(
      'nightly: 1-minute (8 days again)',
      nightlyMinute,
      nightlyMinute,
      n * 8 * ASSUME.minuteBarsPerDay,
      0,
      c,
      k,
      'each night, once the backfill has started',
    ),
    line(
      'nightly: options (new listings, 8 days of bars)',
      nightlyOptions,
      nightlyOptions,
      alive * 3,
      0,
      c,
      k,
      `about ${alive} live contracts`,
    ),
  ];
}

/** The plan from the store's own counts (no vendor request). */
export async function storePlan(
  sql: Sql,
  input: { to: string; minuteFrom?: string; cap: number; concurrency: number },
): Promise<PlanLine[]> {
  const [inst] = await sql<
    { n: string }[]
  >`SELECT count(*) AS n FROM store.instrument WHERE in_scope`;
  const [units] = await sql<{ n: string }[]>`
    SELECT count(*) AS n FROM store.intraday_progress p
     WHERE series = 'bar_1m'
       AND through >= least(${input.to}::date, (date_trunc('month', month) + interval '1 month - 1 day')::date)`;
  const [contracts] = await sql<{ n: string }[]>`SELECT count(*) AS n FROM store.option_contract`;
  const [listed] = await sql<{ n: string }[]>`
    SELECT count(*) AS n FROM store.option_progress WHERE series = 'contracts'`;
  const [optUnits] = await sql<{ done: string; total: string }[]>`
    SELECT count(*) FILTER (WHERE p.through IS NOT NULL) AS done, count(*) AS total
      FROM (SELECT DISTINCT underlying_symbol AS u, to_char(expiry, 'YYYY-MM') AS m
              FROM store.option_contract WHERE expiry >= ${OPTION_BARS_FROM}::date) c
      LEFT JOIN store.option_progress p
        ON p.series = 'option_1d' AND p.underlying = c.u AND p.unit = c.m`;
  const underlyings = (await storeOptionUnderlyings(sql)).length;
  const held = Number(inst?.n ?? 0);
  return planEstimates({
    instruments: held || ASSUME.instruments,
    minuteFrom: input.minuteFrom ?? MINUTE_FROM,
    to: input.to,
    minuteUnitsDone: Number(units?.n ?? 0),
    underlyings,
    contracts: Number(listed?.n ?? 0) > 0 ? Number(contracts?.n ?? 0) : null,
    optionUnitsDone: Number(optUnits?.done ?? 0),
    optionUnitsTotal: Number(listed?.n ?? 0) > 0 ? Number(optUnits?.total ?? 0) : null,
    cap: input.cap,
    concurrency: input.concurrency,
  });
}

const fmt = (n: number) => Math.round(n).toLocaleString('en-US');
const dur = (minutes: number) =>
  minutes < 90 ? `${fmt(minutes)} min` : `${(minutes / 60).toFixed(1)} h`;

/** The plan as lines for people. */
export function planText(lines: readonly PlanLine[], cap: number, concurrency: number): string[] {
  const out = [
    `Plan (no request sent). Cap ${fmt(cap)} requests a minute; ${concurrency} units side by side at ~${ASSUME.secondsPerPage} s a page.`,
  ];
  for (const l of lines) {
    out.push(
      `- ${l.dataset}: ${fmt(l.requests)} requests (${fmt(l.remaining)} to go): ` +
        `${dur(l.minutesAtCap)} at the cap, about ${dur(l.minutesExpected)} as run; ` +
        `${fmt(l.rows)} rows${l.bytes ? `, ~${(l.bytes / 1e9).toFixed(1)} GB` : ''}, ` +
        `~${l.writeHours.toFixed(1)} h of writes. ${l.note}.`,
    );
  }
  out.push(
    'Outlook windows (08:40–09:30, 15:20–16:51 or 12:20–13:51, 21:00–21:50 New York) pause every request and add to these times.',
  );
  return out;
}
