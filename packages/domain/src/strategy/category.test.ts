import { describe, expect, it } from 'vitest';
import { strategyCategory, strategyUniverse } from './category';
import { workedExample } from './machine-fixtures';
import type { PlannedOrder, StrategyDefinition } from './schema';
import { order, STOCK_A, validDefinition } from './test-fixtures';

/** Strategy type, Options or Stock-ETF (Wheel brief v0.5 §12, N412, ADR 0126). */

const put = (id: string, partial: Partial<PlannedOrder> = {}): PlannedOrder =>
  order(id, {
    side: 'sell_short',
    quantity: { type: 'units', value: '1', rounding: 'down' },
    option: {
      right: 'put',
      strikeRule: { type: 'delta', delta: 0.5 },
      expiryRule: { targetDte: 30, minDte: 28 },
    },
    ...partial,
  });
const call = (id: string): PlannedOrder =>
  order(id, {
    side: 'sell_short',
    quantity: { type: 'units', value: '1', rounding: 'down' },
    option: {
      right: 'call',
      strikeRule: { type: 'moneynessPct', pct: 2 },
      expiryRule: { targetDte: 30, minDte: 28 },
    },
  });
const shares = (id: string) =>
  order(id, { instrumentId: STOCK_A, quantity: { type: 'units', value: '100', rounding: 'down' } });

const withEntry = (orders: PlannedOrder[], base = validDefinition()): StrategyDefinition => ({
  ...base,
  entry: { ...base.entry, orders },
});

describe('strategy type (T1, T2)', () => {
  it('a cash-secured put (S00072-ED shape) is Options', () => {
    expect(strategyCategory(withEntry([put('p')]))).toBe('options');
  });
  it('a covered call and a buy-write (S00073/S00074-ED shapes) are Options', () => {
    expect(strategyCategory(withEntry([call('c')]))).toBe('options');
    expect(strategyCategory(withEntry([shares('s'), call('c')]))).toBe('options');
  });
  it('a plain share strategy is Stock-ETF', () => {
    expect(strategyCategory(validDefinition())).toBe('stock_etf');
  });
  it('a state machine (S00069-AD shape) is Stock-ETF', () => {
    expect(strategyCategory(workedExample())).toBe('stock_etf');
  });
  it('a draft with nothing in it is Stock-ETF', () => {
    expect(strategyCategory(withEntry([]))).toBe('stock_etf');
  });
  it('an options leg in an Exit or an entry group counts', () => {
    const base = validDefinition();
    expect(strategyCategory({ ...base, exit: { ...base.exit, orders: [put('x')] } })).toBe(
      'options',
    );
    expect(
      strategyCategory({
        ...base,
        groups: [
          {
            id: 'g',
            name: 'Group',
            entry: { ...base.entry, orders: [put('gp')] },
            exit: base.exit,
          },
        ],
      } as unknown as StrategyDefinition),
    ).toBe('options');
  });
  it('an options-only exit rule counts on its own', () => {
    const base = validDefinition();
    expect(
      strategyCategory({
        ...base,
        exit: { ...base.exit, rules: [{ kind: 'optionRoll', id: 'r', days: 1 }] },
      } as StrategyDefinition),
    ).toBe('options');
  });
  it('adding one options leg flips it to Options; removing it flips it back (T2)', () => {
    const plain = validDefinition();
    const added = withEntry([...plain.entry.orders, put('p')], plain);
    expect(strategyCategory(plain)).toBe('stock_etf');
    expect(strategyCategory(added)).toBe('options');
    const removed = withEntry(
      added.entry.orders.filter((o) => o.id !== 'p'),
      added,
    );
    expect(strategyCategory(removed)).toBe('stock_etf');
  });
});

describe('strategy universe in words (N790)', () => {
  const group = (universe: unknown): StrategyDefinition =>
    ({ ...validDefinition(), trade: { kind: 'group', universe } }) as unknown as StrategyDefinition;

  it('names a built-in group as its members', () => {
    expect(strategyUniverse(group({ type: 'builtin', id: 'sp500' }))).toBe('S&P 500 members');
    expect(strategyUniverse(group({ type: 'builtin', id: 'ndx' }))).toBe('Nasdaq 100 members');
  });

  it('counts an own list', () => {
    const ids = ['a', 'b', 'c'].map((c) => `00000000-0000-4000-8000-00000000000${c}`);
    expect(strategyUniverse(group({ type: 'list', instrumentIds: ids }))).toBe(
      'Own list of 3 stocks',
    );
    expect(strategyUniverse(group({ type: 'list', instrumentIds: [ids[0]] }))).toBe(
      'Own list of 1 stock',
    );
  });

  it('is null for named assets and state machines', () => {
    expect(strategyUniverse(validDefinition())).toBeNull();
    expect(strategyUniverse(workedExample() as never)).toBeNull();
  });
});
