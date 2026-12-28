import {
  createDefinition,
  holdingCondition,
  nyDate,
  parseDefinition,
  regularSession,
  sequentialIds,
  type Bar,
  type StrategyDefinition,
} from '@tm/domain';
import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { seriesKey, type LoadedData } from './data';
import { simulate } from './engine';
import { A, ACCOUNT, INSTRUMENTS, inputs } from './test-utils';

/**
 * Before the close (N925): decided at the end of the bar one bar before the
 * close, filled at the next bar's open in the same session, with the run's
 * slippage. Paper sends the same market order at that time, so the two match.
 * "Last" stays a check after the close that fills at the next open.
 */

const FIVE = 5 * 60_000;

/** Every 5-minute bar of a session: open = `base + i`, close = open + 0.25. */
function session5m(date: string, base: number): Bar[] {
  const s = regularSession(date);
  if (!s) throw new Error(`${date} is not a trading day`);
  const open = Date.parse(s.open);
  const n = (Date.parse(s.close) - open) / FIVE;
  return Array.from({ length: n }, (_, i) => {
    const o = base + i;
    return {
      start: new Date(open + i * FIVE).toISOString(),
      end: new Date(open + (i + 1) * FIVE).toISOString(),
      open: new Decimal(o),
      high: new Decimal(o + 0.5),
      low: new Decimal(o - 0.5),
      close: new Decimal(o + 0.25),
      volume: new Decimal(1_000_000),
    };
  });
}

const DAYS = ['2025-03-03', '2025-03-04', '2025-03-05'];
const BARS = DAYS.flatMap((d, i) => session5m(d, 100 * (i + 1)));

function data(): LoadedData {
  const key = seriesKey({
    instrumentId: A,
    interval: '5m',
    adjustment: 'split_and_dividend',
    session: 'regular',
  });
  return { series: new Map([[key, BARS]]), dataVersions: ['test@1'], warnings: [] };
}

/** Buys on the first check (close > 0), sells when days held = `held`. */
function def(which: 'beforeClose' | 'last', held = 1): StrategyDefinition {
  const base = JSON.parse(JSON.stringify(createDefinition(sequentialIds('b')))) as Record<
    string,
    any // eslint-disable-line @typescript-eslint/no-explicit-any
  >;
  base.entry.condition.children = [
    {
      kind: 'comparison',
      id: 'pos',
      left: {
        kind: 'market',
        id: 'px',
        instrumentId: A,
        field: 'close',
        interval: '5m',
        adjustment: 'split_and_dividend',
        session: 'regular',
        offset: 0,
      },
      operator: 'gt',
      right: { kind: 'constant', id: 'zero', value: '0' },
    },
  ];
  base.entry.trigger = { mode: 'while_true', cooldownBars: 0, confirmationBars: 0 };
  const buy = {
    id: 'buy',
    legLabel: 'buy',
    instrumentId: A,
    accountId: ACCOUNT,
    side: 'buy',
    quantity: { type: 'units', value: '10', rounding: 'down' },
    orderType: 'market',
    timeInForce: 'day',
    timing: { mode: 'immediate' },
  };
  base.entry.orders = [buy];
  base.entry.schedule = { which, bar: '5m', days: 'daily' };
  // S00502's own Exit: days held = N (an equality, as saved in the builder).
  base.exit.condition.children = [
    { ...holdingCondition('held', A, 'days_held', 'gte', String(held)), operator: 'eq' },
  ];
  base.exit.trigger = { mode: 'while_true', cooldownBars: 0, confirmationBars: 0 };
  base.exit.orders = [{ ...buy, id: 'sell', legLabel: 'sell', side: 'close' }];
  base.exit.schedule = { which, bar: '5m', days: 'daily' };
  base.execution.reentry = { mode: 'single_cycle' };
  delete base.risk.trailingStopPct;
  return parseDefinition(base);
}

const run = (d: StrategyDefinition) =>
  simulate({
    definition: d,
    instruments: INSTRUMENTS,
    inputs: inputs(DAYS[0]!, DAYS[2]!, { interval: '5m', slippageBps: '5' }),
    data: data(),
  });

/** New York time of an ISO instant, as "YYYY-MM-DD HH:MM". */
const ny = (iso: string) => {
  const t = new Date(iso);
  const hm = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(t);
  return `${nyDate(t)} ${hm}`;
};

describe('Before the close (N925)', () => {
  it('fills entry and exit at the 15:55 bar open of the decision day, with slippage', () => {
    const result = run(def('beforeClose', 2));
    const fills = result.fills.map((f) => ({ side: f.side, at: ny(f.time), price: f.price }));
    // The 15:55 bar is the session's 78th (index 77): open = base + 77.
    expect(fills.slice(0, 2)).toEqual([
      { side: 'buy', at: '2025-03-03 15:55', price: new Decimal(177).times(1.0005).toString() },
      // Days held reads 2 at the next day's 15:55 check: the entry day and that day (N934).
      { side: 'close', at: '2025-03-04 15:55', price: new Decimal(277).times(0.9995).toString() },
    ]);
  });

  it("reads days held = 1 only at the entry day's own check, which comes before a 15:55 fill", () => {
    const result = run(def('beforeClose', 1));
    expect(result.fills.filter((f) => f.side === 'close')).toEqual([]);
  });

  it('never leaves an order for the next open', () => {
    const result = run(def('beforeClose'));
    for (const f of result.fills) expect(ny(f.time).endsWith('09:30')).toBe(false);
  });

  it('keeps Last as after the close: filled at the next open', () => {
    const result = run(def('last', 2));
    const sell = result.fills.find((f) => f.side === 'close');
    expect(sell && ny(sell.time)).toBe('2025-03-05 09:30');
  });
});
