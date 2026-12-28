import { addDays, type Bar, type ContractListEntry, type PlannedOrder } from '@tm/domain';
import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import {
  pickContract,
  SKIP_NO_OPEN_INTEREST_ASSUMPTION,
  skipNoOpenInterestAssumptions,
  type OptionsBacktestData,
} from './options';

/**
 * N931: a back test skips an expiry with no open interest yet as "none of its
 * contracts of the leg's right traded on any day before the decision day",
 * read point in time from the contracts' own bars (S00108, Dec 28 2026).
 */
const DAY = '2024-03-15';
const NEW = addDays(DAY, 14); // listed today: its first trade is on the decision day
const OLD = addDays(DAY, 18); // trading for a week already

const bar = (date: string): Bar => ({
  start: `${date}T14:30:00.000Z`,
  end: `${date}T21:00:00.000Z`,
  open: new Decimal(1),
  high: new Decimal(1),
  low: new Decimal(1),
  close: new Decimal(1),
  volume: new Decimal(10),
});
const contract = (expiry: string, strike: string): ContractListEntry => ({
  symbol: `ZZZ${expiry.replaceAll('-', '').slice(2)}C${strike}`,
  expiry,
  right: 'call',
  strike,
  multiplier: '100',
  standard: true,
});
const list = [
  contract(NEW, '100'),
  contract(NEW, '105'),
  contract(OLD, '100'),
  contract(OLD, '105'),
];
const order = (skip: boolean) =>
  ({
    id: 'leg',
    instrumentId: 'U',
    option: {
      right: 'call',
      strikeRule: { type: 'atm' },
      expiryRule: { targetDte: 14, minDte: 12, ...(skip ? { skipNoOpenInterest: true } : {}) },
    },
  }) as unknown as PlannedOrder;
const data = (loaded: boolean): OptionsBacktestData => ({
  contracts: new Map([['U', list]]),
  bars: new Map(
    list
      .filter((c) => loaded || c.expiry === OLD)
      .map((c) => [c.symbol, [bar(c.expiry === NEW ? DAY : addDays(DAY, -7))]]),
  ),
  slippagePct: new Decimal(0),
});
const underlying = { symbol: 'ZZZ', price: new Decimal(100) };

describe('skipping an expiry with no open interest in a back test', () => {
  it("asks for the nearer expiry's bars before it can tell", () => {
    const r = pickContract(data(false), order(true), underlying, DAY);
    expect(r).toMatchObject({ ok: false, code: 'option_bars_needed' });
    if (!r.ok && r.code === 'option_bars_needed')
      expect([r.symbol, ...(r.more ?? [])].sort()).toEqual(
        list
          .filter((c) => c.expiry === NEW)
          .map((c) => c.symbol)
          .sort(),
      );
  });
  it('passes over an expiry whose first trade is on the decision day', () => {
    const r = pickContract(data(true), order(true), underlying, DAY);
    expect(r).toMatchObject({ ok: true, contract: { expiry: OLD, strike: '100' } });
  });
  it('keeps the plain rule when the setting is off', () => {
    const r = pickContract(data(true), order(false), underlying, DAY);
    expect(r).toMatchObject({ ok: true, contract: { expiry: NEW, strike: '100' } });
  });
  it('says so under Assumptions only when a leg asks for it', () => {
    expect(skipNoOpenInterestAssumptions({ entry: { orders: [order(true)] } })).toEqual([
      SKIP_NO_OPEN_INTEREST_ASSUMPTION,
    ]);
    expect(skipNoOpenInterestAssumptions({ entry: { orders: [order(false)] } })).toEqual([]);
  });
});
