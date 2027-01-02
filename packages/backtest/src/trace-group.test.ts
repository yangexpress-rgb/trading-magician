import {
  CONTEXT_INSTRUMENT_ID,
  createDefinition,
  DEFAULT_TRIGGER,
  scheduleFrom,
  sequentialIds,
  type Bar,
  type Comparison,
  type PlannedOrder,
  type StrategyDefinition,
} from '@tm/domain';
import { describe, expect, it } from 'vitest';
import { simulate } from './engine';
import { closes, dailyBars, inputs, loaded } from './test-utils';
import {
  groupReturns,
  groupTraceable,
  nearMiss,
  nearReturns,
  traceFeatureDay,
  type InstrumentRef,
} from './index';

/**
 * N998 (ADR 0259, Strategy Tune 1b): a traced run of a group whose Enter when
 * reads "this stock" keeps each session's checked, passed, entered, not funded
 * and near-miss names, with each name's next returns.
 */

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const N = 5;
const ids = Array.from({ length: N }, (_, k) => uuid(0xb00 + k));
const INSTRUMENTS = new Map<string, InstrumentRef>(
  ids.map((id, k) => [id, { symbol: `M${k}`, assetClass: 'stock', lotSize: '1' }]),
);
const FROM = '2025-01-02';
const DAYS = 20;
// M0 50, M1 60, M2 70, M3 80, M4 90 on the first close, each up 0.25 a session.
const bars = ids.map((_, k) =>
  closes(
    FROM,
    Array.from({ length: DAYS }, (_, t) => 50 + k * 10 + t * 0.25),
  ),
);

const thisClose = {
  kind: 'market',
  id: 'c',
  field: 'close',
  offset: 0,
  instrumentId: CONTEXT_INSTRUMENT_ID,
  interval: '1d',
  adjustment: 'split_and_dividend',
  session: 'regular',
} as const;
const closeVs = (id: string, operator: Comparison['operator'], value: string): Comparison => ({
  kind: 'comparison',
  id,
  left: { ...thisClose, id: `${id}-l` },
  operator,
  right: { kind: 'constant', id: `${id}-r`, value },
});
const leg = (id: string, partial: Partial<PlannedOrder> = {}): PlannedOrder => ({
  id,
  legLabel: id,
  instrumentId: CONTEXT_INSTRUMENT_ID,
  accountId: ACCOUNT,
  side: 'buy',
  quantity: { type: 'notional', value: '10000', rounding: 'down' },
  orderType: 'market',
  timeInForce: 'day',
  timing: { mode: 'immediate' },
  ...partial,
});

function fixture(entry: Comparison): StrategyDefinition {
  const def = createDefinition(sequentialIds('n998'));
  delete def.risk.trailingStopPct;
  def.risk = {
    ...def.risk,
    maxOrderNotional: '10000',
    maxStrategyExposure: '100000',
    maxActiveOrders: 20,
    dailyLossLimit: '3000',
  };
  def.trade = { kind: 'group', universe: { type: 'list', instrumentIds: ids } };
  def.entry.condition = { kind: 'group', id: 'e', op: 'and', negate: false, children: [entry] };
  def.entry.trigger = { ...DEFAULT_TRIGGER };
  def.entry.orders = [leg('buy-each')];
  def.entry.schedule = scheduleFrom('daily');
  def.exit.condition = {
    kind: 'group',
    id: 'x',
    op: 'or',
    negate: false,
    children: [closeVs('never', 'lt', '0')],
  };
  def.exit.trigger = { ...DEFAULT_TRIGGER };
  def.exit.orders = [leg('close-each', { side: 'close' })];
  return def;
}

const run = (def: StrategyDefinition, trace = true) =>
  simulate({
    definition: def,
    instruments: INSTRUMENTS,
    inputs: inputs(FROM, '2025-01-30', { initialCapital: '10000', trace }),
    data: loaded(Object.fromEntries(ids.map((id, k) => [id, bars[k] as Bar[]]))),
    members: ids,
  });

describe('a traced group run (N998)', () => {
  // M3 and M4 pass on the first close; M2 sits 0.7% under the threshold.
  const def = fixture(closeVs('above', 'gt', '70.5'));
  const r = run(def);

  it('is traceable as a group, keeps a row per session and reads the decision day', () => {
    expect(groupTraceable(def, '1d')).toBe(true);
    expect(groupTraceable(def, '5m')).toBe(false);
    expect(r.trace).toBeUndefined();
    expect(r.groupTrace?.length).toBe(r.equity.length);
    expect(r.traceFeatureDay).toBe('decision');
    expect(traceFeatureDay(def)).toBe('decision');
  });

  it('lists the first session’s checked, passed, entered, not funded and near names', () => {
    const first = r.groupTrace?.find((x) => x.checked !== undefined);
    expect(first).toMatchObject({ checked: 5, passed: 2, passedOther: 0 });
    const picked = [...(first?.entered ?? []), ...(first?.notFunded ?? [])].map((n) => n.symbol);
    expect(picked.sort()).toEqual(['M3', 'M4']);
    expect(first?.entered).toHaveLength(1);
    expect(first?.notFunded).toHaveLength(1);
    // M0 and M1 are false on the one comparison too, far from it; only M2 is close enough to list.
    expect(first?.near).toMatchObject({ count: 3, close: 1 });
    expect(first?.near?.byCheck.above?.count).toBe(3);
    const nearNext1 = [50, 60, 70].map((c) => ((c + 0.25) / c - 1) * 100);
    expect(first?.near?.byCheck.above?.mean[0]).toBeCloseTo(
      nearNext1.reduce((a, b) => a + b, 0) / 3,
      4,
    );
    expect(first?.near?.names).toHaveLength(1);
    const near = first?.near?.names[0];
    expect(near).toMatchObject({ symbol: 'M2', check: 'above' });
    expect(near?.dist).toBeCloseTo((70 - 70.5) / 70.5, 6);
    // Next 1 and 3 sessions from the 70 close: 70.25 and 70.75.
    expect(near?.next[0]).toBeCloseTo((70.25 / 70 - 1) * 100, 4);
    expect(near?.next[1]).toBeCloseTo((70.75 / 70 - 1) * 100, 4);
    expect(first?.means?.near[0]).toBeCloseTo(first?.near?.byCheck.above?.mean[0] as number, 4);
    expect(first?.means?.checked[0]).not.toBeNull();
  });

  it('records the holding and the fills with their names', () => {
    const buy = r.groupTrace?.find((x) => x.fills?.some((f) => f.phase === 'entry'));
    expect(buy?.fills?.[0]?.symbol).toMatch(/^M[34]$/);
    const last = r.groupTrace?.at(-1);
    expect(last?.held).toHaveLength(1);
    expect(last?.held[0]?.symbol).toBe(buy?.fills?.[0]?.symbol);
    expect(last?.value).toBeGreaterThan(0);
  });

  it('pools each group’s next returns over the run', () => {
    const pooled = groupReturns(r.groupTrace ?? []);
    expect(pooled.map((g) => g.key)).toEqual(['entered', 'notFunded', 'near', 'passed', 'checked']);
    const entered = pooled.find((g) => g.key === 'entered');
    expect(entered?.names).toBe(1);
    const byCheck = nearReturns(r.groupTrace ?? []);
    expect(byCheck.map((c) => c.check)).toEqual(['above']);
    expect(byCheck[0]?.names).toBeGreaterThanOrEqual(3);
  });

  it('is left out unless the run asks for it', () => {
    expect(run(def, false).groupTrace).toBeUndefined();
  });
});

describe('near misses (N998)', () => {
  const check = (truth: boolean | null, left: string, right: string) => ({
    id: 'c',
    truth,
    left,
    right,
  });
  it('count one false comparison at any distance from its threshold', () => {
    expect(nearMiss({ time: 't', truth: false, checks: [check(false, '99', '100')] })).toEqual({
      check: 'c',
      dist: -0.01,
    });
    // RSI(2) 14 against 10: far from a 2% band, still that comparison's near miss.
    expect(nearMiss({ time: 't', truth: false, checks: [check(false, '14', '10')] })).toEqual({
      check: 'c',
      dist: 0.4,
    });
    expect(
      nearMiss({
        time: 't',
        truth: false,
        checks: [check(false, '99', '100'), { ...check(false, '99', '100'), id: 'd' }],
      }),
    ).toBe(undefined);
    expect(nearMiss({ time: 't', truth: true, checks: [check(true, '101', '100')] })).toBe(
      undefined,
    );
  });
});

describe('the next session split at its open (N998)', () => {
  // Each member opens 0.1 above the last close, then closes 0.15 higher.
  const split = ids.map((_, k) =>
    dailyBars(
      FROM,
      Array.from({ length: DAYS }, (_, t) => {
        const c = 50 + k * 10 + t * 0.25;
        const o = t === 0 ? c : c - 0.15;
        return [o, Math.max(o, c), Math.min(o, c), c] as const;
      }),
    ),
  );
  const def = fixture(closeVs('above', 'gt', '70.5'));
  const r = simulate({
    definition: def,
    instruments: INSTRUMENTS,
    inputs: inputs(FROM, '2025-01-30', { initialCapital: '10000', trace: true }),
    data: loaded(Object.fromEntries(ids.map((id, k) => [id, split[k] as Bar[]]))),
    members: ids,
  });

  it('keeps each name’s overnight and daytime parts and each group’s means', () => {
    const first = r.groupTrace?.find((x) => x.checked !== undefined);
    const name = [...(first?.entered ?? []), ...(first?.notFunded ?? [])].find(
      (n) => n.symbol === 'M3',
    );
    expect(name?.first?.[0]).toBeCloseTo((80.1 / 80 - 1) * 100, 4);
    expect(name?.first?.[1]).toBeCloseTo((80.25 / 80.1 - 1) * 100, 4);
    const all = [50, 60, 70, 80, 90];
    const on = all.map((c) => ((c + 0.1) / c - 1) * 100);
    expect(first?.firstMeans?.checked[0]).toBeCloseTo(on.reduce((a, b) => a + b, 0) / 5, 4);
    const pooled = groupReturns(r.groupTrace ?? []).find((g) => g.key === 'checked');
    expect(pooled?.first?.[0]).toBeGreaterThan(0);
    expect(pooled?.first?.[1]).toBeGreaterThan(0);
  });
});
