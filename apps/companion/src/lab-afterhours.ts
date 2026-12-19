import type { LabSymbolBarsAnswer } from '@tm/db';
import { LAB_INTRADAY_SYMBOLS_MAX } from '@tm/db';
import { regularSession, tradingDays } from '@tm/domain';
import type postgres from 'postgres';
import type { CloudData } from './cloud-data';
import { LAB_FROM, LAB_LAKE_GROUPS } from './lab';
import { membersOn, sampleDays, type AskBars } from './lab-premarket';

/**
 * Members' after-hours trading for the index outlook's evening snapshot
 * (outlook-model 4, spec reading 52). For every trading day since 2016 the ML
 * host asks Alpaca's consolidated feed (through the cloud, with the admin's
 * key) for the S&P 500 and Nasdaq-100 members' 5-minute bars from 16:05 to
 * 20:00 New York time (13:05 on a half day), by the ticker each traded under
 * that day, and keeps one summary row a member and day: bars, trades, the
 * last price by 20:00, volume and VWAP.
 *
 * The window starts five minutes after the close so the closing auction's
 * prints, which fall in the 16:00 bar, are never read as after-hours trading.
 * Raw bars are not kept. Everything stays on this computer (ADR 0210).
 */

/** The window ends at 20:00, when Alpaca's extended session ends. */
export const AFTERHOURS_TO = '20:00';
/** Minutes after the close the window starts: the closing auction's 16:00 bar is left out. */
export const AFTERHOURS_AFTER_CLOSE_MIN = 5;
/**
 * A last after-hours price further than this from the day's own close (5%) is a large move: it
 * counts only when confirmed (owner, 2026-12-19, replacing the 30% "other company" check, which
 * emptied 16 rows of which none was another company and most were real moves). First set at
 * 10%; extended to 5% by the owner's rule because single-bar 5-10% moves without a release moved
 * ah_move by up to 0.066 (SPX) and 0.170 (NDX) percentage points, above his 0.02 bar.
 */
export const AFTERHOURS_LARGE_MOVE = 0.05;
/**
 * A large move is confirmed by this many bars (after closing prints) beyond 5% from the close
 * on the same side as the last price.
 */
export const AFTERHOURS_CONFIRM_BARS = 2;
/** Releases out by this New York time confirm an evening's large move (EVENING_RELEASE_CUT). */
export const AFTERHOURS_RELEASE_CUT = '21:25';
/** A half day's close: a release from then, filed as during the session, is the evening's. */
const HALF_DAY_CLOSE = '13:00';
/** The rule a day was read under (`lab.afterhours_day.rule`): `--again large` skips days read under it. */
export const AFTERHOURS_RULE = 'large-move 2';
/**
 * A day is read only once this share of its members have their official close for it in the
 * daily bars (owner's review of PR 737): the closing-print and other-company checks need it, and
 * a day read without it would be stored as held with nothing filtered.
 */
export const AFTERHOURS_MIN_CLOSE_SHARE = 0.95;
/** Within half a cent of the official close, a bar's prices are the close itself. */
export const CLOSING_PRINT_TOLERANCE = 0.005;

/**
 * A closing print (section 5 data check note, agreed 2026-12-19): a bar whose open, high, low
 * and close all equal the member's official close, reported late after the auction (often at
 * 16:2x). It is ignored all evening: it is not after-hours trading, and as the last price it
 * would read as a 0% move.
 */
export function isClosingPrint(bar: AfterHoursBar, dayClose: number | null | undefined): boolean {
  if (!dayClose || dayClose <= 0) return false;
  return [bar.o, bar.h, bar.l, bar.c].every(
    (p) => Math.abs(p - dayClose) <= CLOSING_PRINT_TOLERANCE,
  );
}

export const LAB_AFTERHOURS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS lab.afterhours (
     day date NOT NULL,
     symbol text NOT NULL,
     ticker text NOT NULL,
     ah_bars integer NOT NULL,
     ah_trades integer NOT NULL,
     ah_first_t timestamptz,
     ah_last_t timestamptz,
     ah_last double precision,
     ah_volume double precision NOT NULL,
     ah_vwap double precision,
     ah_close_prints integer NOT NULL DEFAULT 0,
     ah_other_company boolean NOT NULL DEFAULT false,
     PRIMARY KEY (day, symbol)
   )`,
  `ALTER TABLE lab.afterhours ADD COLUMN IF NOT EXISTS ah_close_prints integer NOT NULL DEFAULT 0`,
  `ALTER TABLE lab.afterhours ADD COLUMN IF NOT EXISTS ah_other_company boolean NOT NULL DEFAULT false`,
  `ALTER TABLE lab.afterhours ADD COLUMN IF NOT EXISTS ah_large_bars integer NOT NULL DEFAULT 0`,
  `ALTER TABLE lab.afterhours ADD COLUMN IF NOT EXISTS ah_unconfirmed boolean NOT NULL DEFAULT false`,
  `CREATE TABLE IF NOT EXISTS lab.afterhours_day (
     day date PRIMARY KEY,
     members integer NOT NULL,
     with_bars integer NOT NULL,
     fetched_at timestamptz NOT NULL DEFAULT now()
   )`,
  `ALTER TABLE lab.afterhours_day ADD COLUMN IF NOT EXISTS rule text`,
];

/** One of Alpaca's 5-minute bars as it delivers them; `n` is the number of trades. */
export interface AfterHoursBar {
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  n?: number;
  vw?: number;
}

export interface AfterHoursRow {
  day: string;
  symbol: string;
  ticker: string;
  ahBars: number;
  ahTrades: number;
  ahFirstT: string | null;
  ahLastT: string | null;
  ahLast: number | null;
  ahVolume: number;
  ahVwap: number | null;
  /** Bars left out as closing prints at the official close. */
  ahClosePrints: number;
  /**
   * Emptied as another company's by the retired 30% check; kept so rows stored before the change
   * are told apart. New reads never set it.
   */
  ahOtherCompany: boolean;
  /**
   * Bars (closing prints left out) whose close is more than 5% from the day's official close, on
   * the same side as the last price.
   */
  ahLargeBars: number;
  /**
   * The last price is more than 5% from the close with no release that evening and fewer than
   * two bars beyond 5%: the row is kept (it traded), but its price is not read as a move.
   */
  ahUnconfirmed: boolean;
}

/**
 * The window's start on a day as New York wall time: five minutes after the
 * close (16:05, 13:05 on a half day). Null on a day the market was closed.
 */
export function afterHoursFrom(day: string): string | null {
  const s = regularSession(day);
  if (!s) return null;
  // Minutes from 09:30 to the close: 390 on a full day, 210 on a half day.
  const minutes =
    (Date.parse(s.close) - Date.parse(s.open)) / 60_000 + 9 * 60 + 30 + AFTERHOURS_AFTER_CLOSE_MIN;
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

/**
 * One member's evening from its bars (all inside the window already: the request asks for it).
 * With the member's official close for the day, closing prints are left out first: they count
 * in no bar, trade, volume or last price.
 */
export function summarizeAfterHours(
  day: string,
  symbol: string,
  ticker: string,
  bars: readonly AfterHoursBar[],
  dayClose?: number | null,
): AfterHoursRow {
  const sorted = bars
    .filter((b) => !isClosingPrint(b, dayClose))
    .sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
  const closePrints = bars.length - sorted.length;
  const volume = sorted.reduce((s, b) => s + b.v, 0);
  const dollars = sorted.reduce((s, b) => s + (b.vw ?? b.c) * b.v, 0);
  const last = sorted.at(-1);
  return {
    day,
    symbol,
    ticker,
    ahBars: sorted.length,
    ahTrades: sorted.reduce((s, b) => s + (b.n ?? 0), 0),
    ahFirstT: sorted[0]?.t ?? null,
    ahLastT: last?.t ?? null,
    ahLast: last?.c ?? null,
    ahVolume: volume,
    ahVwap: volume > 0 ? dollars / volume : null,
    ahClosePrints: closePrints,
    ahOtherCompany: false,
    ahLargeBars:
      dayClose && dayClose > 0 && last
        ? sorted.filter(
            (b) =>
              Math.abs(b.c / dayClose - 1) > AFTERHOURS_LARGE_MOVE &&
              Math.sign(b.c - dayClose) === Math.sign(last.c - dayClose),
          ).length
        : 0,
    ahUnconfirmed: false,
  };
}

/**
 * Is this row's last price an unconfirmed large move? True when it is more than 5% from the
 * member's own close that day as traded, the member had no release out that evening by 21:25,
 * and fewer than two bars traded beyond 5% (one lone bar: a bad print, as on 2019-06-24). Uses
 * only what is known by the evening's 21:30 freeze, never the next day's open. No after-hours
 * price or no daily bar: not judged.
 */
export function unconfirmedAfterHours(
  row: AfterHoursRow,
  dayClose: number | null | undefined,
  released: boolean,
): boolean {
  if (row.ahLast === null || !dayClose || dayClose <= 0) return false;
  if (Math.abs(row.ahLast / dayClose - 1) <= AFTERHOURS_LARGE_MOVE) return false;
  return !released && row.ahLargeBars < AFTERHOURS_CONFIRM_BARS;
}

/**
 * The members with a release after the close of `day` out by 21:25 New York (the feature
 * build's `_after_close`): after-close releases, a release without a time counting; on a half
 * day also releases filed as during the session from 13:00.
 */
export async function eveningReleases(sql: postgres.Sql, day: string): Promise<Set<string>> {
  const [held] = await sql<{ ok: boolean }[]>`
    select to_regclass('lab.earnings_release') is not null as ok`;
  if (!held?.ok) return new Set();
  const half = regularSession(day);
  const halfDay = half ? Date.parse(half.close) - Date.parse(half.open) < 390 * 60_000 : false;
  const rows = await sql<{ symbol: string }[]>`
    select distinct symbol from lab.earnings_release
     where day = ${day}::date
       and (announced_at is null
            or (announced_at at time zone 'America/New_York')::time <= ${AFTERHOURS_RELEASE_CUT}::time)
       and (session = 'after_close'
            or (${halfDay} and session = 'during_session' and announced_at is not null
                and (announced_at at time zone 'America/New_York')::time >= ${HALF_DAY_CLOSE}::time))`;
  return new Set(rows.map((r) => r.symbol));
}

/** The members' official closes on a day as traded (the daily bar's raw close). */
async function dayCloses(sql: postgres.Sql, day: string): Promise<Map<string, number>> {
  const rows = await sql<{ symbol: string; close: number }[]>`
    select m.symbol, max(b.close_raw)::float8 as close
      from lab.membership m
      join lab.bar b on b.instrument_id = m.instrument_id and b.bar_size = '1d'
                    and b.day = ${day}::date
     where m.group_id = any(${LAB_LAKE_GROUPS as string[]}::text[])
       and m.from_date <= ${day}::date and (m.to_date is null or m.to_date > ${day}::date)
       and b.close_raw > 0
     group by m.symbol`;
  return new Map(rows.map((r) => [r.symbol, r.close]));
}

const storedRow = (r: AfterHoursRow) => ({
  day: r.day,
  symbol: r.symbol,
  ticker: r.ticker,
  ah_bars: r.ahBars,
  ah_trades: r.ahTrades,
  ah_first_t: r.ahFirstT,
  ah_last_t: r.ahLastT,
  ah_last: r.ahLast,
  ah_volume: r.ahVolume,
  ah_vwap: r.ahVwap,
  ah_close_prints: r.ahClosePrints,
  ah_other_company: r.ahOtherCompany,
  ah_large_bars: r.ahLargeBars,
  ah_unconfirmed: r.ahUnconfirmed,
});

/** What one day's read did: stored (held when some member traded), or not read and why. */
export interface AfterHoursDayResult {
  held: boolean;
  /** Why the day was not read (its members' closes not in yet). */
  reason?: string;
  members: number;
  withBars: number;
  /** Bars left out as closing prints over all members. */
  closePrints: number;
  /** Rows whose last price is an unconfirmed large move (kept, price not read as a move). */
  unconfirmed: string[];
}

/**
 * Fetches and stores one day's evening; returns its counts and the rows left
 * out as another company's. A day with no member trading at all is stored
 * with `with_bars` 0, which the features read as not held (empty columns,
 * never 0% coverage): the bar source was down, or the day is not over yet.
 * A day whose members' official closes are not in yet (fewer than 95% held)
 * is not read at all: nothing is stored and the reason is returned, so it is
 * read again later.
 */
export async function fetchAfterHoursDay(
  sql: postgres.Sql,
  ask: AskBars,
  day: string,
): Promise<AfterHoursDayResult> {
  const from = afterHoursFrom(day);
  if (!from) throw new Error(`${day} is not a trading day`);
  const members = await membersOn(sql, day);
  const closes = await dayCloses(sql, day);
  const withClose = members.filter((m) => closes.has(m.symbol)).length;
  if (members.length > 0 && withClose < AFTERHOURS_MIN_CLOSE_SHARE * members.length)
    return {
      held: false,
      reason: `${withClose}/${members.length} members have their ${day} close in the daily bars (95% needed to filter closing prints and other companies)`,
      members: members.length,
      withBars: 0,
      closePrints: 0,
      unconfirmed: [],
    };
  const rows: AfterHoursRow[] = [];
  for (let i = 0; i < members.length; i += LAB_INTRADAY_SYMBOLS_MAX) {
    const batch = members.slice(i, i + LAB_INTRADAY_SYMBOLS_MAX);
    const answer = await ask({
      symbols: [...new Set(batch.map((m) => m.ticker))],
      start: day,
      end: day,
      adjustment: 'raw',
      timeframe: '5Min',
      from,
      to: AFTERHOURS_TO,
    });
    for (const m of batch) {
      const bars = JSON.parse(answer.bars[m.ticker] ?? '[]') as AfterHoursBar[];
      rows.push(summarizeAfterHours(day, m.symbol, m.ticker, bars, closes.get(m.symbol)));
    }
  }
  const released = await eveningReleases(sql, day);
  const unconfirmed: string[] = [];
  const kept = rows.map((r) => {
    if (!unconfirmedAfterHours(r, closes.get(r.symbol), released.has(r.symbol))) return r;
    unconfirmed.push(
      `${r.symbol} as ${r.ticker} (last after-hours ${r.ahLast}, the day's close ${closes.get(r.symbol)?.toFixed(2)}, ${r.ahLargeBars} bar(s) beyond 5%, no release)`,
    );
    return { ...r, ahUnconfirmed: true };
  });
  const withBars = kept.filter((r) => r.ahBars > 0).length;
  await sql.begin(async (tx) => {
    await tx`delete from lab.afterhours where day = ${day}::date`;
    for (let i = 0; i < kept.length; i += 500)
      await tx`insert into lab.afterhours ${tx(kept.slice(i, i + 500).map(storedRow))}`;
    await tx`
      insert into lab.afterhours_day (day, members, with_bars, rule)
      values (${day}::date, ${kept.length}, ${withBars}, ${AFTERHOURS_RULE})
      on conflict (day) do update set members = excluded.members, with_bars = excluded.with_bars,
        fetched_at = now(), rule = excluded.rule`;
  });
  const closePrints = kept.reduce((n, r) => n + r.ahClosePrints, 0);
  return { held: withBars > 0, members: kept.length, withBars, closePrints, unconfirmed };
}

/**
 * Fetches every trading day from `from` to `to` not yet stored with some
 * member trading (resumable), `concurrency` days at a time. Returns how many
 * days it stored.
 */
export async function fetchAfterHours(
  sql: postgres.Sql,
  cloud: Pick<CloudData, 'ask'>,
  options: {
    from?: string;
    to: string;
    concurrency?: number;
    samplePerYear?: number;
    /** Days read again even though held (`--again`); only these are read when given. */
    again?: string[];
    log?: (line: string) => void;
  },
): Promise<number> {
  for (const statement of LAB_AFTERHOURS_SCHEMA) await sql.unsafe(statement);
  const done = new Set(
    (
      await sql<{ day: string }[]>`
        select day::text as day from lab.afterhours_day where with_bars > 0`
    ).map((r) => r.day),
  );
  const all = tradingDays(options.from ?? LAB_FROM, options.to);
  const days = options.again
    ? options.again.filter((d) => afterHoursFrom(d) !== null)
    : (options.samplePerYear ? sampleDays(all, options.samplePerYear) : all).filter(
        (d) => !done.has(d),
      );
  const ask: AskBars = (request) => cloud.ask<LabSymbolBarsAnswer>('lab_symbol_bars', request);
  let next = 0;
  let stored = 0;
  const worker = async () => {
    for (;;) {
      const day = days[next++];
      if (day === undefined) return;
      const r = await fetchAfterHoursDay(sql, ask, day);
      if (r.reason) {
        options.log?.(`${day}: not read: ${r.reason}`);
        continue;
      }
      stored += 1;
      for (const d of r.unconfirmed) options.log?.(`${day}: price not read: ${d}`);
      options.log?.(
        `${day}: ${r.withBars}/${r.members} members traded after the close, ${r.closePrints} closing print(s) left out (${stored}/${days.length})`,
      );
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? 8) }, worker));
  return stored;
}

export interface AfterHoursCoverageYear {
  year: number;
  days: number;
  /** Days fetched with no member trading (the source was down): read as not held. */
  emptyDays: number;
  /** Median over days of the share of members with an after-hours trade (equal weight). */
  medianShare: number;
  minShare: number;
  /** Median trades per member and day. */
  medianTrades: number;
  /** Bars left out as closing prints, and their share of all bars returned. */
  closePrints: number;
  closePrintShare: number;
  /** Member rows emptied as another company's by the retired 30% check (0 once read again). */
  otherCompanyRows: number;
  /** Member rows whose last price is an unconfirmed large move. */
  unconfirmedRows: number;
}

/** Coverage by year, equal weight (the feature manifest has it by index weight). */
export async function afterHoursCoverage(sql: postgres.Sql): Promise<AfterHoursCoverageYear[]> {
  const rows = await sql<
    {
      year: number;
      days: number;
      empty: number;
      median: number;
      min: number;
      trades: number;
      prints: number;
      bars: number;
      other: number;
      unconfirmed: number;
    }[]
  >`
    with d as (
      select a.day, avg((a.ah_bars > 0)::int)::float8 as share, avg(a.ah_trades)::float8 as trades,
             sum(a.ah_close_prints)::int as prints, sum(a.ah_bars)::int as bars,
             sum(a.ah_other_company::int)::int as other,
             sum(a.ah_unconfirmed::int)::int as unconfirmed
        from lab.afterhours a group by a.day)
    select extract(year from k.day)::int as year, count(*)::int as days,
           sum((k.with_bars = 0)::int)::int as empty,
           coalesce(percentile_cont(0.5) within group (order by d.share), 0) as median,
           coalesce(min(d.share), 0) as min,
           coalesce(percentile_cont(0.5) within group (order by d.trades), 0) as trades,
           coalesce(sum(d.prints), 0)::int as prints, coalesce(sum(d.bars), 0)::int as bars,
           coalesce(sum(d.other), 0)::int as other,
           coalesce(sum(d.unconfirmed), 0)::int as unconfirmed
      from lab.afterhours_day k left join d on d.day = k.day
     group by 1 order by 1`;
  return rows.map((r) => ({
    year: r.year,
    days: r.days,
    emptyDays: r.empty,
    medianShare: r.median,
    minShare: r.min,
    medianTrades: r.trades,
    closePrints: r.prints,
    closePrintShare: r.prints + r.bars > 0 ? r.prints / (r.prints + r.bars) : 0,
    otherCompanyRows: r.other,
    unconfirmedRows: r.unconfirmed,
  }));
}

/**
 * The days to read again under the large-move rule: any stored row emptied by the retired 30%
 * check, or with a last price more than 5% from the day's close (the rule needs the bars,
 * which are not kept), on a day not yet read under the rule (so a stopped run resumes).
 */
export async function largeMoveDays(sql: postgres.Sql): Promise<string[]> {
  const rows = await sql<{ day: string }[]>`
    select distinct a.day::text as day
      from lab.afterhours a
      left join lab.membership m on m.symbol = a.symbol
       and m.group_id = any(${LAB_LAKE_GROUPS as string[]}::text[])
       and m.from_date <= a.day and (m.to_date is null or m.to_date > a.day)
      left join lab.bar b on b.instrument_id = m.instrument_id and b.bar_size = '1d' and b.day = a.day
      join lab.afterhours_day k on k.day = a.day
     where k.rule is distinct from ${AFTERHOURS_RULE}
       and (a.ah_other_company
        or (a.ah_last is not null and b.close_raw > 0 and abs(a.ah_last / b.close_raw - 1) > ${AFTERHOURS_LARGE_MOVE}))
     order by 1`;
  return rows.map((r) => r.day);
}
