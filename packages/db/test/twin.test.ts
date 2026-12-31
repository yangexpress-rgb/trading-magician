import { describe, expect, it } from 'vitest';
import { compareTwinDay, type TwinDecision } from '../src/twin';

const d = (over: Partial<TwinDecision>): TwinDecision => ({
  phase: 'entry',
  symbol: 'SPY',
  side: 'buy',
  quantity: '3',
  cycleId: 'c1',
  ...over,
});

describe('dry run against the paper twin (N963)', () => {
  it('is clean when both made the same decisions', () => {
    const day = compareTwinDay({
      day: '2027-01-04',
      dryRun: [d({})],
      twin: [d({ cycleId: 'c9' })],
      twinCyclesBefore: new Set(),
      finished: true,
    });
    expect(day).toMatchObject({ clean: true, differences: [] });
  });

  it('names a decision only one side made, and a different quantity', () => {
    const day = compareTwinDay({
      day: '2027-01-04',
      dryRun: [d({}), d({ symbol: 'QQQ' })],
      twin: [d({ quantity: '4' })],
      twinCyclesBefore: new Set(),
      finished: true,
    });
    expect(day.clean).toBe(false);
    expect(day.differences).toEqual([
      { key: 'entry buy QQQ', kind: 'only_dry_run', dryRun: '3', twin: '0' },
      { key: 'entry buy SPY', kind: 'quantity', dryRun: '3', twin: '4' },
    ]);
  });

  it('explains a twin exit of what it held before the dry run began', () => {
    const day = compareTwinDay({
      day: '2027-01-05',
      dryRun: [],
      twin: [d({ phase: 'exit', side: 'sell', cycleId: 'old' })],
      twinCyclesBefore: new Set(['old']),
      finished: true,
    });
    expect(day.clean).toBe(true);
    expect(day.differences[0]?.explained).toMatch(/before the dry run began/);
  });

  it('never counts an unfinished day as clean', () => {
    expect(
      compareTwinDay({
        day: '2027-01-06',
        dryRun: [],
        twin: [],
        twinCyclesBefore: new Set(),
        finished: false,
      }).clean,
    ).toBe(false);
  });
});
