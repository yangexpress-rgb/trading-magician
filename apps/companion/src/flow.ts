import { fillAbnormalVolume, fillCloseLocationFromRatios } from '@tm/db';
import { abnormalVolume, closeLocation, flowConfirmed, nyDate, type Bar } from '@tm/domain';
import type postgres from 'postgres';
import type { CloudData } from './cloud-data';
import { localDatabase } from './features';

/**
 * Flow signals Phase 1 on the companion (brief v0.2 §5, N558, ADR 0152): the
 * one-time historical fill of the two P0 factors into the local factor
 * store, and the P1 report (coverage, checks 6–8). The factor store lives
 * here since the switch to companion mode (ADR 0121), so this is where the
 * fill runs.
 */

/** The fill's progress, kept as the `flow-fill` job's detail between passes. */
export interface FlowFillState {
  closeThrough: string | null;
  closeDone: boolean;
  volumeThrough: string | null;
  volumeDone: boolean;
  rows: { close_location: number; abnormal_volume: number };
  /** Rows the volume part looked at that stayed unknown (short window, no bar that day). */
  unknown: number;
  pending?: { dates: number; instruments: number };
  warnings?: string[];
}

export const FLOW_FILL_JOB = 'flow-fill';
/** The fill runs every five minutes until done, then does nothing. */
export const FLOW_FILL_EVERY_MS = 5 * 60_000;

export async function readFlowFillState(sql: postgres.Sql): Promise<FlowFillState> {
  const [row] = await sql<{ detail: FlowFillState | null }[]>`
    select detail from companion.sync_state where job = ${FLOW_FILL_JOB}`;
  const d = row?.detail;
  return {
    closeThrough: d?.closeThrough ?? null,
    closeDone: d?.closeDone ?? false,
    volumeThrough: d?.volumeThrough ?? null,
    volumeDone: d?.volumeDone ?? false,
    rows: {
      close_location: d?.rows?.close_location ?? 0,
      abnormal_volume: d?.rows?.abnormal_volume ?? 0,
    },
    unknown: d?.unknown ?? 0,
  };
}

/** One pass of the fill: dates of close_location, then a few batches of instruments for abnormal_volume. */
export async function runFlowFill(
  sql: postgres.Sql,
  cloud: CloudData,
  options: { maxDates?: number; batchSize?: number; maxBatches?: number } = {},
): Promise<FlowFillState> {
  const state = await readFlowFillState(sql);
  if (state.closeDone && state.volumeDone) return state;
  const db = localDatabase(sql);
  if (!state.closeDone) {
    const r = await fillCloseLocationFromRatios(db, {
      after: state.closeThrough,
      maxDates: options.maxDates ?? 250,
    });
    state.closeThrough = r.through;
    state.closeDone = r.pending === 0;
    state.rows.close_location += r.rows;
    state.pending = { dates: r.pending, instruments: state.pending?.instruments ?? -1 };
  }
  if (!state.volumeDone) {
    // The members answer carries the instruments the bar requests need; asked only when needed.
    let asked = false;
    const r = await fillAbnormalVolume({
      db,
      history: cloud.history(),
      refs: async (ids) => {
        if (!asked) await cloud.patternMembers();
        asked = true;
        return cloud.instrumentRefs(ids);
      },
      after: state.volumeThrough,
      batchSize: options.batchSize ?? 10,
      maxBatches: options.maxBatches ?? 4,
    });
    state.volumeThrough = r.through;
    state.volumeDone = r.pending === 0;
    state.rows.abnormal_volume += r.rows;
    state.unknown += r.unknown;
    state.pending = { dates: state.pending?.dates ?? 0, instruments: r.pending };
    if (r.warnings.length > 0) state.warnings = r.warnings.slice(0, 5);
  }
  return state;
}

// ---------------------------------------------------------------------------
// The P1 report

/** The §10 universe and window. */
export const FLOW_WINDOW = { from: '2020-01-01', to: '2026-11-30' } as const;

interface CoverageRow {
  rows: number;
  abnormal: number;
  close: number;
}

export async function flowCoverage(sql: postgres.Sql, groupId = 'sp500') {
  const [all] = await sql<CoverageRow[]>`
    select count(*)::int as rows,
           count(*) filter (where f.values ? 'abnormal_volume')::int as abnormal,
           count(*) filter (where f.values ? 'close_location')::int as close
    from factor_snapshot f
    where f.as_of between ${FLOW_WINDOW.from} and ${FLOW_WINDOW.to}
      and exists (
        select 1 from companion.membership_period m
        where m.group_id = ${groupId} and m.instrument_id = f.instrument_id
          and f.as_of >= m.from_date and (m.to_date is null or f.as_of < m.to_date))`;
  const byYear = await sql<(CoverageRow & { year: string })[]>`
    select extract(year from f.as_of)::text as year,
           count(*)::int as rows,
           count(*) filter (where f.values ? 'abnormal_volume')::int as abnormal,
           count(*) filter (where f.values ? 'close_location')::int as close
    from factor_snapshot f
    where f.as_of between ${FLOW_WINDOW.from} and ${FLOW_WINDOW.to}
      and exists (
        select 1 from companion.membership_period m
        where m.group_id = ${groupId} and m.instrument_id = f.instrument_id
          and f.as_of >= m.from_date and (m.to_date is null or f.as_of < m.to_date))
    group by 1 order by 1`;
  const events = await breakoutEvents(sql, groupId);
  const summarise = (list: BreakoutEvent[]) => ({
    events: list.length,
    bothKnown: list.filter((e) => e.abnormal !== null && e.close !== null).length,
    confirmed: list.filter((e) =>
      flowConfirmed({ abnormal_volume: e.abnormal, close_location: e.close }),
    ).length,
  });
  return {
    all: all as CoverageRow,
    byYear,
    breakouts: summarise(events),
    breakoutsWithCooldown: summarise(withCooldown(events)),
  };
}

export interface BreakoutEvent {
  instrumentId: string;
  asOf: string;
  abnormal: number | null;
  close: number | null;
  /** The row's position in the instrument's stored days (for the cooldown). */
  idx: number;
}

/**
 * Breakout days (brief v0.2 §7.1) of members on that day inside the window:
 * close(T) above the highest close of the 20 stored days before T, closes
 * chained from the stored close_ret (ratios survive adjustments).
 */
export async function breakoutEvents(
  sql: postgres.Sql,
  groupId = 'sp500',
): Promise<BreakoutEvent[]> {
  return sql<BreakoutEvent[]>`
    with chained as (
      select f.instrument_id, f.as_of, f.values,
             sum(ln(1 + f.close_ret)) over w as lc,
             count(f.close_ret) over w as n
      from factor_snapshot f
      where f.as_of between (${FLOW_WINDOW.from}::date - 60) and ${FLOW_WINDOW.to}
        and f.close_ret is not null and f.close_ret > -1
      window w as (partition by f.instrument_id order by f.as_of)
    ), flagged as (
      select c.*,
             max(lc) over (partition by instrument_id order by as_of rows between 20 preceding and 1 preceding) as prior_max,
             count(*) over (partition by instrument_id order by as_of rows between 20 preceding and 1 preceding) as prior_n
      from chained c
    )
    select g.instrument_id as "instrumentId", g.as_of::text as "asOf",
           (g.values->>'abnormal_volume')::float8 as abnormal,
           (g.values->>'close_location')::float8 as close,
           g.n::int as idx
    from flagged g
    where g.as_of between ${FLOW_WINDOW.from} and ${FLOW_WINDOW.to}
      and g.prior_n = 20 and g.lc > g.prior_max
      and exists (
        select 1 from companion.membership_period m
        where m.group_id = ${groupId} and m.instrument_id = g.instrument_id
          and g.as_of >= m.from_date and (m.to_date is null or g.as_of < m.to_date))
    order by g.instrument_id, g.as_of`;
}

/** The §7.1 cooldown: no further event for an instrument in the next 10 stored trading days. */
export function withCooldown(events: readonly BreakoutEvent[], days = 10): BreakoutEvent[] {
  const out: BreakoutEvent[] = [];
  let lastId = '';
  let lastIdx = -Infinity;
  for (const e of events) {
    if (e.instrumentId !== lastId || e.idx - lastIdx > days) {
      out.push(e);
      lastId = e.instrumentId;
      lastIdx = e.idx;
    }
  }
  return out;
}

// --- checks 6–8 -------------------------------------------------------------

const barDate = (b: Bar) => nyDate(new Date(Date.parse(b.end) - 1));

/** A plain median of the 50 values before index i, written separately from the factor's code. */
function independentAbnormal(volumes: readonly number[], i: number): number | undefined {
  if (i < 50) return undefined;
  const w = volumes.slice(i - 50, i).sort((a, b) => a - b);
  const [lo, hi, today] = [w[24], w[25], volumes[i]];
  if (lo === undefined || hi === undefined || today === undefined) return undefined;
  const m = (lo + hi) / 2;
  return m > 0 ? today / m : undefined;
}

export interface SpotRow {
  symbol: string;
  asOf: string;
  storedAbnormal: number | null;
  recomputedAbnormal: number | null;
  storedClose: number | null;
  fromBars: number | null;
  fromRatios: number | null;
}

/** Check 6: stored values against values computed again from the feed's bars and from the ratios. */
export async function spotCheck(
  sql: postgres.Sql,
  cloud: CloudData,
  picks: readonly { symbol: string; asOf: string }[],
): Promise<SpotRow[]> {
  await cloud.patternMembers();
  const out: SpotRow[] = [];
  for (const p of picks) {
    const [row] = await sql<
      {
        id: string;
        values: Record<string, number>;
        close_ret: number;
        high_rel: number;
        low_rel: number;
      }[]
    >`select f.instrument_id as id, f.values, f.close_ret, f.high_rel, f.low_rel
      from factor_snapshot f join companion.instrument i on i.id = f.instrument_id
      where i.symbol = ${p.symbol} and f.as_of = ${p.asOf}`;
    if (!row) continue;
    const ref = (await cloud.instrumentRefs([row.id])).get(row.id);
    if (!ref) continue;
    const [series] = await cloud.bars([
      {
        instrumentId: row.id,
        symbol: ref.symbol,
        assetClass: ref.assetClass,
        interval: '1d',
        from: shift(p.asOf, -120),
        to: p.asOf,
        adjustment: 'split_and_dividend',
        session: 'regular',
      },
    ]);
    if (!series || series instanceof Error) continue;
    const bars = series.bars;
    const i = bars.findIndex((b) => barDate(b) === p.asOf);
    const b = bars[i];
    const vols = bars.map((x) => x.volume.toNumber());
    out.push({
      symbol: p.symbol,
      asOf: p.asOf,
      storedAbnormal: row.values.abnormal_volume ?? null,
      recomputedAbnormal: i >= 0 ? (independentAbnormal(vols, i) ?? null) : null,
      storedClose: row.values.close_location ?? null,
      fromBars: b
        ? (closeLocation(b.close.toNumber(), b.high.toNumber(), b.low.toNumber()) ?? null)
        : null,
      fromRatios:
        row.high_rel > row.low_rel
          ? (row.close_ret - row.low_rel) / (row.high_rel - row.low_rel)
          : null,
    });
  }
  return out;
}

const shift = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

export interface SplitRow {
  asOf: string;
  stored: number | null;
  fromUnadjusted: number | null;
  unadjustedNaive: number | null;
}

/**
 * Check 8: across a known split, the stored (filled) values on the days whose
 * window straddles it, against the factor worked out from unadjusted bars
 * with the volumes before the split restated by its ratio (an independent
 * basis), and the naive unadjusted value a defect would give.
 */
export async function splitCheck(
  sql: postgres.Sql,
  cloud: CloudData,
  split: { symbol: string; date: string; ratio: number },
): Promise<SplitRow[]> {
  await cloud.patternMembers();
  const [inst] = await sql<{ id: string }[]>`
    select id from companion.instrument where symbol = ${split.symbol} and asset_class = 'stock'`;
  if (!inst) return [];
  const ref = (await cloud.instrumentRefs([inst.id])).get(inst.id);
  if (!ref) return [];
  const [series] = await cloud.bars([
    {
      instrumentId: inst.id,
      symbol: ref.symbol,
      assetClass: ref.assetClass,
      interval: '1d',
      from: shift(split.date, -150),
      to: shift(split.date, 110),
      adjustment: 'none',
      session: 'regular',
    },
  ]);
  if (!series || series instanceof Error) return [];
  const dates = series.bars.map(barDate);
  const raw = series.bars.map((b) => b.volume.toNumber());
  const restated = raw.map((v, i) => ((dates[i] as string) < split.date ? v * split.ratio : v));
  const at = dates.indexOf(split.date);
  if (at < 0) return [];
  const stored = new Map(
    (
      await sql<{ as_of: string; v: number | null }[]>`
        select as_of::text, (values->>'abnormal_volume')::float8 as v
        from factor_snapshot where instrument_id = ${inst.id}
          and as_of between ${split.date} and ${dates[Math.min(at + 49, dates.length - 1)] as string}`
    ).map((r) => [r.as_of, r.v]),
  );
  const out: SplitRow[] = [];
  for (let i = at; i < Math.min(at + 50, dates.length); i++) {
    const d = dates[i] as string;
    out.push({
      asOf: d,
      stored: stored.get(d) ?? null,
      fromUnadjusted: abnormalVolume(restated, i) ?? null,
      unadjustedNaive: abnormalVolume(raw, i) ?? null,
    });
  }
  return out;
}

// --- check 7: a consolidated source --------------------------------------------

export interface ConsolidatedRow {
  symbol: string;
  asOf: string;
  iexAbnormal: number | null;
  sipAbnormal: number | null;
  iexClose: number | null;
  sipClose: number | null;
  iexConfirmed: boolean;
  sipConfirmed: boolean;
}

interface ConsolidatedDay {
  date: string;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/**
 * Daily consolidated-tape bars from Yahoo Finance's public chart endpoint,
 * read for comparison only: nothing is stored and no factor reads them.
 * Yahoo's daily volume is the consolidated volume, split-adjusted.
 */
export async function yahooDaily(
  symbol: string,
  from: string,
  to: string,
  fetchFn: typeof fetch = fetch,
): Promise<ConsolidatedDay[]> {
  const p1 = Math.floor(Date.parse(`${from}T00:00:00Z`) / 1000);
  const p2 = Math.floor(Date.parse(`${to}T23:59:59Z`) / 1000);
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol.replace('.', '-'))}?period1=${p1}&period2=${p2}&interval=1d&events=split`;
  const res = await fetchFn(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`Yahoo ${symbol}: HTTP ${res.status}`);
  const body = (await res.json()) as {
    chart: {
      result?: {
        timestamp?: number[];
        meta: { exchangeTimezoneName: string };
        indicators: {
          quote: { high: number[]; low: number[]; close: number[]; volume: number[] }[];
        };
      }[];
    };
  };
  const r = body.chart.result?.[0];
  const q = r?.indicators.quote[0];
  if (!r?.timestamp || !q) return [];
  const out: ConsolidatedDay[] = [];
  r.timestamp.forEach((ts, i) => {
    const [h, l, c, v] = [q.high[i], q.low[i], q.close[i], q.volume[i]];
    if (h == null || l == null || c == null || v == null) return;
    out.push({ date: nyDate(new Date(ts * 1000)), high: h, low: l, close: c, volume: v });
  });
  return out;
}

export async function consolidatedCheck(
  sql: postgres.Sql,
  picks: readonly { symbol: string; asOf: string }[],
  fetchFn: typeof fetch = fetch,
): Promise<ConsolidatedRow[]> {
  const out: ConsolidatedRow[] = [];
  for (const p of picks) {
    const [row] = await sql<{ values: Record<string, number> }[]>`
      select f.values from factor_snapshot f join companion.instrument i on i.id = f.instrument_id
      where i.symbol = ${p.symbol} and i.asset_class = 'stock' and f.as_of = ${p.asOf}`;
    if (!row) continue;
    const days = await yahooDaily(p.symbol, shift(p.asOf, -120), p.asOf, fetchFn);
    const i = days.findIndex((d) => d.date === p.asOf);
    const d = days[i];
    const sipAbnormal =
      i >= 0
        ? (abnormalVolume(
            days.map((x) => x.volume),
            i,
          ) ?? null)
        : null;
    const sipClose = d ? (closeLocation(d.close, d.high, d.low) ?? null) : null;
    const iexAbnormal = row.values.abnormal_volume ?? null;
    const iexClose = row.values.close_location ?? null;
    out.push({
      symbol: p.symbol,
      asOf: p.asOf,
      iexAbnormal,
      sipAbnormal,
      iexClose,
      sipClose,
      iexConfirmed: flowConfirmed({ abnormal_volume: iexAbnormal, close_location: iexClose }),
      sipConfirmed: flowConfirmed({ abnormal_volume: sipAbnormal, close_location: sipClose }),
    });
  }
  return out;
}

/** Check 7's sample: confirmed, near-boundary and ordinary S&P 500 member-days from the last year. */
export async function consolidatedSample(
  sql: postgres.Sql,
  perKind = 8,
  groupId = 'sp500',
): Promise<{ symbol: string; asOf: string; kind: string }[]> {
  const pick = async (kind: string, where: postgres.PendingQuery<postgres.Row[]>) =>
    (
      await sql<{ symbol: string; asOf: string }[]>`
        select i.symbol, f.as_of::text as "asOf" from factor_snapshot f
        join companion.instrument i on i.id = f.instrument_id
        where f.as_of between '2025-06-01' and ${FLOW_WINDOW.to}
          and f.values ? 'abnormal_volume' and f.values ? 'close_location'
          and exists (select 1 from companion.membership_period m
            where m.group_id = ${groupId} and m.instrument_id = f.instrument_id
              and f.as_of >= m.from_date and (m.to_date is null or f.as_of < m.to_date))
          and (${where})
        order by md5(i.symbol || f.as_of::text) limit ${perKind}`
    ).map((r) => ({ ...r, kind }));
  const av = sql`(f.values->>'abnormal_volume')::float8`;
  const cl = sql`(f.values->>'close_location')::float8`;
  return [
    ...(await pick('confirmed', sql`${av} >= 1.5 and ${cl} >= 0.75`)),
    ...(await pick(
      'near boundary',
      sql`(${av} between 1.35 and 1.65 and ${cl} >= 0.7) or (${cl} between 0.68 and 0.82 and ${av} >= 1.4)`,
    )),
    ...(await pick('ordinary', sql`${av} < 1.3`)),
  ];
}
