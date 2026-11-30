import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import exported from '../patterns/t00079-cross.fixture.json';
import { groupStandingsView } from './cross-standings';
import {
  CONTEXT_INSTRUMENT_ID,
  evaluateComparison,
  withContext,
  type SeriesResolver,
} from './evaluate';
import type { Comparison, MetricExpr, StrategyDefinition } from './schema';
import { comparison, STOCK_A, validDefinition } from './test-fixtures';

/**
 * SF3 on the real scan (ADR 0130 Phase 2, N441): T00079-SD's stored values
 * on one holdout date, exported from the companion's store by
 * apps/ml-trainer/tests/t00079_export.py with the miner's own top and bottom
 * answer. The standings pass, given the same values and the day's members,
 * must place every member exactly as the miner did, for each cross factor.
 */

const fixture = exported as {
  date: string;
  members: string[];
  member: boolean[] | null;
  factors: Record<string, { values: (number | null)[]; top: number[]; bottom: number[] }>;
  occurrences: string[];
  pattern: { rule: { factor: string; mode: string; bucket: string }[] };
};

// The pass ranks whatever the metric reads; one metric stands for each factor in turn.
const left: MetricExpr = {
  kind: 'metric',
  id: 'm',
  metric: 'earnings.days_since_earnings',
  params: {},
  instrumentId: CONTEXT_INSTRUMENT_ID,
};

function groupDef(): StrategyDefinition {
  const d = validDefinition();
  d.trade = {
    kind: 'group',
    universe: { type: 'list', instrumentIds: [STOCK_A] },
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

const close = Date.parse(`${fixture.date}T21:00:00Z`);
function view(values: (number | null)[]): SeriesResolver {
  const of = new Map(fixture.members.map((id, i) => [id, values[i] ?? null]));
  return {
    value: () => new Decimal(100),
    isStale: () => false,
    event: (id) => {
      const v = of.get(id);
      return v === null || v === undefined ? undefined : ({ value: new Decimal(v) } as never);
    },
    barEnd: () => close,
  };
}

const members = fixture.members.filter((_, i) => !fixture.member || fixture.member[i]);
const truth = (r: SeriesResolver, id: string, op: Comparison['operator']) =>
  evaluateComparison(comparison('s', left, op), withContext(r, id));

describe(`SF3: T00079's stored values on ${fixture.date}, through the pass (N441)`, () => {
  for (const [factor, f] of Object.entries(fixture.factors)) {
    it(`places every member as the miner did: ${factor}`, () => {
      const r = groupStandingsView(groupDef(), members, view(f.values));
      const top: number[] = [];
      const bottom: number[] = [];
      fixture.members.forEach((id, i) => {
        if (!members.includes(id)) return;
        if (truth(r, id, 'top_quintile') === true) top.push(i);
        if (truth(r, id, 'bottom_quintile') === true) bottom.push(i);
      });
      expect(top).toEqual(f.top);
      expect(bottom).toEqual(f.bottom);
    });
  }

  it("holds every cross atom of the pattern for each of the day's occurrences", () => {
    const index = new Map(fixture.members.map((id, i) => [id, i]));
    for (const a of fixture.pattern.rule.filter((x) => x.mode === 'cross')) {
      const chosen = new Set(fixture.factors[a.factor]?.[a.bucket as 'top' | 'bottom']);
      for (const id of fixture.occurrences) expect(chosen.has(index.get(id) as number)).toBe(true);
    }
  });
});
