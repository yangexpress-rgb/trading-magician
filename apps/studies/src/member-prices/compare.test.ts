import { describe, expect, it } from 'vitest';
import type { StrategyDefinition } from '@tm/domain';
import { changesOf, dropOf, jsonbText, statsOf, takingEverySignal, type Trade } from './compare';

const trade = (over: Partial<Trade>): Trade => ({
  decided: '2024-01-02',
  ticker: 'AAA',
  status: 'closed',
  entry: '2024-01-03',
  entryPrice: '10',
  quantity: '5',
  exit: '2024-01-10',
  exitPrice: '11',
  exitReason: 'condition',
  net: '5',
  returnPct: '10',
  ...over,
});

describe('trades before and after a correction (N880)', () => {
  it('names those that disappear, appear and change, by day', () => {
    const same = trade({ ticker: 'SAME' });
    const got = changesOf(
      [same, trade({ ticker: 'GONE', decided: '2024-02-01' }), trade({ net: '5' })],
      [trade({ net: '4' }), same, trade({ ticker: 'NEW', decided: '2024-01-20' })],
    );
    expect(got.map((c) => [c.change, (c.before ?? c.after)?.ticker])).toEqual([
      ['changes', 'AAA'],
      ['appears', 'NEW'],
      ['disappears', 'GONE'],
    ]);
  });

  it('two trades of one company on one day are matched in order', () => {
    expect(changesOf([trade({}), trade({ net: '9' })], [trade({})])).toMatchObject([
      { change: 'disappears', before: { net: '9' } },
    ]);
  });

  it('hashes a part as the app’s database does (md5 of its jsonb text)', () => {
    expect(jsonbText({ time: 'x', b: [1, null, true], aa: { z: '1', y: 'é' } })).toBe(
      '{"b": [1, null, true], "aa": {"y": "é", "z": "1"}, "time": "x"}',
    );
  });

  it('gives what closed trades made one by one, with the trades of a day or a month as one draw', () => {
    const t = (returnPct: string, netPnl: string, month: string, day = 10) => ({
      status: 'closed' as const,
      returnPct,
      netPnl,
      entryTime: `2024-${month}-${day}T14:30:00Z`,
    });
    expect(
      statsOf([
        t('4', '20', '01'),
        t('2', '10', '01', 11),
        t('-3', '-15', '02'),
        t('1', '5', '03'),
        { ...t('90', '900', '03'), status: 'open' },
      ]),
    ).toEqual({
      trades: 4,
      winRatePct: '75.00',
      averageReturnPct: '1.000',
      medianReturnPct: '1.500',
      averageErrorPct: '1.414',
      dayErrorPct: '1.275',
      dayT: '0.78',
      expectancy: '5.00',
      profitFactor: '2.33',
    });
    expect(statsOf([])).toBeNull();
  });

  it('takes every signal: orders at the largest size, no limit that skips one', () => {
    const d = {
      entry: { orders: [{ id: 'a', quantity: { type: 'pct_capital', value: '10' } }] },
      risk: {
        maxOrderNotional: '5000',
        maxStrategyExposure: '60000',
        maxActiveOrders: 15,
        dailyLossLimit: '1500',
        priceCollarPct: '5',
      },
    } as unknown as StrategyDefinition;
    expect(takingEverySignal(d)).toEqual({
      entry: {
        orders: [{ id: 'a', quantity: { type: 'notional', value: '5000', rounding: 'down' } }],
      },
      risk: { maxOrderNotional: '5000', priceCollarPct: '5' },
    });
  });

  it('measures the largest fall from an earlier high', () => {
    const p = (equity: string, grossExposure: string) => ({
      time: '',
      equity,
      cash: '0',
      netExposure: '0',
      grossExposure,
    });
    expect(dropOf([p('100', '0'), p('120', '90'), p('95', '80'), p('130', '10')])).toEqual({
      largestDrop: '25.00',
      mostInvested: '90.00',
    });
  });
});
