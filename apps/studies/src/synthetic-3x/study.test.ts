import {
  planVolTargetSeries,
  seriesKey,
  simulateVolTarget,
  type BacktestResult,
} from '@tm/backtest';
import { nyDate, regularSession, tradingDays, type Bar } from '@tm/domain';
import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { closeBars, fillAtDecidingClose, fillAtNextClose } from './bars';
import { fredRows } from './data';
import { cashInterestEquity } from './study';
import { delayedCloses, runVolTarget, volTargetDefinition } from './vol-target';
import { DEFINITIONS } from './definitions';
import { halfAndHalf, try2Passes, VOL_BANDS, volBanded } from './try2';
import { delayed, machineOf, readIds, readsFrom, withoutCollar } from './machines';
import {
  cashSeries,
  equityOf,
  figuresOf,
  INSTRUMENTS,
  inputsFor,
  readCopyId,
  runMachine,
  yearly,
} from './runs';
import {
  fitSpread,
  fundReturn,
  pairedReturns,
  ratesOn,
  synthetic,
  termsOf,
  type Series,
} from './synth';

const ID = DEFINITIONS.ids;

/** A seeded walk, so the tests are the same every run. */
function walk(days: readonly string[], start: number, vol: number, seed: number): Series {
  let s = seed;
  const rand = () => {
    s = (s * 1_103_515_245 + 12_345) % 2_147_483_648;
    return s / 2_147_483_648 - 0.5;
  };
  const values = [start];
  for (let i = 1; i < days.length; i++)
    values.push((values[i - 1] as number) * (1 + vol * rand() + 0.0004));
  return { days: [...days], values };
}

const reads = (o: unknown, out: { kind: string; offset: number; id: string }[] = []) => {
  if (Array.isArray(o)) o.forEach((x) => reads(x, out));
  else if (o && typeof o === 'object') {
    const r = o as Record<string, unknown>;
    if (r.kind === 'market' || r.kind === 'indicator' || r.kind === 'metric')
      out.push({
        kind: r.kind,
        offset: (r.offset as number | undefined) ?? 0,
        id: r.instrumentId as string,
      });
    Object.values(r).forEach((x) => reads(x, out));
  }
  return out;
};

describe('the machines', () => {
  it('parse with the app ids back in', () => {
    for (const name of ['S00123', 'S00127'] as const) {
      const def = machineOf(name);
      expect(def.form).toBe('state_machine');
      for (const id of readIds(def)) expect(Object.values(ID)).toContain(id);
    }
    expect(
      machineOf('S00127').machine.states.find((s) => s.name === 'FEAR')?.targets[0]?.instrumentId,
    ).toBe(ID.TQQQ);
    expect(machineOf('S00123').risk.priceCollarPct).toBe('5');
  });

  it('delay every read by k sessions and nothing else', () => {
    const def = machineOf('S00127');
    const before = reads(def);
    const after = reads(delayed(def, 2));
    expect(after).toHaveLength(before.length);
    after.forEach((r, i) => expect(r.offset).toBe((before[i]?.offset ?? 0) + 2));
    expect(delayed(def, 0)).toBe(def);
  });

  it('move reads to copies and drop the collar', () => {
    const def = machineOf('S00123');
    const moved = readsFrom(def, [ID.QQQ], readCopyId);
    expect(readIds(moved)).toEqual([readCopyId(ID.QQQ)]);
    expect(moved.machine.states).toEqual(def.machine.states);
    expect(withoutCollar(def).risk.priceCollarPct).toBeUndefined();
  });
});

describe('the synthetic funds', () => {
  it('lever the move and pay financing, spread and fee', () => {
    const t = { leverage: 3, feePct: 0.84, spreadPct: 0.5 };
    const r = fundReturn(0.01, 0.04, 1, t);
    expect(r).toBeCloseTo(0.03 - (2 * 0.04) / 360 - (2 * 0.005) / 360 - 0.0084 / 365, 12);
    const inv = fundReturn(0.01, 0.04, 3, { leverage: -3, feePct: 0.95, spreadPct: 0.5 });
    expect(inv).toBeCloseTo(
      -0.03 + (4 * 0.04 * 3) / 360 - (4 * 0.005 * 3) / 360 - (0.0095 * 3) / 365,
      12,
    );
    expect(fundReturn(0.01, 0.04, 1, { leverage: 1, feePct: 0, spreadPct: 0 })).toBe(0.01);
  });

  it('take the last T-bill reading on or before each day', () => {
    const rows: [string, number][] = [
      ['2016-01-04', 0.2],
      ['2016-01-06', 0.3],
    ];
    expect(ratesOn(['2016-01-04', '2016-01-05', '2016-01-07'], rows)).toEqual([
      0.002, 0.002, 0.003,
    ]);
    expect(() => ratesOn(['2016-01-01'], rows)).toThrow();
    expect(
      fredRows(
        JSON.stringify({
          observations: [
            { date: '2016-01-04', value: '0.2' },
            { date: '2016-01-05', value: '.' },
          ],
        }),
      ),
    ).toEqual([['2016-01-04', 0.2]]);
  });

  it('fit back a spread that was planted', () => {
    const days = tradingDays('2016-01-04', '2021-12-31');
    const index = walk(days, 4000, 0.02, 7);
    const rates = days.map(() => 0.015);
    const real = synthetic(index, rates, termsOf('TQQQ', 0.65));
    const fit = fitSpread('TQQQ', index, rates, real);
    expect(fit.spreadPct).toBeCloseTo(0.65, 6);
    expect(Math.abs(fit.gapPts)).toBeLessThan(1e-6);
    const p = pairedReturns(real, real, '2016-01-04', '2016-12-31');
    expect(p.a).toEqual(p.b);
  });
});

describe('bars', () => {
  const s: Series = { days: ['2016-01-04', '2016-01-05', '2016-01-06'], values: [10, 11, 12] };
  it('fill at the next close or at the deciding close', () => {
    const { bars } = closeBars(s);
    expect(bars.map((b) => b.open.toNumber())).toEqual([10, 11, 12]);
    expect(bars[0]?.start).toBe(regularSession('2016-01-04')?.open);
    const real: Bar[] = bars.map((b, i) => ({ ...b, open: new Decimal(9.5 + i) }));
    expect(fillAtNextClose(real).map((b) => b.open.toNumber())).toEqual([10, 11, 12]);
    expect(fillAtDecidingClose(real).map((b) => b.open.toNumber())).toEqual([9.5, 10, 11]);
  });
  it('leave out days that are no session', () => {
    expect(closeBars({ days: ['2016-01-01', '2016-01-04'], values: [1, 2] }).skipped).toBe(1);
  });
});

describe('figures', () => {
  it('give return, worst drawdown and years', () => {
    const f = figuresOf([100, 120, 90, 130]);
    expect(f.returnPct).toBeCloseTo(30, 9);
    expect(f.maxDrawdownPct).toBeCloseTo(25, 9);
    expect(f.returnPerDrawdown).toBeCloseTo(1.2, 9);
    const y = yearly({
      days: ['2015-12-31', '2016-06-30', '2016-12-30', '2017-12-29'],
      values: [100, 110, 121, 121],
    });
    expect(y.map((x) => x.year)).toEqual(['2015', '2016', '2017']);
    expect(y[1]?.figures.returnPct).toBeCloseTo(21, 9);
    expect(y[2]?.figures.returnPct).toBeCloseTo(0, 9);
    const cash = cashSeries(['2016-01-04', '2016-01-05'], [0.036, 0.036]);
    expect(cash.values[1]).toBeCloseTo(1.0001, 12);
  });
});

// Engine runs are slow on a shared CI runner: a short span and a generous limit.
describe('engine runs on synthetic bars', { timeout: 60_000 }, () => {
  const days = tradingDays('2014-06-02', '2015-12-31');
  const index = walk(days, 3500, 0.025, 11);
  const rates = days.map(() => 0.01);
  const bars = new Map<string, Bar[]>([
    [ID.QQQ, closeBars(synthetic(index, rates, termsOf('QQQ', 0))).bars],
    [ID.TQQQ, closeBars(synthetic(index, rates, termsOf('TQQQ', 0.5))).bars],
    [ID.SQQQ, closeBars(synthetic(index, rates, termsOf('SQQQ', 0.5))).bars],
    [ID.VIX, closeBars(walk(days, 20, 0.15, 5)).bars],
  ]);
  const inputs = inputsFor('2015-06-01', '2015-12-31');

  it('run both machines, as they are and delayed', () => {
    for (const name of ['S00123', 'S00127'] as const) {
      for (const k of [0, 3]) {
        const r = runMachine(delayed(withoutCollar(machineOf(name)), k), bars, inputs);
        const eq = equityOf(r, inputs.from, inputs.to);
        expect(eq.days[0]).toBe('2015-06-01');
        expect(eq.values.every((v) => v > 0)).toBe(true);
      }
    }
  });

  it('give the same run when reads move to copies of the same bars', () => {
    const def = machineOf('S00123');
    const traded = [ID.QQQ, ID.TQQQ, ID.SQQQ];
    const copies = new Map(bars);
    const instruments = new Map(INSTRUMENTS);
    for (const id of traded) {
      copies.set(readCopyId(id), bars.get(id) as Bar[]);
      instruments.set(readCopyId(id), INSTRUMENTS.get(id)!);
    }
    const a = equityOf(runMachine(def, bars, inputs), inputs.from, inputs.to);
    const b = equityOf(
      runMachine(readsFrom(def, traded, readCopyId), copies, inputs, instruments),
      inputs.from,
      inputs.to,
    );
    expect(b).toEqual(a);
  });

  it('fill at the deciding close when the opens are moved', () => {
    // A machine that holds QQQ from its first day fills on the deciding close's price.
    const def = machineOf('S00127');
    const moved = new Map(bars);
    moved.set(ID.QQQ, fillAtDecidingClose(bars.get(ID.QQQ) as Bar[]));
    const r = runMachine(withoutCollar(def), moved, inputs);
    const first = r.fills.find((f) => f.symbol === 'QQQ');
    expect(first).toBeDefined();
    if (first) {
      const day = nyDate(first.time);
      const qqq = bars.get(ID.QQQ) as Bar[];
      const i = qqq.findIndex((b) => nyDate(b.start) === day);
      const decided = qqq[i - 1]?.close.toNumber() as number;
      expect(Number(first.price)).toBeCloseTo(
        decided * (Number(first.side === 'buy' ? 1 : -1) * 0.0005 + 1),
        4,
      );
    }
  });
});

describe('the vol-target runner', { timeout: 60_000 }, () => {
  const days = tradingDays('2014-06-02', '2015-12-31');
  const index = walk(days, 3500, 0.025, 13);
  const rates = days.map(() => 0.01);
  const bars = new Map<string, Bar[]>([
    [ID.QQQ, closeBars(synthetic(index, rates, termsOf('QQQ', 0))).bars],
    [ID.TQQQ, closeBars(synthetic(index, rates, termsOf('TQQQ', 0.5))).bars],
  ]);
  const inputs = inputsFor('2015-06-01', '2015-12-31');
  const def = volTargetDefinition();

  it('is the engine run itself at delay 0', () => {
    const series = new Map<string, Bar[]>();
    for (const plan of planVolTargetSeries(def, inputs))
      series.set(seriesKey(plan.spec), bars.get(plan.spec.instrumentId) as Bar[]);
    const direct = simulateVolTarget({
      definition: def,
      instruments: INSTRUMENTS,
      inputs,
      data: { series, dataVersions: ['x'], warnings: [] },
    });
    const ours = runVolTarget(def, bars, bars.get(ID.QQQ) as Bar[], inputs, 0);
    expect(equityOf(ours, inputs.from, inputs.to)).toEqual(
      equityOf(direct, inputs.from, inputs.to),
    );
  });

  it('with its reads moved to their own key, gives the same run at delay 0', () => {
    // A read series equal to the traded one, filed apart, must change nothing.
    const a = equityOf(
      runVolTarget(def, bars, bars.get(ID.QQQ) as Bar[], inputs, 0),
      inputs.from,
      inputs.to,
    );
    const moved = runVolTarget(def, bars, delayedCloses(bars.get(ID.QQQ) as Bar[], 0), inputs, 0);
    expect(equityOf(moved, inputs.from, inputs.to)).toEqual(a);
  });

  it('reads the close k sessions back when delayed', () => {
    const q = bars.get(ID.QQQ) as Bar[];
    const lagged = delayedCloses(q, 2);
    expect(lagged[0]?.start).toBe(q[2]?.start);
    expect(lagged[0]?.close.toNumber()).toBe(q[0]?.close.toNumber());
    const r = runVolTarget(def, bars, q, inputs, 2);
    const eq = equityOf(r, inputs.from, inputs.to);
    expect(eq.values.every((v) => v > 0)).toBe(true);
    expect(eq.values).not.toEqual(
      equityOf(runVolTarget(def, bars, q, inputs, 0), inputs.from, inputs.to).values,
    );
  });
});

describe('cash interest', () => {
  it('accrues the T-bill on the cash held', () => {
    const r = {
      equity: [
        {
          time: '2016-01-04T21:00:00.000Z',
          equity: '100',
          cash: '100',
          grossExposure: '0',
          netExposure: '0',
        },
        {
          time: '2016-01-05T21:00:00.000Z',
          equity: '100',
          cash: '100',
          grossExposure: '0',
          netExposure: '0',
        },
      ],
    } as unknown as BacktestResult;
    const s = cashInterestEquity(r, '2016-01-04', '2016-01-05', () => 0.036);
    expect(s.values[1]).toBeCloseTo(100.01, 9);
  });
});

describe('try 2: S00123 with banded TQQQ weights', () => {
  const base = machineOf('S00123');
  const banded = volBanded(base);
  it('splits each TQQQ state into one state per band and stays within the engine limits', () => {
    expect(banded.machine.states.length).toBe(19);
    expect(banded.machine.rows.length).toBe(34);
    const normal = banded.machine.states.filter((s) => s.id.startsWith('NORMAL_B'));
    expect(normal.map((s) => s.targets[0]?.weightPct)).toEqual(VOL_BANDS.map((b) => b.weightPct));
    // States without TQQQ, and rows not going to a TQQQ state, are unchanged.
    expect(banded.machine.states.find((s) => s.id === 'DEFEND')).toEqual(
      base.machine.states.find((s) => s.id === 'DEFEND'),
    );
    expect(banded.machine.rows.find((r) => r.id === 'r8')).toEqual(
      base.machine.rows.find((r) => r.id === 'r8'),
    );
  });
  it("goes where S00123 goes, with the weight of the day's band", () => {
    const days = tradingDays('2014-06-02', '2015-12-31');
    const bars = new Map<string, Bar[]>(
      [DEFINITIONS.ids.QQQ, DEFINITIONS.ids.TQQQ, DEFINITIONS.ids.SQQQ].map((id, j) => [
        id,
        closeBars({ days, values: days.map((_, i) => 100 + j + i * 0.2 + 8 * Math.sin(i / 9)) })
          .bars,
      ]),
    );
    const inputs = inputsFor('2015-06-01', '2015-12-31');
    const a = runMachine(base, bars, inputs);
    const b = runMachine(banded, bars, inputs);
    expect(new Set((b.machine?.stays ?? []).map((s) => s.stateId)).size).toBeGreaterThan(2);
    const plain = (id: string) => id.replace(/_B[123]$/, '');
    expect((b.machine?.stays ?? []).map((s) => plain(s.stateId))).toEqual(
      (a.machine?.stays ?? []).map((s) => s.stateId),
    );
  }, 60_000);
  it('keeps a change only if it is better and moves less at delay 1', () => {
    expect(try2Passes({ k0: 9, k1: 8 }, { k0: 8, k1: 4 })).toEqual({
      better: true,
      steadier: true,
    });
    expect(try2Passes({ k0: 9, k1: 20 }, { k0: 8, k1: 4 }).steadier).toBe(false);
    expect(try2Passes({ k0: 7, k1: 7 }, { k0: 8, k1: 4 }).better).toBe(false);
  });
});

describe('half and half, yearly rebalance', () => {
  it('splits 50/50 and rebalances on the first session of each year', () => {
    const days = ['2015-12-30', '2015-12-31', '2016-01-04', '2016-01-05'];
    const a = { days, values: [100, 200, 200, 400] }; // doubles twice
    const b = { days, values: [100, 100, 100, 100] }; // flat
    const h = halfAndHalf(a, b, 100);
    // 50 -> 100 in a, 50 flat: 150; rebalanced to 75/75 on Jan 4; a doubles: 150 + 75.
    expect(h.values).toEqual([100, 150, 150, 225]);
    expect(h.rebalances).toBe(1);
  });
});
