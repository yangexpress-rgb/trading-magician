import {
  planVolTargetSeries,
  seriesKey,
  simulateVolTarget,
  type BacktestInputs,
  type BacktestResult,
} from '@tm/backtest';
import { createVolTargetDefinition, nyDate, type Bar, type VolTargetDefinition } from '@tm/domain';
import { DEFINITIONS } from './definitions';
import { INSTRUMENTS } from './runs';

const ID = DEFINITIONS.ids;

/**
 * The vol-target QQQ/TQQQ allocation (N994, PRs 955 and 956) at the brief's reference
 * parameters, as the real draft S00548 holds them: 25% target, 21 days, cap 3, weekly, no band,
 * no collar.
 */
export const volTargetDefinition = (): VolTargetDefinition =>
  createVolTargetDefinition(ID.QQQ, ID.TQQQ);

/**
 * Its decision reads QQQ's split-and-dividend closes (the `volatility` metric); it has no read
 * offset to move. For the delay curve the study files the traded bars under the split-only key
 * (the same bars: the label only gives the traded series a key of its own) and hands the
 * decision a read series whose bar on each session carries the close of `delay` sessions
 * before. With delay 0 it is the engine's own run.
 */
export function runVolTarget(
  def: VolTargetDefinition,
  traded: ReadonlyMap<string, readonly Bar[]>,
  read: readonly Bar[],
  inputs: BacktestInputs,
  delay: number,
): BacktestResult {
  const shifted = delayedCloses(read, delay);
  const exec: BacktestInputs = delay === 0 ? inputs : { ...inputs, adjustment: 'split_only' };
  const readKey = seriesKey({
    instrumentId: ID.QQQ,
    interval: '1d',
    adjustment: 'split_and_dividend',
    session: 'regular',
  });
  const series = new Map<string, Bar[]>();
  for (const plan of planVolTargetSeries(def, exec)) {
    const key = seriesKey(plan.spec);
    const own = key === readKey && delay > 0 ? shifted : traded.get(plan.spec.instrumentId);
    if (!own) throw new Error(`No bars for ${plan.spec.instrumentId}`);
    series.set(
      key,
      own.filter((b) => nyDate(b.start) <= plan.to),
    );
  }
  return simulateVolTarget({
    definition: def,
    instruments: INSTRUMENTS,
    inputs: exec,
    data: { series, dataVersions: ['synthetic-3x'], warnings: [] },
  });
}

/** Each bar with the close of `k` bars before it (the first k bars are dropped). */
export function delayedCloses(bars: readonly Bar[], k: number): Bar[] {
  if (k === 0) return [...bars];
  return bars.slice(k).map((b, i) => {
    const c = (bars[i] as Bar).close;
    return { ...b, open: c, high: c, low: c, close: c };
  });
}
