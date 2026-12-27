import { longGapsAhead } from './gaps';
import type { LabWin } from './objective';

/**
 * Pattern Lab labels (requirements v0.1 §5 L2; P1 plan slice P1b; N746). A
 * label answers, for a stock and a session: had a long entry been decided on
 * that session's close, how would it have ended, traded the way the app's
 * back test trades it?
 *
 * - The entry is a market order that fills at the next session's open, plus
 *   slippage (packages/backtest fills.ts).
 * - From the fill session on, each close is checked: "Gain %" is (close −
 *   fill price) ÷ fill price × 100 and "Trading days held" counts sessions
 *   from the fill session, that session included (domain evaluate.ts).
 * - Triple barrier: the exit is decided on the first close where Gain % ≥ the
 *   target, Gain % ≤ −stop, or Trading days held ≥ the time limit. Forward
 *   return: on the close where Trading days held reaches the holding period.
 * - The exit fills at the next session's open, less slippage.
 *
 * So a barrier is a close beyond it, not an intraday touch: the plan's
 * wording described high/low barriers, and the label follows the app instead,
 * so a pattern found here back tests the same way in the app.
 *
 * One difference, on purpose: a trade whose window, the decision session to the
 * exit fill, crosses a gap of more than 20 sessions without a bar has no label
 * (gaps.ts), because the bars after it are often another company's. The app's
 * back test still sells such a holding at the first price after the gap.
 */

export type LabExitReason = 'target' | 'stop' | 'time';

export interface LabLabel {
  /** Index of the session the entry fills on (decision index + 1). */
  entryIndex: number;
  /** Index of the session the exit was decided on (its close). */
  decidedIndex: number;
  /** Index of the session the exit fills on (its open). */
  exitIndex: number;
  entryPrice: number;
  exitPrice: number;
  /** exitPrice ÷ entryPrice − 1, after slippage both ways. */
  ret: number;
  reason: LabExitReason;
  /** Triple barrier and spike: the target was reached. Forward return: ret > 0. */
  win: boolean;
  /** Entry bar's open against the decision's close, in %: the move no buy could take. */
  gapPct: number;
  /** The exit decision's close against the decision's close, in %. */
  movePct: number;
}

export interface LabLabelSeries {
  open: ArrayLike<number>;
  close: ArrayLike<number>;
  /** `longGapsAhead` of the series' days: labels never cross a long gap. Left out, none is known. */
  gaps?: ArrayLike<number>;
}

/**
 * The label for an entry decided on the close of session `t`, or null when
 * the series ends before the exit fills (the label is not known yet), a
 * price it needs is missing, or the exit would fill after a long gap.
 */
export function labLabelAt(
  s: LabLabelSeries,
  t: number,
  win: LabWin,
  slippageBps: number,
): LabLabel | null {
  const n = s.close.length;
  const entryIndex = t + 1;
  if (t < 0 || entryIndex >= n) return null;
  /** The last bar before the next long gap: nothing after it is read. */
  const reach = s.gaps?.[t] ?? n;
  const open = s.open[entryIndex];
  if (!(open !== undefined && open > 0)) return null;
  const slip = slippageBps / 10_000;
  const base = s.close[t] ?? Number.NaN;
  const entryPrice = open * (1 + slip);
  for (let k = entryIndex; k < n - 1 && k < reach; k++) {
    const close = s.close[k];
    if (!(close !== undefined && close > 0)) return null;
    const held = k - t;
    const gainPct = ((close - entryPrice) / entryPrice) * 100;
    let reason: LabExitReason | null = null;
    if (win.kind === 'triple_barrier') {
      if (gainPct >= win.targetPct) reason = 'target';
      else if (gainPct <= -win.stopPct) reason = 'stop';
      else if (held >= win.sessions) reason = 'time';
    } else if (win.kind === 'spike') {
      // The triple barrier without a stop (N900).
      if (gainPct >= win.movePct) reason = 'target';
      else if (held >= win.bars) reason = 'time';
    } else if (held >= win.sessions) reason = 'time';
    if (!reason) continue;
    const next = s.open[k + 1];
    if (!(next !== undefined && next > 0)) return null;
    const exitPrice = next * (1 - slip);
    const ret = exitPrice / entryPrice - 1;
    return {
      entryIndex,
      decidedIndex: k,
      exitIndex: k + 1,
      entryPrice,
      exitPrice,
      ret,
      reason,
      win: win.kind === 'forward_return' ? ret > 0 : reason === 'target',
      // The part of the move from the decision's close that came before the entry fill (N900).
      gapPct: base > 0 ? ((open - base) / base) * 100 : Number.NaN,
      movePct: base > 0 ? ((close - base) / base) * 100 : Number.NaN,
    };
  }
  return null;
}

/** Every session's label (null where unknown); with `days`, none crosses a long gap. */
export function labLabels(
  s: LabLabelSeries & { days?: readonly string[] },
  win: LabWin,
  slippageBps: number,
): Array<LabLabel | null> {
  const series = s.days ? { ...s, gaps: longGapsAhead(s.days) } : s;
  return Array.from({ length: s.close.length }, (_, t) => labLabelAt(series, t, win, slippageBps));
}
