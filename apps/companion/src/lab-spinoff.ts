import type postgres from 'postgres';

/**
 * Spin-offs the feed adjusts as if they were splits (2026-12-17).
 *
 * On a spin-off day the feed's split-adjusted (and so its fully adjusted)
 * history multiplies every earlier price by a whole number, as for a split:
 * TGNA 2017-06-01 ×3 (raw −35%, adjusted −78%), WRK 2016-05-16 ×6 (raw −7%,
 * adjusted −84%), APTV 2017-12-05 ×3, CNX 2017-11-29 ×8. The raw prices are
 * right; the adjusted series is right on each side and wrong across the day.
 *
 * A day is such a break when the adjusted close moves below 0.4× or above
 * 2.5× while the raw close moves only between 0.6× and 1.6× (a real split
 * moves the raw close, not the adjusted one; a real crash moves both).
 *
 * Repair: every earlier bar's prices are scaled so the break day's adjusted
 * close-to-close move is flat (a holder keeps the parent and the spun-off
 * shares, so the day's total return is near zero, not the parent's raw drop),
 * and every earlier bar's volume is scaled back by the same multiple the feed
 * applied. A stock with a repaired history has its features and ranks worked
 * out again.
 */

export const SPINOFF_ADJ_LOW = 0.4;
export const SPINOFF_ADJ_HIGH = 2.5;
export const SPINOFF_RAW_LOW = 0.6;
export const SPINOFF_RAW_HIGH = 1.6;
export const SPINOFF_NOTE = 'spin-off adjusted as a split by the feed: earlier bars repaired';

export interface SpinoffBreak {
  /** Index in the series of the first bar after the break. */
  index: number;
  day: string;
  /** Multiplies every earlier bar's prices, so the break day reads flat. */
  priceFactor: number;
  /** Multiplies every earlier bar's volume. */
  volumeFactor: number;
}

export interface SpinoffPoint {
  day: string;
  close: number;
  closeRaw: number | null;
}

/** How far the feed's multiple may sit from a whole number (3% of it). */
export const SPINOFF_WHOLE_TOLERANCE = 0.03;

export function isSpinoffBreak(adjRatio: number, rawRatio: number): boolean {
  return (
    (adjRatio < SPINOFF_ADJ_LOW || adjRatio > SPINOFF_ADJ_HIGH) &&
    rawRatio >= SPINOFF_RAW_LOW &&
    rawRatio <= SPINOFF_RAW_HIGH
  );
}

/** The breaks in a day-ordered series, earliest first. */
export function spinoffBreaks(series: readonly SpinoffPoint[]): SpinoffBreak[] {
  const out: SpinoffBreak[] = [];
  for (let i = 1; i < series.length; i++) {
    const a = series[i - 1];
    const b = series[i];
    if (!a || !b || !(a.close > 0 && b.close > 0 && a.closeRaw && b.closeRaw)) continue;
    if (!(a.closeRaw > 0 && b.closeRaw > 0)) continue;
    const adj = b.close / a.close;
    const raw = b.closeRaw / a.closeRaw;
    if (!isSpinoffBreak(adj, raw)) continue;
    // The feed's multiple: raw ÷ adjusted move, a whole number (or its inverse). A move
    // whose multiple is not near-whole is no split-style adjustment (a merger, say): kept.
    const m = raw / adj;
    const whole = m >= 1 ? Math.round(m) : Math.round(1 / m);
    if (whole < 2 || Math.abs((m >= 1 ? m : 1 / m) / whole - 1) > SPINOFF_WHOLE_TOLERANCE) continue;
    const volumeFactor = m >= 1 ? whole : 1 / whole;
    out.push({ index: i, day: b.day, priceFactor: adj, volumeFactor });
  }
  return out;
}

/**
 * Per-bar multipliers that repair the breaks: bar j gets the product of the
 * factors of every break after it. Bars on or after the last break get 1.
 */
export function spinoffScales(
  n: number,
  breaks: readonly SpinoffBreak[],
): { price: Float64Array; volume: Float64Array } {
  const price = new Float64Array(n).fill(1);
  const volume = new Float64Array(n).fill(1);
  let p = 1;
  let v = 1;
  let k = breaks.length - 1;
  for (let j = n - 1; j >= 0; j--) {
    for (let b = breaks[k]; b && b.index > j; b = breaks[--k]) {
      p *= b.priceFactor;
      v *= b.volumeFactor;
    }
    price[j] = p;
    volume[j] = v;
  }
  return { price, volume };
}

/**
 * Stored histories that still hold an unrepaired break are downloaded again in
 * full (the download repairs them).
 */
export async function markSpinoffRebases(sql: postgres.Sql, bar: string): Promise<number> {
  const rows = await sql<{ instrument_id: string }[]>`
    with b as (
      select x.instrument_id, x.close / nullif(lag(x.close) over w, 0) as adj,
             x.close_raw / nullif(lag(x.close_raw) over w, 0) as raw
        from lab.bar x where x.bar_size = ${bar}
      window w as (partition by x.instrument_id order by x.day))
    update lab.bar_state s set status = 'rebase', note = ${SPINOFF_NOTE}, updated_at = now()
     where s.bar_size = ${bar} and s.status <> 'rebase'
       and s.instrument_id in (
         select instrument_id from b
          where raw between ${SPINOFF_RAW_LOW}::float8 and ${SPINOFF_RAW_HIGH}::float8
            and (adj < ${SPINOFF_ADJ_LOW}::float8 or adj > ${SPINOFF_ADJ_HIGH}::float8))
    returning s.instrument_id::text`;
  return rows.length;
}
