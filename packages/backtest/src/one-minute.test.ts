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
import { matchingBacktestInterval, seriesKey, type LoadedData } from './data';
import { simulate } from './engine';
import { A, ACCOUNT, INSTRUMENTS, inputs } from './test-utils';

/** 1-minute back tests (N945, ADR 0238): the run steps on 1-minute bars. */

const MIN = 60_000;

/** Every 1-minute bar of a session: open = base + i / 100, close = open + 0.01. */
function session1m(date: string, base: number): Bar[] {
  const s = regularSession(date);
  if (!s) throw new Error(`${date} is not a trading day`);
  const open = Date.parse(s.open);
  const n = (Date.parse(s.close) - open) / MIN;
  return Array.from({ length: n }, (_, i) => {
    const o = base + i / 100;
    return {
      start: new Date(open + i * MIN).toISOString(),
      end: new Date(open + (i + 1) * MIN).toISOString(),
      open: new Decimal(o),
      high: new Decimal(o + 0.02),
      low: new Decimal(o - 0.02),
      close: new Decimal(o + 0.01),
      volume: new Decimal(100_000),
    };
  });
}

// 2025-07-03 closes at 13:00.
const DAYS = ['2025-07-01', '2025-07-02', '2025-07-03'];

function data(): LoadedData {
  const bars = DAYS.flatMap((d, i) => session1m(d, 100 * (i + 1)));
  const at = (adjustment: 'split_only' | 'split_and_dividend') =>
    seriesKey({ instrumentId: A, interval: '1m', adjustment, session: 'regular' });
  return {
    series: new Map([
      [at('split_and_dividend'), bars],
      [at('split_only'), bars],
    ]),
    dataVersions: ['test@1'],
    warnings: [],
  };
}

/** S00507 version 3: buy when the 1-minute close rose, 9:30-9:45; sell after 4 minutes held, 9:31-9:45. */
function def(): StrategyDefinition {
  const base = JSON.parse(JSON.stringify(createDefinition(sequentialIds('m')))) as Record<
    string,
    any // eslint-disable-line @typescript-eslint/no-explicit-any
  >;
  const px = (id: string, offset: number) => ({
    kind: 'market',
    id,
    instrumentId: A,
    field: 'close',
    interval: '1m',
    adjustment: 'split_only',
    session: 'regular',
    offset,
  });
  base.entry.condition.children = [
    { kind: 'comparison', id: 'up', left: px('c0', 0), operator: 'gt', right: px('c1', 1) },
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
  base.entry.schedule = {
    which: 'every',
    bar: '1m',
    days: 'daily',
    window: { from: '09:30', to: '09:45' },
  };
  base.exit.condition.children = [
    {
      kind: 'comparison',
      id: 'held',
      left: {
        kind: 'position',
        id: 'mh',
        field: 'minutes_held',
        instrumentId: A,
        interval: '1d',
        adjustment: 'split_and_dividend',
        session: 'regular',
      },
      operator: 'gte',
      right: { kind: 'constant', id: 'four', value: '4' },
    },
  ];
  base.exit.trigger = { mode: 'while_true', cooldownBars: 0, confirmationBars: 0 };
  base.exit.orders = [{ ...buy, id: 'sell', legLabel: 'sell', side: 'close' }];
  base.exit.schedule = {
    which: 'every',
    bar: '1m',
    days: 'daily',
    window: { from: '09:31', to: '09:45' },
  };
  base.execution.reentry = { mode: 'single_cycle' };
  base.execution.flattenAtSessionEnd = true;
  delete base.risk.trailingStopPct;
  return parseDefinition(base);
}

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

describe('1-minute back tests (N945)', () => {
  it('picks 1-minute steps for rules on 1-minute bars', () => {
    expect(matchingBacktestInterval(def()).interval).toBe('1m');
  });

  it('S00507 v3: buys at the next 1-minute open after the first true check, sells once 4 minutes are held', () => {
    const result = simulate({
      definition: def(),
      instruments: INSTRUMENTS,
      inputs: inputs(DAYS[0]!, DAYS[2]!, { interval: '1m', slippageBps: '0' }),
      data: data(),
    });
    const fills = result.fills.map((f) => `${f.side} ${ny(f.time)}`);
    // The 9:32 bar end is the first check with a 1-minute bar before it (the 9:31 one) to
    // compare with on the run's first day; it fills at the 9:32 bar's open. 4 minutes later
    // the 9:36 check sells at the 9:36 open.
    expect(fills.slice(0, 2)).toEqual(['buy 2025-07-01 09:32', 'close 2025-07-01 09:36']);
    // Entries only from checks inside 9:30-9:45 (filled at the next 1-minute open, by 9:45).
    for (const f of result.fills.filter((x) => x.side === 'buy')) {
      const hm = ny(f.time).slice(11);
      expect(hm >= '09:31' && hm <= '09:45').toBe(true);
    }
    // A 9:42 entry has held 3 minutes at the window's last check (9:45): Exit is not checked
    // again, so flatten sells it at the close (the exit_window_stops warning's case).
    expect(fills.slice(4, 6)).toEqual(['buy 2025-07-01 09:42', 'sell 2025-07-01 16:00']);
    const buy = result.fills[0]!;
    // Bar index 2 (9:32) opens at base + 0.02.
    expect(buy.price).toBe(new Decimal('100.02').toString());
  });
});
