import { addDays, isTradingDay, nyDate } from '@tm/domain';
import type postgres from 'postgres';
import type { FetchText } from './lab-index';

/**
 * VIX futures' daily settlements for the index outlook's sentiment family
 * (outlook-model 4, spec reading 52): the front and second monthly contracts'
 * settlement prices, whose ratio is the futures' term structure. Read from
 * Cboe's free per-contract history files, one CSV per monthly contract, under
 * the same terms as the VIX files already read (owner, 2026-12-19: permission
 * covered; no browser-style headers). Settlements only; weekly contracts are
 * not read.
 *
 * `first_seen` is when this computer first held a contract's day: the live
 * runs use a value only from then on (the evening run reads the session
 * before the prior close, the pre-open run the prior close). A later file that
 * gives another settlement replaces `settle` and is logged; `first_value`
 * keeps what was first seen.
 */

/** Cboe's per-contract VX history files. */
export const VX_HISTORY_URL =
  'https://cdn.cboe.com/data/us/futures/market_statistics/historical_data/VX';
/** The first front month the features need: the contract settling in January 2016. */
export const VX_FROM = '2016-01';

export const LAB_VX_SCHEMA = [
  `CREATE SCHEMA IF NOT EXISTS lab`,
  `CREATE TABLE IF NOT EXISTS lab.vx_settlement (
     expiry date NOT NULL,
     day date NOT NULL,
     settle double precision NOT NULL,
     first_value double precision NOT NULL,
     first_seen timestamptz NOT NULL DEFAULT now(),
     changed_at timestamptz,
     PRIMARY KEY (expiry, day)
   )`,
];

/** The business day on or before `day` (Cboe's holidays are the NYSE's). */
function onOrBefore(day: string): string {
  let d = day;
  while (!isTradingDay(d)) d = addDays(d, -1);
  return d;
}

/**
 * A monthly VIX future's final settlement date (Cboe's contract rules): the
 * Wednesday 30 days before the third Friday of the next month, that Friday
 * moved to the business day before when it is a holiday (2022's Good Friday:
 * March 2022 settled on Tuesday the 15th), and the day itself moved to the
 * business day before when it is a holiday. `month` is the contract's month, YYYY-MM.
 */
export function vxExpiry(month: string): string {
  const [y = 0, m = 0] = month.split('-').map(Number);
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  const first = `${ny}-${String(nm).padStart(2, '0')}-01`;
  const dow = new Date(`${first}T12:00:00Z`).getUTCDay();
  const friday = addDays(first, ((5 - dow + 7) % 7) + 14);
  return onOrBefore(addDays(onOrBefore(friday), -30));
}

/**
 * The front and second monthly contracts on a day: the next two monthly expiries after it (a
 * contract on its own final settlement day is no longer the front month), never the next two
 * held, so a missing front row is a missing day (the features' `vx_pair`).
 */
export function vxPair(day: string): [string, string] {
  const [front, second] = vxContracts(day.slice(0, 7), day, 2).filter((e) => e > day);
  return [front as string, second as string];
}

/** The contract month after `month` (YYYY-MM). */
function nextMonth(month: string): string {
  const [y = 0, m = 0] = month.split('-').map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
}

/** Monthly contracts from `from` (YYYY-MM) whose expiry is on or before `through`, plus `beyond` more. */
export function vxContracts(from: string, through: string, beyond = 0): string[] {
  const out: string[] = [];
  let month = from;
  let extra = 0;
  for (let i = 0; i < 600; i++, month = nextMonth(month)) {
    const e = vxExpiry(month);
    if (e > through) {
      if (extra >= beyond) break;
      extra++;
    }
    out.push(e);
  }
  return out;
}

export const vxUrl = (expiry: string) => `${VX_HISTORY_URL}/VX_${expiry}.csv`;

const NUMBER = /^-?\d+(\.\d+)?$/;

/**
 * A contract's file as (day, settle), oldest first. Tolerant of the two date
 * forms Cboe has used (2024-12-18 and 12/18/2024) and of quoted cells; a row
 * without a positive settlement is skipped (counted).
 */
export function parseVxHistory(csv: string): {
  rows: { day: string; settle: number }[];
  skipped: number;
} {
  const lines = csv.split(/\r?\n/).filter((l) => l.trim() !== '');
  const cells = (l: string) => l.split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
  const header = cells(lines.shift() ?? '').map((h) => h.toLowerCase());
  const iDate = header.findIndex((h) => h === 'trade date' || h === 'date');
  const iSettle = header.findIndex((h) => h === 'settle' || h === 'settlement');
  if (iDate < 0 || iSettle < 0) throw new Error('The VX file has no Trade Date and Settle columns');
  const rows: { day: string; settle: number }[] = [];
  let skipped = 0;
  for (const line of lines) {
    const c = cells(line);
    const raw = c[iDate] ?? '';
    const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(raw);
    const day = us
      ? `${us[3]}-${(us[1] ?? '').padStart(2, '0')}-${(us[2] ?? '').padStart(2, '0')}`
      : /^\d{4}-\d{2}-\d{2}$/.test(raw)
        ? raw
        : null;
    const settle = c[iSettle] ?? '';
    if (!day || !NUMBER.test(settle) || Number(settle) <= 0) {
      skipped++;
      continue;
    }
    rows.push({ day, settle: Number(settle) });
  }
  rows.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  return { rows, skipped };
}

/** A file read by hand (`lab-vx fetch`) may take a minute; a run's read gives up sooner. */
export const VX_FETCH_TIMEOUT_MS = 60_000;

const fetchCsv =
  (timeoutMs: number): FetchText =>
  async (url) => {
    const res = await fetch(url, {
      headers: { accept: 'text/csv,text/plain', 'user-agent': 'TradingMagician/1.0' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
    return res.text();
  };

export interface VxResult {
  expiry: string;
  rows: number;
  added: number;
  changed: number;
  error?: string;
}

/**
 * Reads these contracts' files and stores the days not yet held. A contract
 * whose file fails is reported and the others go on. Days after the contract's
 * own expiry, and rows dated on a closed day, are left out.
 */
export async function fetchVx(
  sql: postgres.Sql,
  expiries: readonly string[],
  options: { fetchText?: FetchText; timeoutMs?: number; log?: (line: string) => void } = {},
): Promise<VxResult[]> {
  for (const statement of LAB_VX_SCHEMA) await sql.unsafe(statement);
  const get = options.fetchText ?? fetchCsv(options.timeoutMs ?? VX_FETCH_TIMEOUT_MS);
  const out: VxResult[] = [];
  for (const expiry of expiries) {
    const result: VxResult = { expiry, rows: 0, added: 0, changed: 0 };
    try {
      const rows = parseVxHistory(await get(vxUrl(expiry))).rows.filter(
        (r) => r.day <= expiry && isTradingDay(r.day),
      );
      result.rows = rows.length;
      if (rows.length) {
        // Days go as text[]: Drizzle, which shares the companion's client, turns off the driver's date[].
        const stored = await sql<{ inserted: boolean; day: string; was: number; now: number }[]>`
          with incoming as (
            select * from unnest(${rows.map((r) => r.day)}::text[]::date[], ${rows.map((r) => r.settle)}::float8[])
              as t(day, settle)),
          before as (
            select v.day, v.settle from lab.vx_settlement v
              join incoming i on i.day = v.day where v.expiry = ${expiry}::date),
          upserted as (
            insert into lab.vx_settlement (expiry, day, settle, first_value)
            select ${expiry}::date, day, settle, settle from incoming
            on conflict (expiry, day) do update set settle = excluded.settle, changed_at = now()
              where lab.vx_settlement.settle <> excluded.settle
            returning day, settle, (xmax = 0) as inserted)
          select u.inserted, u.day::text as day, b.settle as was, u.settle as now
            from upserted u left join before b on b.day = u.day`;
        for (const s of stored) {
          if (s.inserted) result.added++;
          else {
            result.changed++;
            options.log?.(`VX ${expiry} ${s.day}: settlement ${s.was} is now ${s.now}`);
          }
        }
      }
    } catch (error) {
      result.error = error instanceof Error ? error.message : String(error);
    }
    out.push(result);
  }
  return out;
}

/**
 * The contracts a run needs now: the ones settling from a week ago (a late
 * correction to the last days) to the second contract after today, so the
 * front and second month are always held.
 */
export function recentVxContracts(now: Date): string[] {
  const today = nyDate(now);
  const from = addDays(today, -40).slice(0, 7);
  return vxContracts(from, today, 2).filter((e) => e >= addDays(today, -7));
}

/** Every contract from January 2016 to the second after today: the full history. */
export function allVxContracts(now: Date): string[] {
  return vxContracts(VX_FROM, nyDate(now), 2);
}

export interface VxCoverageYear {
  year: number;
  /** Trading days with both the front and the second month's settlement. */
  days: number;
  /** Trading days of the year (up to today) without both. */
  missing: number;
}

/** Days per year with the front and the second month held (the features need both). */
export async function vxCoverage(sql: postgres.Sql, now: Date): Promise<VxCoverageYear[]> {
  const rows = await sql<{ day: string; expiry: string }[]>`
    select day::text as day, expiry::text as expiry from lab.vx_settlement where expiry > day`;
  const held = new Set(rows.map((r) => `${r.day} ${r.expiry}`));
  const out: VxCoverageYear[] = [];
  const today = nyDate(now);
  for (let y = 2016; y <= Number(today.slice(0, 4)); y++) {
    let days = 0;
    let missing = 0;
    for (let d = `${y}-01-01`; d <= `${y}-12-31` && d < today; d = addDays(d, 1)) {
      if (!isTradingDay(d)) continue;
      const [front, second] = vxPair(d);
      if (held.has(`${d} ${front}`) && held.has(`${d} ${second}`)) days++;
      else missing++;
    }
    out.push({ year: y, days, missing });
  }
  return out;
}
