import { addDays } from '@tm/domain';
import {
  ALPACA_FIRST_DAY,
  BACKTEST_LOOKBACKS,
  lookbackFits,
  type BacktestInterval,
  type BacktestLookback,
} from './inputs';

/**
 * Mass Test (N995, ADR 0257): one press queues a set of back tests of the same saved version over
 * back-to-back periods that count back from the set's end day. Each run is an ordinary back test
 * (fresh capital, flat at the start); the set only ties them together for the page.
 */

/** The set a new Mass Test opens with, by the run interval the strategy's bars set (Yong, Jan 1 2027). */
export const MASS_TEST_DEFAULTS: Record<
  BacktestInterval,
  { runs: number; each: BacktestLookback }
> = {
  // Daily and hourly: five yearly runs. Weekly rules step on daily bars, 4-hour on hourly.
  '1d': { runs: 5, each: '1y' },
  '1h': { runs: 5, each: '1y' },
  // 30-minute, 15-minute and 5-minute rules step on 5-minute bars: six half years.
  '5m': { runs: 6, each: '6m' },
  // 1-minute: eight quarters.
  '1m': { runs: 8, each: '3m' },
};

export const MASS_TEST_MIN_RUNS = 2;
export const MASS_TEST_MAX_RUNS = 12;

/** The day a new set ends on: Dec 31 of last year (Yong, Jan 1 2027: "2026/12/31 unless changed"). */
export function massTestDefaultEnd(today: string): string {
  return `${Number(today.slice(0, 4)) - 1}-12-31`;
}

/** The lengths "Each run" offers: the look-backs one run of these bars may cover. */
export function massTestLengths(ends: string, interval: BacktestInterval): BacktestLookback[] {
  return BACKTEST_LOOKBACKS.filter((l) => lookbackFits(ends, l, interval));
}

/** `to` moved back by `times` look-backs, keeping the day of the month where it can. */
export function lookbackBefore(to: string, lookback: BacktestLookback, times: number): string {
  const [y, m, d] = to.split('-').map(Number) as [number, number, number];
  const amount = Number(lookback.slice(0, -1)) * times;
  const unit = lookback.slice(-1);
  if (unit === 'w') return addDays(to, -amount * 7);
  const months = unit === 'y' ? amount * 12 : amount;
  const target = new Date(Date.UTC(y, m - 1 - months, 1));
  const monthEnd = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0));
  // A month-end day stays a month-end day (Jun 30 → Dec 31), so halves and quarters line up.
  const lastOfTo = new Date(Date.UTC(y, m, 0)).getUTCDate();
  target.setUTCDate(d === lastOfTo ? monthEnd.getUTCDate() : Math.min(d, monthEnd.getUTCDate()));
  return target.toISOString().slice(0, 10);
}

export interface MassTestPeriod {
  /** 1 is the latest period. */
  run: number;
  from: string;
  to: string;
  /** The period started before the feed's first day and was cut to start there. */
  shortened: boolean;
}

/**
 * The set's periods, latest first. Run k ends where run k−1 began, less a day, so no day is
 * counted twice: with a Dec 31 end and 1-year runs they are calendar years. A period that would
 * start before the feed's first day starts on it; one wholly before it is left out.
 */
export function massTestPeriods(
  ends: string,
  each: BacktestLookback,
  runs: number,
  firstDay: string = ALPACA_FIRST_DAY,
): MassTestPeriod[] {
  const out: MassTestPeriod[] = [];
  for (let k = 1; k <= runs; k++) {
    const to = k === 1 ? ends : lookbackBefore(ends, each, k - 1);
    const from = addDays(lookbackBefore(ends, each, k), 1);
    if (to < firstDay) break;
    out.push({ run: k, from: from < firstDay ? firstDay : from, to, shortened: from < firstDay });
  }
  return out;
}
