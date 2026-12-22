import { longGapsAhead } from './gaps';
import type { LabBarSeries } from './library';

/**
 * The ML feature store's labels (spec docs/ml/ml_features_spec_v1.md §9, ADR
 * 0210), per stock and day t with entry at the open of t+1, all on the
 * instrument's own next bars:
 *
 * - `y_fwd_ret_5`  = close[t+5] / open[t+1] − 1, ending `end5` (the day of t+5);
 * - `y_fwd_ret_10` = close[t+10] / open[t+1] − 1, ending `end10`;
 * - `y_hit_up3_dn3_10` = 1 if a high reaches +3% of the entry before a low reaches −3%
 *   over t+1..t+10, 0 if −3% comes first or both on the same day, NaN if neither; ends `end10`.
 *
 * The universe-relative `y_fwd_ret_5_xs` needs the day's universe and is added by the
 * Parquet job. A label row exists only once bar t+10 does, so stored rows never change.
 * Nothing on or before t's close is read.
 *
 * A label whose window, t to its end day, crosses a gap of more than 20 sessions without
 * a bar is NaN (gaps.ts): the bars after such a gap are often another company's. The
 * barrier label's window is all ten bars, also where a barrier was touched before the gap.
 * The row and its end days stay.
 */

export const ML_LABEL_HORIZON = 10;
export const ML_HIT_UP = 0.03;
export const ML_HIT_DOWN = 0.03;

export interface MlLabelRow {
  /** Index of day t in the series. */
  index: number;
  day: string;
  /** NaN, like the two below, where the window crosses a long gap. */
  fwd5: number;
  fwd10: number;
  hit: number;
  end5: string;
  end10: string;
}

export function computeMlLabels(s: LabBarSeries): MlLabelRow[] {
  const out: MlLabelRow[] = [];
  const len = s.close.length;
  const gaps = longGapsAhead(s.days);
  for (let t = 0; t + ML_LABEL_HORIZON < len; t++) {
    const entry = s.open[t + 1] as number;
    if (!(entry > 0)) continue;
    // The last bar before the next long gap: a window ending after it crosses the gap.
    const reach = gaps[t] as number;
    const crosses5 = reach < t + 5;
    const crosses10 = reach < t + ML_LABEL_HORIZON;
    const up = entry * (1 + ML_HIT_UP);
    const down = entry * (1 - ML_HIT_DOWN);
    let hit = NaN;
    for (let k = t + 1; !crosses10 && k <= t + ML_LABEL_HORIZON; k++) {
      const touchedDown = (s.low[k] as number) <= down;
      const touchedUp = (s.high[k] as number) >= up;
      if (touchedDown) {
        hit = 0; // −3% first, or both on the same day (counted as −3% first)
        break;
      }
      if (touchedUp) {
        hit = 1;
        break;
      }
    }
    out.push({
      index: t,
      day: s.days[t] as string,
      fwd5: crosses5 ? NaN : (s.close[t + 5] as number) / entry - 1,
      fwd10: crosses10 ? NaN : (s.close[t + ML_LABEL_HORIZON] as number) / entry - 1,
      hit,
      end5: s.days[t + 5] as string,
      end10: s.days[t + ML_LABEL_HORIZON] as string,
    });
  }
  return out;
}
