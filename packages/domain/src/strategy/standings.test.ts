import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import fixture from '../patterns/standings-parity.fixture.json';
import {
  CONTEXT_INSTRUMENT_ID,
  evaluateComparison,
  evaluateCondition,
  withContext,
  type SeriesResolver,
} from './evaluate';
import type { Comparison, MetricExpr, StrategyDefinition } from './schema';
import { definitionSeries } from './selection';
import { groupStandingsView } from './cross-standings';
import {
  comparison,
  constant,
  context,
  market,
  STOCK_A,
  STOCK_B,
  validDefinition,
} from './test-fixtures';
import { describeCondition } from './text';
import { validateStrategy } from './validate';

/**
 * Own standings through the strategy evaluator (N437, ADR 0130): the same
 * answers as the miner on its own grids (the Python-generated fixture), read
 * one bar at a time the way a back test or a paper pass reads them.
 */

const metric = (id: string, instrumentId = STOCK_A, params = {}): MetricExpr => ({
  kind: 'metric',
  id: `m-${id}`,
  metric: id,
  params,
  instrumentId,
});
const standing = (op: Comparison['operator'], left: MetricExpr = metric('rates.ust_10y')) =>
  comparison(`s-${op}`, left, op);

/**
 * A resolver at day `d` of one fixture column: every grid day is a daily bar;
 * a null is a bar on which the metric is unknown.
 */
function columnResolver(
  column: (number | null)[],
  d: number,
  memo?: Map<string, number | null>,
): SeriesResolver {
  const at = (k: number) => (d - k >= 0 ? d - k : undefined);
  return {
    value: (_e, k) => (at(k) === undefined ? undefined : new Decimal(100)),
    isStale: () => false,
    event: (_id, _m, k) => {
      const i = at(k);
      const v = i === undefined ? null : column[i];
      return v === null || v === undefined ? undefined : ({ value: new Decimal(v) } as never);
    },
    barEnd: (_e, k) => {
      const i = at(k);
      return i === undefined ? undefined : i * 86_400_000;
    },
    ...(memo ? { standingMemo: memo } : {}),
  };
}

// Every cell of every grid through the evaluator: well under a second here, several on a busy CI runner.
describe(
  'own standings in the evaluator match the miner, bar by bar (SF1, SF2)',
  { timeout: 30_000 },
  () => {
    for (const c of fixture.own as {
      name: string;
      values: (number | null)[][];
      high: number[][];
      low: number[][];
    }[]) {
      it(`own_high and own_low: ${c.name}`, () => {
        const high = new Set<string>();
        const low = new Set<string>();
        const width = c.values[0]?.length ?? 0;
        for (let i = 0; i < width; i++) {
          const column = c.values.map((row) => row[i] ?? null);
          const memo = new Map<string, number | null>();
          column.forEach((v, d) => {
            if (v === null) return; // the miner forms atoms on known cells only
            const r = columnResolver(column, d, memo);
            if (evaluateComparison(standing('own_high'), r) === true) high.add(`${d},${i}`);
            if (evaluateComparison(standing('own_low'), r) === true) low.add(`${d},${i}`);
          });
        }
        expect(high).toEqual(new Set(c.high.map(([d, i]) => `${d},${i}`)));
        expect(low).toEqual(new Set(c.low.map(([d, i]) => `${d},${i}`)));
      });
    }

    it('gives the same answer with or without the memo', () => {
      const column = (fixture.own[0]!.values as (number | null)[][]).map((row) => row[0] ?? null);
      const memo = new Map<string, number | null>();
      for (let d = 100; d < column.length; d += 7) {
        const op = standing('own_high');
        expect(evaluateComparison(op, columnResolver(column, d, memo))).toBe(
          evaluateComparison(op, columnResolver(column, d)),
        );
      }
      expect(memo.size).toBeGreaterThan(0);
    });
  },
);

describe('a standing that cannot be worked out is unknown (O298)', () => {
  const short = Array.from({ length: 100 }, (_, k) => 0.04 + k / 10_000);
  it('is unknown with too short a history, and NOT keeps it unknown', () => {
    const r = columnResolver(short, short.length - 1);
    expect(evaluateComparison(standing('own_high'), r)).toBeUndefined();
    const not = {
      kind: 'group' as const,
      id: 'n',
      op: 'and' as const,
      negate: true,
      children: [standing('own_high')],
    };
    expect(evaluateCondition(not, r)).toBeUndefined();
  });
  it('is unknown when today has no value', () => {
    const column = [...Array.from({ length: 200 }, (_, k) => k), null];
    expect(evaluateComparison(standing('own_low'), columnResolver(column, 200))).toBeUndefined();
  });
  it('quintiles are unknown without the group pass', () => {
    const column = Array.from({ length: 200 }, (_, k) => k);
    expect(
      evaluateComparison(standing('top_quintile'), columnResolver(column, 199)),
    ).toBeUndefined();
  });
  it('reads "this instrument" through withContext', () => {
    const column = Array.from({ length: 200 }, (_, k) => k);
    const r = withContext(columnResolver(column, 199, new Map()), STOCK_B);
    const c = standing('own_high', metric('rates.ust_10y', CONTEXT_INSTRUMENT_ID));
    expect(evaluateComparison(c, r)).toBe(true);
  });
});

describe('standings in the definition', () => {
  const def = (edit: (d: StrategyDefinition) => void) => {
    const d = validDefinition();
    edit(d);
    return d;
  };
  const errors = (edit: (d: StrategyDefinition) => void) =>
    validateStrategy(def(edit), context()).errors.map((e) => e.code);
  const group = (d: StrategyDefinition) => {
    d.trade = { kind: 'group', universe: { type: 'list', instrumentIds: [STOCK_A, STOCK_B] } };
    d.risk.maxInstrumentsHeld = 2;
    d.entry.orders[0]!.instrumentId = CONTEXT_INSTRUMENT_ID;
    for (const o of d.exit.orders) o.instrumentId = CONTEXT_INSTRUMENT_ID;
  };
  const vol = (id = CONTEXT_INSTRUMENT_ID) => metric('volatility', id, { window: 60 });

  it("renders in the scan's own words (N440)", () => {
    const text = describeCondition(
      { kind: 'group', id: 'g', op: 'and', negate: false, children: [standing('own_high')] },
      () => 'AAPL',
    );
    expect(text).toContain('is at or above the 90th percentile of its own past year');
  });

  it('accepts an own standing anywhere Enter when is (A3)', () => {
    expect(errors((d) => (d.entry.condition.children = [standing('own_high')]))).toEqual([]);
    expect(
      errors((d) => {
        group(d);
        d.entry.condition.children = [standing('own_low', vol())];
      }),
    ).toEqual([]);
  });

  it("accepts one in a group's filter", () => {
    expect(
      errors((d) => {
        group(d);
        if (d.trade.kind === 'group')
          d.trade.filter = {
            kind: 'group',
            id: 'f',
            op: 'and',
            negate: false,
            children: [standing('own_high', vol())],
          };
      }),
    ).toEqual([]);
  });

  it('refuses a quintile without a group, saying why (A3)', () => {
    const d = def((x) => (x.entry.condition.children = [standing('top_quintile', vol(STOCK_A))]));
    const e = validateStrategy(d, context()).errors;
    expect(e.map((x) => x.code)).toEqual(['standing_needs_group']);
    expect(e[0]?.message).toMatch(/ranks the members of a group/);
  });

  it('refuses a quintile of a market-wide value', () => {
    expect(
      errors((d) => {
        group(d);
        d.entry.condition.children = [
          standing('top_quintile', metric('rates.ust_10y', CONTEXT_INSTRUMENT_ID)),
        ];
      }),
    ).toEqual(['standing_market_wide']);
  });

  it('refuses a quintile of a named stock, and accepts one on this stock in a group', () => {
    expect(
      errors((d) => {
        group(d);
        d.entry.condition.children = [standing('bottom_quintile', vol(STOCK_A))];
      }),
    ).toEqual(['standing_needs_this_stock']);
    expect(
      errors((d) => {
        group(d);
        d.entry.condition.children = [standing('top_quintile', vol())];
      }),
    ).toEqual([]);
  });

  it('refuses standings in Exit when and on something other than a metric', () => {
    expect(errors((d) => (d.exit.condition.children = [standing('own_high')]))).toEqual([
      'standing_not_here',
    ]);
    expect(
      errors((d) => (d.entry.condition.children = [comparison('x', market('m'), 'own_high')])),
    ).toEqual(['standing_needs_metric']);
  });

  it('loads a year and more of bars for an own standing', () => {
    const d = def((x) => (x.entry.condition.children = [standing('own_high', vol(STOCK_A))]));
    const deepest = Math.max(...definitionSeries(d).map((s) => s.offset));
    expect(deepest).toBeGreaterThanOrEqual(380 + 60);
  });

  it('leaves conditions without a standing as they were (SF7)', () => {
    const plain = def(
      (x) => (x.entry.condition.children = [comparison('c', vol(STOCK_A), 'gt', constant('0.2'))]),
    );
    expect(Math.max(...definitionSeries(plain).map((s) => s.offset))).toBeLessThan(380);
  });
});

describe('quintiles across the group: the standings pass (N441)', () => {
  const ids = (n: number) =>
    Array.from({ length: n }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
  const dse = metric('earnings.days_since_earnings', CONTEXT_INSTRUMENT_ID);
  /** One day: each member's value (null unknown) and whether it has a bar that day. */
  function day(values: Map<string, number | null>, noBar = new Set<string>()): SeriesResolver {
    return {
      value: () => new Decimal(100),
      isStale: () => false,
      event: (id) => {
        const v = values.get(id);
        return v === null || v === undefined ? undefined : ({ value: new Decimal(v) } as never);
      },
      barEnd: (e) =>
        noBar.has(e.instrumentId)
          ? Date.parse('2026-11-26T21:00:00Z')
          : Date.parse('2026-11-27T21:00:00Z'),
    };
  }
  const truthOf = (r: SeriesResolver, id: string, op: Comparison['operator']) =>
    evaluateComparison(standing(op, dse), withContext(r, id));

  for (const c of fixture.cross as {
    name: string;
    values: (number | null)[][];
    member?: number[][];
    top: number[][];
    bottom: number[][];
  }[]) {
    it(`matches the miner through the pass: ${c.name} (SF3 on generated grids)`, () => {
      const top = new Set<string>();
      const bottom = new Set<string>();
      const all = ids(c.values[0]?.length ?? 0);
      c.values.forEach((row, d) => {
        const members = all.filter((_, i) => !c.member || c.member[d]?.[i]);
        const r = groupStandingsView(
          groupDef(dse),
          members,
          day(new Map(all.map((id, i) => [id, row[i] ?? null]))),
        );
        all.forEach((id, i) => {
          if (!members.includes(id)) return;
          if (truthOf(r, id, 'top_quintile') === true) top.add(`${d},${i}`);
          if (truthOf(r, id, 'bottom_quintile') === true) bottom.add(`${d},${i}`);
        });
      });
      expect(top).toEqual(new Set(c.top.map(([d, i]) => `${d},${i}`)));
      expect(bottom).toEqual(new Set(c.bottom.map(([d, i]) => `${d},${i}`)));
    });
  }

  it('SF4: 49 members with a value place nobody (unknown); 50 place them', () => {
    const r49 = groupStandingsView(
      groupDef(dse),
      ids(49),
      day(new Map(ids(49).map((id, i) => [id, i]))),
    );
    expect(truthOf(r49, ids(49)[48] as string, 'top_quintile')).toBeUndefined();
    const r50 = groupStandingsView(
      groupDef(dse),
      ids(50),
      day(new Map(ids(50).map((id, i) => [id, i]))),
    );
    expect(truthOf(r50, ids(50)[49] as string, 'top_quintile')).toBe(true);
    expect(truthOf(r50, ids(50)[25] as string, 'top_quintile')).toBe(false);
    expect(truthOf(r50, ids(50)[0] as string, 'bottom_quintile')).toBe(true);
  });

  it('SF5: an unknown value is not ranked and only leaves the distribution', () => {
    const members = ids(101);
    const values = new Map(members.map((id, i) => [id, i < 100 ? i : null]));
    const r = groupStandingsView(groupDef(dse), members, day(values));
    expect(truthOf(r, members[100] as string, 'top_quintile')).toBeUndefined();
    expect(truthOf(r, members[100] as string, 'bottom_quintile')).toBeUndefined();
    // 100 known: 80..99 top, 0..19 bottom, as if the unknown member were absent.
    expect(truthOf(r, members[80] as string, 'top_quintile')).toBe(true);
    expect(truthOf(r, members[79] as string, 'top_quintile')).toBe(false);
    expect(truthOf(r, members[19] as string, 'bottom_quintile')).toBe(true);
    expect(truthOf(r, members[20] as string, 'bottom_quintile')).toBe(false);
  });

  it('a member without a bar that day is unknown and left out', () => {
    const members = ids(60);
    const values = new Map(members.map((id, i) => [id, i]));
    const r = groupStandingsView(
      groupDef(dse),
      members,
      day(values, new Set([members[59] as string])),
    );
    expect(truthOf(r, members[59] as string, 'top_quintile')).toBeUndefined();
    // 59 known: rank 48 ÷ 59 ≥ 0.8 → top; 47 ÷ 59 < 0.8.
    expect(truthOf(r, members[48] as string, 'top_quintile')).toBe(true);
    expect(truthOf(r, members[47] as string, 'top_quintile')).toBe(false);
  });

  it('ranks every member before the filter, and gives the Why line its facts', () => {
    const members = ids(50);
    const r = groupStandingsView(
      groupDef(dse),
      members,
      day(new Map(members.map((id, i) => [id, i]))),
    );
    const read = withContext(r, members[45] as string).crossStanding?.(dse);
    expect(read).toMatchObject({
      bucket: 'top',
      known: 50,
      topFrom: 40,
      bottomBelow: 10,
      value: 45,
    });
  });
});

function groupDef(left: MetricExpr): StrategyDefinition {
  const d = validDefinition();
  d.trade = {
    kind: 'group',
    universe: { type: 'list', instrumentIds: [STOCK_A, STOCK_B] },
    filter: {
      kind: 'group',
      id: 'f',
      op: 'and',
      negate: false,
      children: [comparison('q', left, 'top_quintile')],
    },
  };
  return d;
}
