import { describe, expect, it } from 'vitest';
import { changesOf, jsonbText, type Trade } from './compare';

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
});
