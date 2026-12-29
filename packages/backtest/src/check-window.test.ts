import {
  createDefinition,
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
 * Time windows on Check Entry / Check Exit (N943, ADR 0236) in back tests:
 * the window gates when a check runs; fills keep the model (next bar's open).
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

// 2025-07-03 closes at 13:00.
const DAYS = ['2025-07-01', '2025-07-02', '2025-07-03'];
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

type Window = NonNullable<NonNullable<StrategyDefinition['entry']['schedule']>['window']>;

/** Buys on any in-window Every 5m check; exits by flatten, or on an exit window. */
function def(entryWindow: Window, exitWindow?: Window): StrategyDefinition {
  const base = JSON.parse(JSON.stringify(createDefinition(sequentialIds('w')))) as Record<
    string,
    any // eslint-disable-line @typescript-eslint/no-explicit-any
  >;
  const always = {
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
  };
  base.entry.condition.children = [always];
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
  base.entry.schedule = { which: 'every', bar: '5m', days: 'daily', window: entryWindow };
  base.exit.trigger = { mode: 'while_true', cooldownBars: 0, confirmationBars: 0 };
  base.exit.orders = [{ ...buy, id: 'sell', legLabel: 'sell', side: 'close' }];
  if (exitWindow) {
    base.exit.condition.children = [{ ...always, id: 'pos2', left: { ...always.left, id: 'px2' } }];
    base.exit.schedule = { which: 'every', bar: '5m', days: 'daily', window: exitWindow };
  } else {
    base.exit.condition.children = [];
  }
  base.execution.reentry = { mode: 'single_cycle' };
  base.execution.flattenAtSessionEnd = true;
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

describe('time window in back tests (N943)', () => {
  it('S00507 re-expressed: enters at the 15:50 bar open each full session, flattened at the close; none on the early-close day', () => {
    const result = run(def({ from: '15:50', to: '16:00' }));
    const buys = result.fills
      .filter((f) => f.side === 'buy')
      .map((f) => ({ at: ny(f.time), price: f.price }));
    // The 15:50 bar is the session's 77th (index 76): open = base + 76.
    expect(buys).toEqual([
      { at: '2025-07-01 15:50', price: new Decimal(176).times(1.0005).toString() },
      { at: '2025-07-02 15:50', price: new Decimal(276).times(1.0005).toString() },
    ]);
    const sells = result.fills.filter((f) => f.side !== 'buy').map((f) => ny(f.time));
    expect(sells).toEqual(['2025-07-01 16:00', '2025-07-02 16:00']);
    // Never an order left for the next open (the 16:00 bar end is outside every window).
    for (const f of result.fills) expect(ny(f.time).endsWith('09:30')).toBe(false);
  });

  it('a dated window trades on that date only', () => {
    const result = run(
      def({ from: '10:00', to: '10:00', firstDate: '2025-07-02', lastDate: '2025-07-02' }),
    );
    expect(result.fills.filter((f) => f.side === 'buy').map((f) => ny(f.time))).toEqual([
      '2025-07-02 10:00',
    ]);
  });

  it('an exit window exits at its time; on an early-close day where it never occurs, flatten still closes at the close', () => {
    const result = run(def({ from: '09:35', to: '09:35' }, { from: '09:40', to: '09:40' }));
    const fills = result.fills.map((f) => `${f.side} ${ny(f.time)}`);
    expect(fills.slice(0, 2)).toEqual(['buy 2025-07-01 09:35', 'close 2025-07-01 09:40']);
    const late = run(def({ from: '12:00', to: '12:00' }, { from: '15:00', to: '15:00' }));
    const day3 = late.fills
      .filter((f) => ny(f.time).startsWith('2025-07-03'))
      .map((f) => `${f.side} ${ny(f.time)}`);
    expect(day3).toEqual(['buy 2025-07-03 12:00', 'sell 2025-07-03 13:00']);
  });
});
