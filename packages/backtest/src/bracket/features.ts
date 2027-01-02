import { atr, ema, type Bar, type BracketExecution } from '@tm/domain';
import type Decimal from 'decimal.js';

/**
 * N1005 (ADR 0266), Phase 3a-5: the hourly values bracket execution reads from a stock's own
 * execution bars (design v0.2 Q2, Q3; D6). Every value at a bar uses that bar and earlier ones
 * only, so nothing looks ahead.
 *
 * - ATR is Wilder's average true range over 14 hourly bars (`atr` in @tm/domain, the indicator
 *   the rules use), on clock-hour bars: the true range of a session's first bar reaches back to
 *   the previous session's last close.
 * - The frozen stop S = the lowest low of the `lowBars` bars ending with the confirmation bar,
 *   minus `atrMultiple` × ATR at that bar. It is computed once, at the confirmation close, and
 *   never moves on its own (only the trail raises the stop).
 * - The trailing level = EMA(`emaBars`) of the closes − `atrMultiple` × ATR, computed after each
 *   completed bar; the executor applies it from the next bar and never lowers the stop.
 */

/** Wilder ATR period of the bracket's stop and trail (design v0.2 Q2). */
export const BRACKET_ATR_BARS = 14;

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

/** The features of one stock's bars, by bar end (epoch ms). */
export class BracketFeatures {
  private readonly index = new Map<number, number>();
  private readonly atr: (Decimal | undefined)[];
  private readonly ema: (Decimal | undefined)[];

  constructor(
    private readonly bars: readonly Bar[],
    private readonly b: BracketExecution,
  ) {
    bars.forEach((bar, i) => this.index.set(Date.parse(bar.end), i));
    this.atr = atr(bars, BRACKET_ATR_BARS);
    const trail = b.protection.trail;
    this.ema = trail
      ? ema(
          bars.map((x) => x.close),
          trail.emaBars,
        )
      : [];
  }

  /** The bar ending at `endMs`, if the stock has one. */
  barEndingAt(endMs: number): Bar | undefined {
    const i = this.index.get(endMs);
    return i === undefined ? undefined : this.bars[i];
  }

  /** ATR14 at the bar ending at `endMs`; undefined before 15 bars or without that bar. */
  atrAt(endMs: number): Decimal | undefined {
    const i = this.index.get(endMs);
    return i === undefined ? undefined : this.atr[i];
  }

  /**
   * The frozen stop for a confirmation at the close of the bar ending at `endMs`: undefined when
   * the stock has no such bar or too little history (the signal is then skipped, and counted).
   */
  frozenStop(endMs: number): Decimal | undefined {
    const i = this.index.get(endMs);
    const a = i === undefined ? undefined : this.atr[i];
    const n = this.b.protection.initial.lowBars;
    if (i === undefined || a === undefined || i + 1 < n) return undefined;
    let low = this.bars[i]?.low;
    for (let k = i - n + 1; k < i; k++) {
      const l = this.bars[k]?.low;
      if (l && low && l.lt(low)) low = l;
    }
    return low?.minus(a.times(this.b.protection.initial.atrMultiple));
  }

  /** The trailing level after the bar ending at `endMs`; undefined without a trail or history. */
  trailLevel(endMs: number): Decimal | undefined {
    const trail = this.b.protection.trail;
    const i = this.index.get(endMs);
    if (!trail || i === undefined) return undefined;
    const e = this.ema[i];
    const a = this.atr[i];
    return e && a ? e.minus(a.times(trail.atrMultiple)) : undefined;
  }
}
