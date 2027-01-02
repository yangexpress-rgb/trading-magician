import { atr, ema, nyDate, tradingDays, type Bar, type BracketExecution } from '@tm/domain';
import type Decimal from 'decimal.js';
import { expectedSlots } from '../intraday-quality';

/**
 * N1005 (ADR 0266), Phase 3a-5 and 3b-1: the hourly values bracket execution reads from a stock's
 * own execution bars (design v0.2 Q2, Q3; D6). Every value at a bar uses that bar and earlier
 * ones only, so nothing looks ahead.
 *
 * 3b-1 (Yong, 2 Jan 2027, 14:51): indicators read only ELIGIBLE observations, bars that sit on an
 * expected exchange-calendar slot (9:30–10:00, then clock hours to the close, 13:00 on an early
 * close) and are complete (no `partsMissing`). Incomplete and off-calendar bars are left out, as
 * if missing; nothing is reconstructed. So:
 *
 * - ATR is Wilder's average true range over 14 eligible bars. A bar's true range reaches back to
 *   the previous eligible close, so the move across a gap (missing or left out) is counted. The
 *   first value needs 15 eligible bars (warm-up).
 * - The EMA of the closes runs over eligible bars only.
 * - The frozen stop S = the lowest low of the `lowBars` bars ending with the confirmation bar,
 *   minus `atrMultiple` × ATR at that bar. A new entry needs the confirmation bar eligible, the
 *   `lowBars` window on consecutive calendar slots with every one eligible, and at most
 *   `atrWindowMaxDefects` missing or left-out slots among the last 14 calendar slots.
 * - The trailing level = EMA(`emaBars`) − `atrMultiple` × ATR after an eligible bar; the executor
 *   applies it from the next bar and never lowers the stop.
 */

/** Wilder ATR period of the bracket's stop and trail (design v0.2 Q2). */
export const BRACKET_ATR_BARS = 14;

/**
 * Missing or left-out slots allowed among the 14 calendar slots of a new entry's ATR window.
 * PROVISIONAL: 0 (Yong, 14:51) until the 2016–2024 completeness measurement sets the research value.
 */
export const BRACKET_ATR_WINDOW_MAX_DEFECTS = 0;

/**
 * Bars read before a run's first day so ATR14 and the EMA have settled (Wilder and exponential
 * averages depend on their start; 10 times the longest period leaves under 0.01% of the seed).
 */
export function bracketWarmupBars(b: BracketExecution): number {
  const longest = Math.max(
    BRACKET_ATR_BARS + 1,
    b.protection.initial.lowBars,
    b.protection.trail?.emaBars ?? 0,
  );
  return longest * 10;
}

const slotsByDay = new Map<string, Map<number, number>>();
/** The day's calendar slots: start → end (epoch ms). */
function daySlots(day: string): Map<number, number> {
  let m = slotsByDay.get(day);
  if (!m) slotsByDay.set(day, (m = new Map(expectedSlots(day, '1h'))));
  return m;
}

/** Whether a bar sits exactly on an expected calendar slot of its day. */
export function onCalendar(bar: Bar): boolean {
  const start = Date.parse(bar.start);
  return daySlots(nyDate(bar.start)).get(start) === Date.parse(bar.end);
}

/** Why an hourly observation is left out of the indicators, or undefined when it is eligible. */
export function ineligibility(bar: Bar): 'off_calendar' | 'incomplete' | undefined {
  if (!onCalendar(bar)) return 'off_calendar';
  if ((bar.partsMissing ?? 0) > 0) return 'incomplete';
  return undefined;
}

/** Eligible hourly bars only: on a calendar slot and complete. */
export const eligibleHourly = (bars: readonly Bar[]): Bar[] =>
  bars.filter((b) => ineligibility(b) === undefined);

/** Why a new entry can't take its frozen stop at a confirmation close. */
export type EntrySkip =
  /** The confirmation bar is missing or left out. */
  | 'no_bar'
  /** Too few eligible bars for ATR14 or the low window. */
  | 'warmup'
  /** The `lowBars` window is not on consecutive complete calendar slots. */
  | 'low_window'
  /** More missing or left-out slots in the 14-slot ATR window than allowed. */
  | 'atr_window';

/** The features of one stock's eligible bars, by bar end (epoch ms). */
export class BracketFeatures {
  /** The eligible bars the values are computed from. */
  readonly bars: readonly Bar[];
  /** Observations left out, by reason. */
  readonly leftOut = { incomplete: 0, offCalendar: 0 };
  private readonly index = new Map<number, number>();
  /** Each eligible bar's calendar-slot ordinal: consecutive slots differ by 1. */
  private readonly ordinal: number[];
  private readonly atr: (Decimal | undefined)[];
  private readonly ema: (Decimal | undefined)[];

  constructor(
    bars: readonly Bar[],
    private readonly b: BracketExecution,
    private readonly atrWindowMaxDefects = BRACKET_ATR_WINDOW_MAX_DEFECTS,
  ) {
    const kept: Bar[] = [];
    for (const bar of bars) {
      const why = ineligibility(bar);
      if (why === 'incomplete') this.leftOut.incomplete += 1;
      else if (why === 'off_calendar') this.leftOut.offCalendar += 1;
      else kept.push(bar);
    }
    this.bars = kept;
    kept.forEach((bar, i) => this.index.set(Date.parse(bar.end), i));
    this.ordinal = slotOrdinals(kept);
    this.atr = atr(kept, BRACKET_ATR_BARS);
    const trail = b.protection.trail;
    this.ema = trail
      ? ema(
          kept.map((x) => x.close),
          trail.emaBars,
        )
      : [];
  }

  /** The eligible bar ending at `endMs`, if the stock has one. */
  barEndingAt(endMs: number): Bar | undefined {
    const i = this.index.get(endMs);
    return i === undefined ? undefined : this.bars[i];
  }

  /** ATR14 at the eligible bar ending at `endMs`; undefined before 15 bars or without that bar. */
  atrAt(endMs: number): Decimal | undefined {
    const i = this.index.get(endMs);
    return i === undefined ? undefined : this.atr[i];
  }

  /** EMA(`emaBars`) at the eligible bar ending at `endMs`, when the rules have a trail. */
  emaAt(endMs: number): Decimal | undefined {
    const i = this.index.get(endMs);
    return i === undefined ? undefined : this.ema[i];
  }

  /**
   * The frozen stop for a confirmation at the close of the bar ending at `endMs`, or why a new
   * entry can't be taken there (the signal is then skipped, and counted by reason).
   */
  entryStop(endMs: number): { stop: Decimal } | { skip: EntrySkip } {
    const i = this.index.get(endMs);
    if (i === undefined) return { skip: 'no_bar' };
    const a = this.atr[i];
    const n = this.b.protection.initial.lowBars;
    if (a === undefined || i + 1 < n) return { skip: 'warmup' };
    const ord = this.ordinal;
    if ((ord[i] ?? 0) - (ord[i - n + 1] ?? Number.NEGATIVE_INFINITY) !== n - 1)
      return { skip: 'low_window' };
    // Eligible bars among the 14 calendar slots ending at this one.
    let have = 0;
    for (let k = i; k >= 0 && (ord[k] ?? 0) > (ord[i] ?? 0) - BRACKET_ATR_BARS; k--) have += 1;
    if (BRACKET_ATR_BARS - have > this.atrWindowMaxDefects) return { skip: 'atr_window' };
    let low = this.bars[i]?.low;
    for (let k = i - n + 1; k < i; k++) {
      const l = this.bars[k]?.low;
      if (l && low && l.lt(low)) low = l;
    }
    if (!low) return { skip: 'no_bar' };
    return { stop: low.minus(a.times(this.b.protection.initial.atrMultiple)) };
  }

  /** The frozen stop, or undefined when no new entry can be taken there (see `entryStop`). */
  frozenStop(endMs: number): Decimal | undefined {
    const r = this.entryStop(endMs);
    return 'stop' in r ? r.stop : undefined;
  }

  /** The trailing level after the eligible bar ending at `endMs`; undefined otherwise. */
  trailLevel(endMs: number): Decimal | undefined {
    const trail = this.b.protection.trail;
    const i = this.index.get(endMs);
    if (!trail || i === undefined) return undefined;
    const e = this.ema[i];
    const a = this.atr[i];
    return e && a ? e.minus(a.times(trail.atrMultiple)) : undefined;
  }
}

/** Calendar-slot ordinals of on-calendar bars in time order (the trading days between them). */
function slotOrdinals(bars: readonly Bar[]): number[] {
  const first = bars[0];
  const last = bars.at(-1);
  if (!first || !last) return [];
  const base = new Map<string, number>();
  let n = 0;
  for (const day of tradingDays(nyDate(first.start), nyDate(last.start))) {
    base.set(day, n);
    n += daySlots(day).size;
  }
  return bars.map((bar) => {
    const day = nyDate(bar.start);
    const starts = [...daySlots(day).keys()];
    return (base.get(day) ?? 0) + starts.indexOf(Date.parse(bar.start));
  });
}
