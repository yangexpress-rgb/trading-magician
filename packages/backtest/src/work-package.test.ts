import { bracketProfile, newWheelDefinition, type BarRequest } from '@tm/domain';
import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { planSeries, type BarSource } from './data';
import { DEFAULT_BACKTEST_INPUTS } from './inputs';
import {
  A,
  B,
  close,
  compare,
  constant,
  dailyBars,
  INSTRUMENTS,
  leg,
  strategy,
} from './test-utils';
import {
  decodeValue,
  decodeWorkPackage,
  encodeValue,
  encodeWorkPackage,
  runWorkPackage,
  WORK_PACKAGE_VERSION,
  type BacktestWorkPackage,
} from './work-package';

/**
 * One back-test code path (N814): the work package's JSON form loses nothing,
 * and a run from the decoded package equals the run from the package itself.
 * The worker's own fixtures (apps/worker/test/work-package-identity.test.ts)
 * check the stored results against the outputs recorded before the split.
 */

const rows = Array.from({ length: 80 }, (_, i) => {
  const c = 100 + 10 * Math.sin(i / 6) + i * 0.1;
  return [c - 0.5, c + 1, c - 1, c] as const;
});

/** Bars for any request: a gentle wave, the same for every series of a symbol. */
const bars: BarSource = {
  async getBars(req: BarRequest) {
    const shift = req.symbol === 'DEMO-B' ? 3 : 0;
    return {
      bars: dailyBars('2024-01-02', rows.slice(shift).concat(rows.slice(0, shift))).filter(
        (b) => b.start.slice(0, 10) <= req.to,
      ),
      dataVersion: 'wave@1',
      warnings: req.symbol === 'DEMO-B' ? ['Wave history is synthetic'] : [],
    };
  },
};

function pkgFor(patch: Partial<BacktestWorkPackage> = {}): BacktestWorkPackage {
  const definition = strategy(
    compare(close(A), 'gt', constant('104')),
    [leg('buy')],
    compare(close(A), 'lt', constant('98')),
    [leg('sell', { side: 'close' })],
  );
  const inputs = { ...DEFAULT_BACKTEST_INPUTS, from: '2024-02-01', to: '2024-04-19' };
  return {
    version: WORK_PACKAGE_VERSION,
    runId: '00000000-0000-4000-8000-0000000000r1',
    inputs,
    definition,
    instruments: new Map(INSTRUMENTS),
    members: [],
    plans: planSeries(definition, inputs, []),
    universeWarnings: ['From the universe'],
    readWarnings: ['From the reads'],
    ...patch,
  };
}

describe('the work package as JSON (N814)', () => {
  it('keeps Maps in order, Decimals, Dates and the numbers JSON drops', () => {
    const value = {
      order: new Map([
        ['z', 1],
        ['a', 2],
      ]),
      nested: new Map([['m', new Map([['x', [{ asOf: '2024-01-02', score: -0 }]]])]]),
      set: new Set(['b', 'a']),
      price: new Decimal('101.2500'),
      when: new Date('2024-01-02T21:00:00.000Z'),
      odd: [NaN, Infinity, -Infinity, -0, undefined, null, 0.1 + 0.2],
      $looksLikeATag: { $map: 'not a map' },
      gone: undefined,
    };
    const back = decodeValue(JSON.parse(JSON.stringify(encodeValue(value)))) as typeof value;
    expect([...back.order.keys()]).toEqual(['z', 'a']);
    expect(Object.is(back.nested.get('m')?.get('x')?.[0]?.score, -0)).toBe(true);
    expect([...back.set]).toEqual(['b', 'a']);
    expect(Decimal.isDecimal(back.price) && back.price.toString()).toBe('101.25');
    expect(back.when).toEqual(value.when);
    expect(back.odd).toHaveLength(7);
    expect(back.odd.slice(0, 3)).toEqual([NaN, Infinity, -Infinity]);
    expect(Object.is(back.odd[3], -0)).toBe(true);
    expect(back.odd.slice(4)).toEqual([undefined, null, 0.30000000000000004]);
    expect(back.$looksLikeATag).toEqual({ $map: 'not a map' });
    expect('gone' in back).toBe(false);
  });

  it('refuses a class it cannot rebuild, and a package of another version', () => {
    class Odd {
      readonly n = 1;
    }
    expect(() => encodeValue({ x: new Odd() })).toThrow(/can't carry a Odd/);
    const text = encodeWorkPackage(pkgFor());
    expect(() => decodeWorkPackage(text.replace('"version":1', '"version":2'))).toThrow(
      /version 2; this runner reads version 1/,
    );
  });

  it('round-trips a package with members, spans and signals', () => {
    const pkg = pkgFor({
      members: [A, B],
      memberSpans: new Map([
        [A, [{ from: '2020-01-02', to: null }]],
        [B, [{ from: '2024-03-01', to: '2024-04-01' }]],
      ]),
      membership: { label: 'the list', asOf: null, pointInTime: false, members: 2 },
      options: new Map([
        [
          A,
          [
            {
              asOfDate: '2024-02-01',
              values: { iv30: 0.2 } as never,
              source: 'recorded' as const,
              ivHistoryDays: 0,
            },
          ],
        ],
      ]),
      events: {
        earnings: new Map(),
        calendar: new Map([[A, [{ date: '2024-02-10', firstSeenMs: 1, lastSeenMs: 2 }]]]),
        deals: new Map(),
        rates: [{ date: '2024-01-02', tbill3m: 0.052 }],
        dealsFrom: undefined,
      },
      ml: new Map([
        [
          'm-1',
          new Map([[A, [{ asOf: '2024-02-01', score: 0.5, runNo: 1, trainingEnd: '2023-12-29' }]]]),
        ],
      ]),
    });
    const text = encodeWorkPackage(pkg);
    const back = decodeWorkPackage(text);
    expect(back).toEqual(pkg);
    expect(encodeWorkPackage(back)).toBe(text);
  });
});

describe('runWorkPackage (N814)', () => {
  it('gives the same result from the package and from its JSON', async () => {
    const pkg = pkgFor();
    const direct = await runWorkPackage(pkg, { bars });
    const viaJson = await runWorkPackage(decodeWorkPackage(encodeWorkPackage(pkg)), { bars });
    expect(direct.status).toBe('done');
    if (direct.status !== 'done' || viaJson.status !== 'done') throw new Error('stopped');
    expect(direct.result.trades.length).toBeGreaterThan(0);
    expect(JSON.stringify(viaJson.result)).toBe(JSON.stringify(direct.result));
    // The universe's warnings come before the reads', as when the reads followed the bars.
    const at = (w: string) => direct.data.warnings.indexOf(w);
    expect(at('From the universe')).toBeGreaterThanOrEqual(0);
    expect(at('From the universe')).toBeLessThan(at('From the reads'));
  });

  it('names a missing-bars problem before a problem the reads found', async () => {
    const empty: BarSource = {
      getBars: async (req) => ({ ...(await bars.getBars(req)), bars: [] }),
    };
    const pkg = pkgFor({ problem: 'Model m-1 has no stored scores yet' });
    await expect(runWorkPackage(pkg, { bars: empty })).rejects.toThrow(/^No price data covers/);
    await expect(runWorkPackage(pkg, { bars })).rejects.toThrow(
      'Model m-1 has no stored scores yet',
    );
  });

  it('refuses a bracket strategy of an untested shape, on Railway and the Studio alike (N1005)', async () => {
    let asked = 0;
    const counting: BarSource = {
      getBars: async (req) => {
        asked += 1;
        return bars.getBars(req);
      },
    };
    const plain = pkgFor();
    const pkg = pkgFor({
      definition: { ...plain.definition, bracket: bracketProfile('frozen_stop') },
    });
    // A daily strategy with Exit when: not a shape bracket execution is built for.
    await expect(runWorkPackage(pkg, { bars: counting })).rejects.toThrow(
      /Bracket execution is built and tested only for hourly, long, single-leg stock strategies/,
    );
    expect(asked).toBe(0); // refused before a single bar was loaded
    // Through the package's JSON too, as the Studio receives it.
    await expect(
      runWorkPackage(decodeWorkPackage(encodeWorkPackage(pkg)), { bars: counting }),
    ).rejects.toThrow(/Check Entry is not every hour; Exit when has conditions/);
    expect((await runWorkPackage(plain, { bars })).status).toBe('done');
  });

  it('stops without simulating when the lease is lost or the run canceled', async () => {
    for (const answer of ['lost', 'canceled'] as const) {
      let simulated = false;
      const out = await runWorkPackage(
        pkgFor(),
        { bars },
        { beforeSimulate: async () => answer, onSimulating: () => (simulated = true) },
      );
      expect(out).toEqual({ status: answer });
      expect(simulated).toBe(false);
    }
  });

  it('refuses an options run without an options history, saying so', async () => {
    const definition = newWheelDefinition({ underlyingId: A, accountId: 'acct' });
    const inputs = { ...DEFAULT_BACKTEST_INPUTS, from: '2024-03-01', to: '2024-04-19' };
    const pkg = pkgFor({ definition, inputs, plans: planSeries(definition, inputs, []) });
    await expect(runWorkPackage(pkg, { bars })).rejects.toThrow(/no options settings/);
    const settled = { ...pkg, optionsSettings: { enabled: true, fillSlippagePct: '5' } };
    await expect(runWorkPackage(settled, { bars })).rejects.toThrow(
      'This worker has no Alpaca key for options history',
    );
    const off = { ...pkg, optionsSettings: { enabled: false, fillSlippagePct: '5' } };
    await expect(runWorkPackage(off, { bars, optionsHistory: () => undefined })).rejects.toThrow(
      'Options trading is turned off on this server',
    );
  });
});
