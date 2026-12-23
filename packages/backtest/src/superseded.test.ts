import { describe, expect, it } from 'vitest';
import { DEFAULT_BACKTEST_INPUTS, type BacktestInputs } from './inputs';
import { rerunKey, supersededRuns, type SupersedableRun } from './superseded';

const base: BacktestInputs = { ...DEFAULT_BACKTEST_INPUTS, from: '2021-12-17', to: '2026-12-16' };
const run = (id: string, day: string, patch: Partial<SupersedableRun> = {}): SupersedableRun => ({
  id,
  status: 'completed',
  definitionHash: 'h',
  inputs: base,
  createdAt: `${day}T12:00:00Z`,
  ...patch,
});
const replaced = (runs: SupersedableRun[]) =>
  [...supersededRuns(runs)].map(([id, by]) => `${id} by ${by.id}`).sort();

describe('superseded back tests (N802)', () => {
  it('the newest run with the same rules and inputs replaces every earlier one', () => {
    const runs = [run('c', '2026-12-22'), run('b', '2026-12-21'), run('a', '2026-12-18')];
    expect(replaced(runs)).toEqual(['a by c', 'b by c']);
    expect(replaced(runs.toReversed())).toEqual(['a by c', 'b by c']);
  });

  it('other rules, dates, capital or symbols are another back test', () => {
    expect(
      replaced([
        run('new', '2026-12-22'),
        run('rules', '2026-12-18', { definitionHash: 'other' }),
        run('dates', '2026-12-18', { inputs: { ...base, from: '2025-12-17' } }),
        run('capital', '2026-12-18', { inputs: { ...base, initialCapital: '50000' } }),
        run('symbols', '2026-12-18', { inputs: { ...base, symbols: ['AAPL'] } }),
      ]),
    ).toEqual([]);
  });

  it('a run that has not completed replaces nothing and is not replaced', () => {
    for (const status of ['queued', 'running', 'failed', 'canceled'])
      expect(replaced([run('new', '2026-12-22', { status }), run('old', '2026-12-18')])).toEqual(
        [],
      );
    expect(
      replaced([run('new', '2026-12-22'), run('old', '2026-12-18', { status: 'failed' })]),
    ).toEqual([]);
  });

  it('where the dates and the capital came from does not matter, nor the order of keys', () => {
    const { from, to, ...rest } = base;
    const same = { to, ...rest, from, lookback: '5y', capitalSource: 'override' } as BacktestInputs;
    expect(rerunKey({ definitionHash: 'h', inputs: same })).toBe(
      rerunKey({ definitionHash: 'h', inputs: base }),
    );
  });
});
