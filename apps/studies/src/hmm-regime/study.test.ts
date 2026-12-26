import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { regularSession, tradingDays, type Bar } from '@tm/domain';
import Decimal from 'decimal.js';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  ARMS,
  armDefinition,
  backtestInputs,
  closesOn,
  lagged,
  placeboShifts,
  rotate,
} from './arms';
import { SPY_ID } from './arms';
import {
  dailyKey,
  packBars,
  readSnapshot,
  splitMembers,
  universeOf,
  unpackBars,
  unsealedBars,
  withoutOtherCompanies,
  writeSnapshot,
  type MemberRow,
  type StudyData,
} from './data';
import { DEFINITIONS, LAST_DAY } from './definitions';
import { mulberry32 } from './random';
import {
  entriesOf,
  judge,
  nearestRank,
  runArm,
  runPackage,
  sampleSessions,
  summarise,
  type Figures,
} from './runs';
import { countStage1 } from './stage1';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const row = (symbol: string, n: number, over: Partial<MemberRow> = {}): MemberRow => ({
  symbol,
  appInstrumentId: uuid(n),
  from: '2010-01-04',
  to: null,
  appSymbol: symbol,
  assetClass: 'stock',
  ...over,
});

/** Rising prices with noise and regular dips, so the pullback rules find entries. */
function walk(days: readonly string[], seed: number, drift: number, noise: number): Bar[] {
  const random = mulberry32(seed);
  let close = 100;
  return days.map((day, i) => {
    const session = regularSession(day)!;
    const open = close;
    const dip = noise > 0.005 && (i + seed * 7) % 23 < 4 ? -0.02 : 0;
    close = Math.max(5, close * (1 + drift + dip + noise * (random() - 0.5)));
    const c = (v: number) => new Decimal(v.toFixed(2));
    return {
      start: session.open,
      end: session.close,
      open: c(open),
      high: c(Math.max(open, close) * 1.004),
      low: c(Math.min(open, close) * 0.996),
      close: c(close),
      volume: new Decimal(5_000_000),
    };
  });
}

describe('arms', () => {
  it('change the market gate and nothing else', () => {
    const c = armDefinition('C');
    const stock = c.entry.condition.children.slice(1);
    const gates = { A: 0, B: 1, C: 1, D: 1, E: 2, F: 2 };
    for (const arm of ARMS) {
      const d = armDefinition(arm);
      expect(d.entry.condition.children.slice(gates[arm])).toEqual(stock);
      expect({ ...d, entry: null }).toEqual({ ...c, entry: null });
      expect({ ...d.entry, condition: null }).toEqual({ ...c.entry, condition: null });
    }
    expect(armDefinition('E').entry.condition.children[0]).toEqual(c.entry.condition.children[0]);
  });

  it('read the value of the session before', () => {
    expect(lagged(['a', 'b', 'c'], [1, 2, 3], ['b', 'c'])).toEqual([1, 2]);
    expect(() => lagged(['a', 'b'], [1, 2], ['a'])).toThrow('No session before');
    expect(closesOn(['2020-01-02', '2020-01-03'], [['2020-01-02', 12]])).toEqual([12, 12]);
  });

  it('refuse a sealed day', () => {
    expect(() => backtestInputs({ to: '2025-01-02' })).toThrow('sealed');
  });

  it('shift placebos by distinct amounts of at least 60 sessions either way', () => {
    const all = placeboShifts(2012, 1000);
    expect(new Set(all).size).toBe(1000);
    expect(Math.min(...all)).toBeGreaterThanOrEqual(60);
    expect(Math.max(...all)).toBeLessThanOrEqual(2012 - 60);
    expect(placeboShifts(2012, 200)).toEqual(all.slice(0, 200));
    expect(rotate([1, 2, 3, 4], 1)).toEqual([4, 1, 2, 3]);
  });
});

describe('the universe', () => {
  it('leaves out other companies and splits a ticker two members had', () => {
    const u = universeOf([
      row('AAA', 1),
      row('LATE', 2, { from: '2019-04-02' }),
      row('DOW', 3, { to: '2017-09-01' }),
      row('DOW', 3, { from: '2019-04-02' }),
      row('PARA', 4),
      row('GONE', 5, { appInstrumentId: null }),
      row('NONE', 6),
    ]);
    const one = tradingDays('2017-01-03', '2017-08-31');
    const two = tradingDays('2019-03-20', '2019-06-28');
    // Alpaca carries the last price through the time between two companies, with no volume.
    const every = tradingDays('2017-01-03', '2019-06-28');
    const traded = new Set([...one, ...two]);
    const carried = walk(every, 3, 0, 0).map((b, i) =>
      traded.has(every[i] as string) ? b : { ...b, volume: new Decimal(0) },
    );
    const series = new Map([
      [dailyKey(uuid(1)), walk(one, 1, 0, 0)],
      [dailyKey(uuid(2)), walk([...one, ...two], 2, 0, 0)],
      [dailyKey(uuid(3)), carried],
    ]);
    const s = splitMembers(u, series);
    expect(s.universe.members).toEqual([uuid(1), uuid(2), uuid(3), `${uuid(3)}#1.1`]);
    expect(s.universe.leftOut.map((x) => x.symbol)).toEqual(['PARA', 'GONE', 'NONE']);
    const days = (id: string) =>
      (s.series.get(dailyKey(id)) ?? []).map((b) => b.start.slice(0, 10));
    expect(days(uuid(1))).toEqual(one);
    expect(days(uuid(2))).toEqual(two);
    expect(days(uuid(3))).toEqual(two);
    expect(days(`${uuid(3)}#1.1`)).toEqual(one);
    expect(s.universe.memberSpans.get(uuid(3))).toEqual([{ from: '2019-04-02', to: null }]);
    expect(s.cut).toHaveLength(3);
  });

  it('starts a new stock at a move no adjustment covers', () => {
    const days = tradingDays('2017-01-03', '2017-06-30');
    const bars = walk(days, 1, 0, 0).map((b, i) => (i < 50 ? b : { ...b, close: b.close.div(4) }));
    const u = universeOf([row('SPUN', 1, { to: '2017-06-01' })]);
    const s = splitMembers(u, new Map([[dailyKey(uuid(1)), bars]]));
    const at = days[50] as string;
    expect(s.universe.memberSpans.get(`${uuid(1)}#1.1`)).toEqual([{ from: '2010-01-04', to: at }]);
    expect(s.universe.memberSpans.get(uuid(1))).toEqual([{ from: at, to: '2017-06-01' }]);
    expect(s.series.get(dailyKey(`${uuid(1)}#1.1`))).toHaveLength(50);
    expect(s.series.get(dailyKey(uuid(1)))).toEqual(bars.slice(50));
  });

  it('leaves out the memberships of a ticker another company had until a day', () => {
    const u = withoutOtherCompanies(
      universeOf([row('CTRA', 1, { to: '2021-10-04' }), row('CTRA', 1, { from: '2021-10-04' })]),
    );
    expect(u.memberSpans.get(uuid(1))).toEqual([{ from: '2021-10-04', to: null }]);
    expect(u.leftOut).toHaveLength(1);
  });

  it('neither asks for a sealed day nor passes one on', async () => {
    const source = (days: string[]) =>
      unsealedBars({
        getBars: () =>
          Promise.resolve({ bars: walk(days, 1, 0, 0), dataVersion: 'x', warnings: [] } as never),
      });
    const ask = (days: string[], to = LAST_DAY) =>
      source(days).getBars({ symbol: 'A', to } as never);
    expect((await ask([LAST_DAY])).bars).toHaveLength(1);
    await expect(ask([LAST_DAY], '2025-01-02')).rejects.toThrow('sealed');
    await expect(ask(['2025-01-02'])).rejects.toThrow('sealed');
  });

  it('keeps bars exactly', () => {
    const bars = walk(tradingDays('2017-01-03', '2017-02-01'), 3, 0.001, 0.02);
    expect(unpackBars(packBars('k', bars))).toEqual(bars);
  });
});

describe('counts and the pass rule', () => {
  it('counts entries by the state their decision read', () => {
    const sessions = ['2019-12-30', '2019-12-31', '2020-01-02', '2020-01-03'];
    const counts = countStage1(
      sessions,
      [true, true, false, true],
      [{ decided: '2019-12-31' }, { decided: '2020-01-02' }, { decided: '2019-12-30' }],
    );
    expect(counts).toMatchObject({
      sessionsInStress: 3,
      entries: 3,
      entriesInStress: 2,
      spellsWithEntries: 1,
      passed: false,
    });
    expect(counts.spells).toHaveLength(2);
    expect(counts.years['2020']).toEqual({
      sessions: 2,
      sessionsInStress: 1,
      spellsStarted: 1,
      entries: 1,
      entriesInStress: 0,
    });
  });

  const figures = (netReturn: number, maxDrawdown: number): Figures => ({
    trades: 1,
    open: 0,
    winRate: 1,
    averageReturnPct: 1,
    profitFactor: 1,
    netProfit: netReturn * 10_000,
    netReturn,
    maxDrawdown,
    returnOverDrawdown: maxDrawdown > 0 ? netReturn / maxDrawdown : null,
    sharpe: 1,
    averageExposure: 1,
  });

  it('needs all four conditions', () => {
    const c = figures(1, 0.2);
    const e = figures(0.95, 0.15);
    const placebos = Array.from({ length: 100 }, (_, i) => figures(i / 100, 0.2));
    expect(judge(c, e, figures(1, 0.2), placebos, DEFINITIONS.passRule).passed).toBe(true);
    const failed = (v: ReturnType<typeof judge>) => v.checks.map((x) => x.passed);
    expect(failed(judge(c, figures(0.95, 0.17), c, placebos, DEFINITIONS.passRule))[0]).toBe(false);
    expect(failed(judge(c, figures(0.89, 0.1), c, placebos, DEFINITIONS.passRule))[1]).toBe(false);
    expect(
      failed(
        judge(c, e, c, Array(100).fill(figures(2, 0.1)) as Figures[], DEFINITIONS.passRule),
      )[2],
    ).toBe(false);
    expect(failed(judge(c, e, figures(1, 0.1), placebos, DEFINITIONS.passRule))[3]).toBe(false);
    expect(
      nearestRank(
        Array.from({ length: 1000 }, (_, i) => i + 1),
        0.95,
      ),
    ).toBe(950);
  });
});

describe('the engine runs', () => {
  let s: StudyData;
  let sessions: string[];
  const days = tradingDays('2016-01-04', LAST_DAY);

  beforeAll(async () => {
    const rows = Array.from({ length: 12 }, (_, i) => row(`S${i}`, i + 1));
    const universe = universeOf(rows);
    const series = [
      packBars(dailyKey(SPY_ID), walk(days, 99, 0.001, 0.002)),
      ...universe.members.map((m, i) => packBars(dailyKey(m), walk(days, i + 1, 0.0045, 0.03))),
    ];
    const vix = days.map((d, i) => [d, i % 2 ? 30 : 12] as const);
    const dir = await mkdtemp(join(tmpdir(), 'hmm-'));
    await writeSnapshot(
      dir,
      {
        universe,
        index: { spx: vix, vix },
        series,
        dataVersions: [],
        warnings: [],
        leftOutBars: [],
      },
      1,
      null,
    );
    s = await readSnapshot(dir);
    await writeFile(join(dir, 'snapshot.v8'), 'x');
    await expect(readSnapshot(dir)).rejects.toThrow('changed since');
    sessions = sampleSessions(s);
  }, 60_000);

  it(
    'give the same result as the app package, and gate entries only',
    { timeout: 120_000 },
    async () => {
      const calm = sessions.map(() => false);
      const c = runArm(s, 'C', sessions, calm, days);
      const pkg = await runPackage(s);
      expect(c.metrics).toEqual(pkg.metrics);
      expect(c.trades.length).toBeGreaterThan(10);

      // Never in stress: the candidate is the incumbent.
      expect(runArm(s, 'E', sessions, calm, days).trades).toEqual(c.trades);
      // In stress on every other session: no entry is decided on one of them.
      const stress = sessions.map((_, i) => i % 2 === 0);
      const stressDays = new Set(sessions.filter((_, i) => stress[i]));
      const e = entriesOf(runArm(s, 'E', sessions, stress, days));
      expect(e.length).toBeGreaterThan(0);
      expect(e.some((x) => stressDays.has(x.decided))).toBe(false);
      expect(entriesOf(c).some((x) => stressDays.has(x.decided))).toBe(true);
      // The VIX gate reads the close of the session before.
      const vix = new Map(days.map((d, i) => [d, i % 2 ? 30 : 12]));
      const f = entriesOf(runArm(s, 'F', sessions, calm, days));
      expect(f.length).toBeGreaterThan(0);
      for (const x of f) expect(vix.get(days[days.indexOf(x.decided) - 1] as string)).toBe(12);

      const { all, years } = summarise(c);
      expect(all.netProfit).toBeCloseTo(Number(c.metrics.finalEquity) - 10_000, 1);
      expect(all.maxDrawdown * 100).toBeCloseTo(Number(c.metrics.maxDrawdownPct), 1);
      expect(all.sharpe).toBeCloseTo(Number(c.metrics.sharpe), 1);
      expect(all.averageExposure * 100).toBeCloseTo(Number(c.metrics.averageExposurePct), 0);
      expect(Object.keys(years)).toHaveLength(8);
      const compounded = Object.values(years).reduce((v, y) => v * (1 + y.netReturn), 1) - 1;
      expect(compounded).toBeCloseTo(all.netReturn, 8);
    },
  );
});
