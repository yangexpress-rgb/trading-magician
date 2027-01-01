import { nyDate, regularSession, type Bar } from '@tm/domain';
import Decimal from 'decimal.js';
import { DEFINITIONS } from './definitions';
import type { Series } from './synth';

/**
 * Daily bars from closes. The machine engine fills a switch at the open of the session after
 * the deciding close, so a bar's open says where that fill happens:
 *   nextClose   open = the session's own close: the fill lands on the close after the decision
 *               (before 2016 there are no opens, limit 1 of the size note)
 * Days that are no NYSE session are left out, with their count.
 */
export function closeBars(s: Series, volume = DEFINITIONS.syntheticVolume) {
  const bars: Bar[] = [];
  let skipped = 0;
  s.days.forEach((day, i) => {
    const session = regularSession(day);
    if (!session) {
      skipped++;
      return;
    }
    const v = new Decimal((s.values[i] as number).toPrecision(12));
    bars.push({
      start: session.open,
      end: session.close,
      open: v,
      high: v,
      low: v,
      close: v,
      volume: new Decimal(volume),
    });
  });
  return { bars, skipped };
}

/** Real bars with each open set to the session's own close: a fill at the next close. */
export const fillAtNextClose = (bars: readonly Bar[]): Bar[] =>
  bars.map((b) => ({
    ...b,
    open: b.close,
    high: Decimal.max(b.high, b.close),
    low: Decimal.min(b.low, b.close),
  }));

/**
 * Real bars with each open set to the close before it: a fill at the deciding close itself
 * (the before-the-close estimate, where the decision is taken just before the close and filled
 * on it). The first bar keeps its open.
 */
export const fillAtDecidingClose = (bars: readonly Bar[]): Bar[] =>
  bars.map((b, i) => {
    const prev = i > 0 ? bars[i - 1] : undefined;
    if (!prev) return b;
    const open = prev.close;
    return { ...b, open, high: Decimal.max(b.high, open), low: Decimal.min(b.low, open) };
  });

/** The closes of bars, as a series. */
export const closesOf = (bars: readonly Bar[]): Series => ({
  days: bars.map((b) => nyDate(b.start)),
  values: bars.map((b) => b.close.toNumber()),
});

/** Bars on `from`..`to` only. */
export const within = (bars: readonly Bar[], from: string, to: string) =>
  bars.filter((b) => {
    const d = nyDate(b.start);
    return d >= from && d <= to;
  });
