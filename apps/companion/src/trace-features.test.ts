import { describe, expect, it } from 'vitest';
import { joinTraceFeatures, type FeatureReader } from './trace-features';

/** N998 (ADR 0259): the Studio joins Pattern Lab's features to a traced group run's names. */

const name = (symbol: string) => ({ symbol, instrumentId: `app-${symbol}`, next: [1, 2, 3, 4] });
const rows = [
  {
    time: '2024-03-01T21:00:00.000Z',
    equity: 1,
    pnl: 0,
    value: 0,
    held: [],
    entered: [name('AAA')],
    notFunded: [name('BBB')],
    near: { count: 1, byCheck: { c: 1 }, names: [{ ...name('CCC'), check: 'c', dist: 0.01 }] },
  },
  {
    time: '2024-03-04T21:00:00.000Z',
    equity: 1,
    pnl: 0,
    value: 0,
    held: [],
    entered: [name('AAA')],
  },
];

const reader = (calls: unknown[] = []): FeatureReader => ({
  columns: async () => ({ own: ['ret 5', 'vol 20'], rank: ['ret 5'] }),
  labIds: async (asks) => {
    calls.push(asks);
    return new Map(
      asks.map((a) => [`${a.symbol}|${a.day}`, a.symbol === 'CCC' ? null : `lab-${a.symbol}`]),
    );
  },
  values: async (asks) =>
    new Map(
      asks
        .filter((a) => a.day === '2024-03-01')
        .map((a) => [`${a.lab}|${a.day}`, { own: [0.1234567891, Number.NaN], rank: [0.5] }]),
    ),
});

describe('the features join of a traced group run (N998)', () => {
  it('joins by lab id and the decision day, and says which names have none', async () => {
    const text = JSON.stringify({
      engineVersion: 'x',
      groupTrace: rows,
      traceFeatureDay: 'decision',
    });
    const out = JSON.parse(await joinTraceFeatures(text, reader()));
    const [a, b] = out.groupTrace;
    expect(a.entered[0]).toMatchObject({ lab: 'lab-AAA', f: [0.123457, null, 0.5] });
    expect(a.notFunded[0]).toMatchObject({ lab: 'lab-BBB', f: [0.123457, null, 0.5] });
    expect(a.near.names[0]).toMatchObject({ lab: null, f: null });
    // No stored row on the 4th.
    expect(b.entered[0]).toMatchObject({ lab: 'lab-AAA', f: null });
    expect(out.traceFeatures).toEqual({
      version: 1,
      columns: ['ret 5', 'vol 20', 'ret 5 (rank among members)'],
      day: 'decision',
      joined: 2,
      missing: 2,
    });
  });

  it('reads the session before for a check taken before the close', async () => {
    const calls: { symbol: string; day: string }[][] = [];
    const text = JSON.stringify({ groupTrace: rows, traceFeatureDay: 'previous' });
    const out = JSON.parse(await joinTraceFeatures(text, reader(calls)));
    expect(calls[0]).toEqual([{ symbol: 'AAA', day: '2024-03-01' }]);
    expect(out.groupTrace[0].entered[0]).toMatchObject({ lab: null, f: null });
    expect(out.groupTrace[1].entered[0]).toMatchObject({
      lab: 'lab-AAA',
      f: [0.123457, null, 0.5],
    });
    expect(out.traceFeatures.day).toBe('previous');
  });

  it('leaves other results alone, and says why when the join fails', async () => {
    const plain = JSON.stringify({ engineVersion: 'x', trace: [] });
    expect(await joinTraceFeatures(plain, reader())).toBe(plain);
    const failing: FeatureReader = {
      ...reader(),
      labIds: async () => {
        throw new Error('no lab schema');
      },
    };
    const out = JSON.parse(await joinTraceFeatures(JSON.stringify({ groupTrace: rows }), failing));
    expect(out.groupTrace[0].entered[0].f).toBeUndefined();
    expect(out.traceFeatures.note).toBe('The features could not be joined: no lab schema');
  });
});
