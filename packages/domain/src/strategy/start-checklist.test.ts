import { describe, expect, it } from 'vitest';
import {
  checklistReady,
  copyNameProblem,
  runUntilWarning,
  startChecklist,
} from './start-checklist';
import { validateStrategy } from './validate';
import { createDefinition } from './defaults';

const base = {
  warnings: [] as { code: string; message: string }[],
  allocation: {
    ok: true,
    message: 'Allocations on the account come to $10,000.00 of its $100,000.00 budget.',
  },
  lossLimit: { required: false, problem: null },
  sellsOptions: false,
  test: false,
};

describe('the pre-start checklist (N782, spec Dec 18 P1-3)', () => {
  it('passes every item that applies when nothing is open', () => {
    const items = startChecklist(base);
    expect(items.map((i) => [i.id, i.state])).toEqual([
      ['backtest', 'pass'],
      ['warnings', 'pass'],
      ['allocation', 'pass'],
      ['loss_limit', 'not_applicable'],
      ['assignment', 'not_applicable'],
      ['run_until', 'not_applicable'],
    ]);
    expect(checklistReady(items, new Set())).toBe(true);
  });

  it('sorts warnings into their items, each to acknowledge, and blocks on the account checks', () => {
    const items = startChecklist({
      ...base,
      warnings: [
        {
          code: 'backtest_old',
          message: 'The latest back test is 41 days old, more than 30. Run it again.',
        },
        { code: 'process_end_holding', message: 'Block 1 ends the process after an assignment' },
        { code: 'order_limit_above_exposure', message: 'The maximum order size is larger' },
        { code: 'test_without_run_until', message: 'No end' },
      ],
      allocation: { ok: false, message: 'more than the budget' },
      lossLimit: {
        required: true,
        problem:
          'This strategy sells options, so it needs its own daily loss limit to start. Set one under Risk.',
      },
      sellsOptions: true,
      test: true,
    });
    const by = Object.fromEntries(items.map((i) => [i.id, i]));
    expect(by.backtest).toMatchObject({ state: 'acknowledge', codes: ['backtest_old'] });
    expect(by.warnings).toMatchObject({
      state: 'acknowledge',
      codes: ['order_limit_above_exposure'],
    });
    expect(by.allocation).toMatchObject({ state: 'blocked', detail: 'more than the budget' });
    expect(by.loss_limit).toMatchObject({ state: 'blocked' });
    expect(by.assignment).toMatchObject({ state: 'acknowledge', codes: ['process_end_holding'] });
    expect(by.run_until).toMatchObject({ state: 'acknowledge', codes: ['test_without_run_until'] });
    expect(
      checklistReady(
        items,
        new Set([
          'backtest_old',
          'order_limit_above_exposure',
          'process_end_holding',
          'test_without_run_until',
        ]),
      ),
    ).toBe(false);
  });

  it('asks a test strategy for an end: a run-until date or a stop after its first cycle', () => {
    expect(
      runUntilWarning({ tags: ['test'], runUntil: null, stopAfterFirstCycle: false })?.code,
    ).toBe('test_without_run_until');
    expect(
      runUntilWarning({ tags: ['Test'], runUntil: '2026-12-25', stopAfterFirstCycle: false }),
    ).toBeNull();
    expect(
      runUntilWarning({ tags: ['test'], runUntil: null, stopAfterFirstCycle: true }),
    ).toBeNull();
    expect(
      runUntilWarning({ tags: ['wheel'], runUntil: null, stopAfterFirstCycle: false }),
    ).toBeNull();
  });

  it('flags a back test of this version on IEX-era data or older than 30 days', () => {
    const def = createDefinition();
    const now = new Date('2026-12-18T12:00:00Z');
    const codes = (backtest: { completedAt: Date; dataEra: 'iex' | 'sip' }) =>
      validateStrategy(def, {
        instruments: new Map(),
        accounts: new Map(),
        now,
        definitionHash: 'h',
        backtest: { definitionHash: 'h', ...backtest },
      } as never).warnings.map((w) => w.code);
    expect(codes({ completedAt: new Date('2026-12-10T00:00:00Z'), dataEra: 'sip' })).not.toEqual(
      expect.arrayContaining(['backtest_old']),
    );
    expect(codes({ completedAt: new Date('2026-11-01T00:00:00Z'), dataEra: 'iex' })).toEqual(
      expect.arrayContaining(['backtest_old', 'backtest_iex_era']),
    );
  });
});

describe('copy names (N784, spec Dec 18 P2-5)', () => {
  it('refuses a name still starting "Copy of", whatever its case', () => {
    expect(copyNameProblem('Copy of Wheel SPY P14 C30')).toContain('Rename this copy');
    expect(copyNameProblem('  copy of x')).not.toBeNull();
    expect(copyNameProblem('Wheel SPY P14 C30 (copy of S00083)')).toBeNull();
    expect(copyNameProblem('Copycat momentum')).toBeNull();
  });
});

describe('assignment action (N786, spec Dec 18 P2-7)', () => {
  it('asks to acknowledge a sold put that keeps assigned shares with nothing selling them', () => {
    const items = startChecklist({
      ...base,
      warnings: [
        {
          code: 'process_put_waits',
          message: 'Block 1 sells puts and can be reached holding assigned shares',
        },
      ],
      sellsOptions: true,
    });
    const assignment = items.find((i) => i.id === 'assignment');
    expect(assignment).toMatchObject({ state: 'acknowledge', codes: ['process_put_waits'] });
    expect(items.find((i) => i.id === 'warnings')).toMatchObject({ state: 'pass' });
    expect(checklistReady(items, new Set())).toBe(false);
    expect(checklistReady(items, new Set(['process_put_waits']))).toBe(true);
  });
});
