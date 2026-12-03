import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { sizeOrder } from '../execution/sizing';
import {
  bindCapital,
  capitalChangePreview,
  capitalOf,
  initialCapitalProblem,
  limitAtDefault,
  withCapital,
  withMachineCapital,
} from './capital';
import { createDefinition } from './defaults';
import { strategyDefinitionSchema, type PlannedOrder, type StrategyDefinition } from './schema';
import { QUANTITY_LABELS } from './text';
import { context, order, validDefinition } from './test-fixtures';
import { validateStrategy } from './validate';

const INSTRUMENT = '11111111-1111-4111-8111-111111111111';
const ACCOUNT = '33333333-3333-4333-8333-333333333333';

const leg = (
  id: string,
  quantity: Omit<PlannedOrder['quantity'], 'rounding'> & { rounding?: 'down' },
): PlannedOrder =>
  ({
    id,
    legLabel: id,
    instrumentId: INSTRUMENT,
    accountId: ACCOUNT,
    side: 'buy',
    quantity,
    orderType: 'market',
  }) as PlannedOrder;

function withLegs(...orders: PlannedOrder[]): StrategyDefinition {
  const def = createDefinition();
  return strategyDefinitionSchema.parse({ ...def, entry: { ...def.entry, orders } });
}

/** Initial capital in the strategy definition (brief v0.2, N527–N531, ADR 0148). */
describe('initial capital (ADR 0148)', () => {
  it('reads as $10,000 when absent, so saved definitions parse and hash unchanged', () => {
    const def = createDefinition();
    expect(def.initialCapital).toBeUndefined();
    expect(capitalOf(def)).toBe('10000');
    expect(strategyDefinitionSchema.parse(def)).toEqual(def);
  });

  it('accepts $100 to $100,000,000 in dollars and cents', () => {
    expect(initialCapitalProblem('10000')).toBeNull();
    expect(initialCapitalProblem('25,000.50')).toBeNull();
    expect(initialCapitalProblem('99')).toBe('Enter at least $100');
    expect(initialCapitalProblem('100000001')).toBe('Enter at most $100,000,000');
    expect(initialCapitalProblem('12.345')).toMatch(/Enter an amount/);
    expect(() =>
      strategyDefinitionSchema.parse({ ...createDefinition(), initialCapital: '50' }),
    ).toThrow();
  });

  it('labels the leg mode apart from % of equity (§3.2)', () => {
    expect(QUANTITY_LABELS.pct_capital).toBe('% of initial capital');
    expect(QUANTITY_LABELS.pct_equity).not.toBe(QUANTITY_LABELS.pct_capital);
  });

  // Check 1: a 25% leg on $10,000 targets $2,500 and sizes from the fill price.
  it('binds a 25% leg on $10,000 to a $2,500 notional leg (check 1)', () => {
    const def = withLegs(leg('a', { type: 'pct_capital', value: '25', rounding: 'down' }));
    const bound = bindCapital(def, capitalOf(def));
    expect(bound.entry.orders[0]?.quantity).toEqual({
      type: 'notional',
      value: '2500',
      rounding: 'down',
    });
    // The stored rules keep the percentage.
    expect(def.entry.orders[0]?.quantity.type).toBe('pct_capital');
    // It does not compound with equity: the run's equity plays no part.
    const sized = sizeOrder({
      order: { side: 'buy', quantity: { type: 'pct_capital', value: '25', rounding: 'down' } },
      referencePrice: new Decimal('101.37'),
      equity: new Decimal('40000'),
      capital: new Decimal('10000'),
      position: new Decimal(0),
      lotSize: new Decimal(1),
    });
    expect(sized.ok && sized.quantity.toString()).toBe('24');
    expect(new Decimal(24).times('101.37').lte(2500)).toBe(true);
  });

  it('leaves dollar, quantity and % of equity legs alone when binding', () => {
    const def = withLegs(
      leg('d', { type: 'notional', value: '3000' }),
      leg('u', { type: 'units', value: '5' }),
      leg('e', { type: 'pct_equity', value: '20' }),
    );
    expect(bindCapital(def, '25000')).toBe(def);
  });

  // Check 3: limits at their defaults follow; a limit the person set stays.
  it('rescales limits at their defaults and pins user-set ones (check 3)', () => {
    const def = withLegs(leg('a', { type: 'pct_capital', value: '25', rounding: 'down' }));
    expect(def.risk.maxOrderNotional).toBe('10000');
    expect(def.risk.maxStrategyExposure).toBe('25000');
    const at25 = withCapital(def, '25000');
    expect(at25.initialCapital).toBe('25000');
    expect(at25.risk.maxOrderNotional).toBe('25000');
    expect(at25.risk.maxStrategyExposure).toBe('62500');

    const pinned = {
      ...def,
      risk: { ...def.risk, maxOrderNotional: '5000', maxOrderNotionalSet: true as const },
    };
    const pinnedAt25 = withCapital(pinned, '25000');
    expect(pinnedAt25.risk.maxOrderNotional).toBe('5000');
    expect(pinnedAt25.risk.maxStrategyExposure).toBe('62500');
    // A figure that isn't the default is pinned even without the flag.
    const odd = { ...def, risk: { ...def.risk, maxOrderNotional: '7000' } };
    expect(limitAtDefault(odd.risk, 'maxOrderNotional', '10000')).toBe(false);
    expect(withCapital(odd, '25000').risk.maxOrderNotional).toBe('7000');
  });

  // Check 5: the preview names the %-legs; other legs keep their sizes.
  it('previews a change to $20,000 (check 5)', () => {
    const def = withLegs(
      leg('pct', { type: 'pct_capital', value: '25', rounding: 'down' }),
      leg('usd', { type: 'notional', value: '3000' }),
      leg('eq', { type: 'pct_equity', value: '20' }),
    );
    const preview = capitalChangePreview(def, '20000');
    expect(preview.from).toBe('10000');
    expect(preview.to).toBe('20000');
    expect(preview.legs).toEqual([
      { id: 'pct', label: 'pct', pct: '25', from: '2500', to: '5000' },
    ]);
    expect(preview.limits).toEqual([
      { key: 'maxOrderNotional', from: '10000', to: '20000', pinned: false },
      { key: 'maxStrategyExposure', from: '25000', to: '50000', pinned: false },
    ]);
    const after = withCapital(def, '20000');
    expect(after.entry.orders.map((o) => o.quantity)).toEqual(
      def.entry.orders.map((o) => o.quantity),
    );
  });

  it('gives a state machine only the amount (§3.3)', () => {
    const machine = { form: 'machine', initialCapital: undefined } as never;
    expect(withMachineCapital(machine, '20,000')).toMatchObject({ initialCapital: '20000' });
  });

  it('checks a % of initial capital leg against 100% and the maximum order size', () => {
    const codes = (value: string, maxOrderNotional = '10000') => {
      const def = validDefinition();
      def.entry.orders = [
        order('buy', { quantity: { type: 'pct_capital', value, rounding: 'down' } }),
      ];
      def.risk.maxOrderNotional = maxOrderNotional;
      return validateStrategy(def, context()).errors.map((e) => e.code);
    };
    expect(codes('25')).not.toContain('exceeds_max_order_notional');
    expect(codes('150')).toContain('invalid_quantity');
    expect(codes('60', '5000')).toContain('exceeds_max_order_notional');
  });
});
