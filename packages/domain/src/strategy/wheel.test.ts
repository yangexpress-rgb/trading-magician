import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { resolveContract, type ContractListEntry } from '../options/resolver';
import { context, PAPER_ACCOUNT, STOCK_A } from './test-fixtures';
import { validateStrategy } from './validate';
import {
  newWheelDefinition,
  nextWheelDecision,
  planWheel,
  wheelCapitalWarning,
  wheelCash,
  wheelDecisionDue,
  wheelFactsLine,
  wheelLegs,
  wheelRiskLimits,
  wheelRollDue,
  wheelStrikeFloor,
  WHEEL_DEFAULTS,
} from './wheel';

/**
 * The Wheel's planner and rules (brief v0.5 §§4–5, §8 F1–F9 as corrected by
 * O274; N402 to N405, ADR 0126). SPY, put Δ0.50 30/28, call 2% OTM 30/28,
 * cost floor ON unless a test says otherwise; fees 0, fills at the stated
 * premium. The worker suite plays the same fixtures through paper passes.
 */

const plan = (over: Partial<Parameters<typeof planWheel>[0]>) =>
  planWheel({
    units: 1,
    sharesHeld: 0,
    shortCallsOpen: 0,
    shortPutsOpen: 0,
    cashAvailable: 75_000,
    putStrike: 730,
    ...over,
  });

describe('the planner (§5)', () => {
  it('F1: holding cash, U=1, $75,000: sells 1 put at 730 and no call', () => {
    expect(plan({})).toMatchObject({ lotsHeld: 0, calls: 0, putCapacity: 1, puts: 1, why: [] });
  });
  it('F1: after the put expires worthless, cash is $76,200 and the next decision sells a put again', () => {
    const cash = wheelCash({ startingCapital: 75_000, bookCash: 1_200, openShortPuts: [] });
    expect(cash.toFixed(2)).toBe('76200.00');
    expect(plan({ cashAvailable: cash })).toMatchObject({ calls: 0, puts: 1 });
  });
  it('while the put is open, nothing more is sold: its collateral is pledged (G3)', () => {
    const cash = wheelCash({
      startingCapital: 75_000,
      bookCash: 1_200,
      openShortPuts: [{ strike: 730, contracts: 1 }],
    });
    expect(cash.toFixed(2)).toBe('3200.00');
    expect(plan({ shortPutsOpen: 1, cashAvailable: cash })).toMatchObject({
      putCapacity: 0,
      puts: 0,
      calls: 0,
    });
  });
  it('F2: assigned at 730, cash is $3,200 and the next decision sells 1 call, no put', () => {
    const cash = wheelCash({
      startingCapital: 75_000,
      bookCash: 1_200 - 73_000,
      openShortPuts: [],
    });
    expect(cash.toFixed(2)).toBe('3200.00');
    expect(plan({ sharesHeld: 100, cashAvailable: cash })).toMatchObject({
      lotsHeld: 1,
      calls: 1,
      putCapacity: 0,
      puts: 0,
    });
  });
  it('F2: the open call earmarks the shares: no second call on the same 100', () => {
    expect(plan({ sharesHeld: 100, shortCallsOpen: 1, cashAvailable: 3_200 })).toMatchObject({
      calls: 0,
      puts: 0,
    });
  });
  it('F3: called away, the run is back in cash and sells a put', () => {
    // 75,000 + 1,200 put premium − 73,000 + call premium 900 + 73,000 at the 730 call.
    const cash = wheelCash({ startingCapital: 75_000, bookCash: 2_100, openShortPuts: [] });
    expect(plan({ cashAvailable: cash })).toMatchObject({ lotsHeld: 0, calls: 0, puts: 1 });
  });
  it('F4: U=2, one put assigned at 730 and one at 720 expired: 1 call and 1 put in the same decision', () => {
    // $150,000 + two premiums of $1,200 − 73,000 for the assigned shares.
    const cash = wheelCash({
      startingCapital: 150_000,
      bookCash: 2_400 - 73_000,
      openShortPuts: [],
    });
    expect(cash.toFixed(2)).toBe('79400.00');
    expect(plan({ units: 2, sharesHeld: 100, cashAvailable: cash })).toMatchObject({
      lotsHeld: 1,
      calls: 1,
      putCapacity: 1,
      puts: 1,
      cashLimited: false,
    });
  });
  it('F5: U=2, $100,000: capacity 2 but cash covers 1, so 1 put and a Why line', () => {
    const p = plan({ units: 2, cashAvailable: 100_000 });
    expect(p).toMatchObject({ putCapacity: 2, puts: 1, cashLimited: true });
    expect(p.why).toEqual([
      'Sold 1 put of the 2 units free: cash available of $100,000.00 covers 1 at strike 730 ($73,000.00 each)',
    ]);
  });
  it('F5 second step: with that put open, cash net of its $73,000 is $28,200, so no put', () => {
    const cash = wheelCash({
      startingCapital: 100_000,
      bookCash: 1_200,
      openShortPuts: [{ strike: 730, contracts: 1 }],
    });
    expect(cash.toFixed(2)).toBe('28200.00');
    const p = plan({ units: 2, shortPutsOpen: 1, cashAvailable: cash });
    expect(p).toMatchObject({ putCapacity: 1, puts: 0, cashLimited: true });
    expect(p.why[0]).toBe(
      "No put was sold: cash available of $28,200.00 doesn't cover a put at strike 730 ($73,000.00 each)",
    );
  });
  it('working orders hold their cash too', () => {
    const cash = wheelCash({
      startingCapital: 75_000,
      bookCash: 0,
      openShortPuts: [],
      workingCash: 10_000,
    });
    expect(plan({ cashAvailable: cash }).puts).toBe(0);
  });
  it('never sells a call beyond lots held, nor a put beyond capacity or cash (A4, random books)', () => {
    let seed = 7;
    const rnd = (n: number) => {
      seed = (seed * 16807) % 2147483647;
      return seed % n;
    };
    for (let i = 0; i < 2000; i += 1) {
      const units = 1 + rnd(5);
      const lots = rnd(units + 1);
      const shares = lots * 100 + rnd(100);
      const shortCalls = rnd(lots + 2);
      const shortPuts = rnd(units + 1);
      const strike = 50 + rnd(800);
      const cash = rnd(500_000) - 50_000;
      const p = plan({
        units,
        sharesHeld: shares,
        shortCallsOpen: shortCalls,
        shortPutsOpen: shortPuts,
        cashAvailable: cash,
        putStrike: strike,
      });
      expect(p.calls + shortCalls).toBeLessThanOrEqual(Math.max(lots, shortCalls));
      expect(p.calls).toBeGreaterThanOrEqual(0);
      expect(p.puts).toBeLessThanOrEqual(Math.max(0, units - lots - shortPuts));
      expect(p.puts * strike * 100).toBeLessThanOrEqual(Math.max(cash, 0));
    }
  });
  it('says the facts, not a mode (§5.6)', () => {
    expect(
      wheelFactsLine({
        symbol: 'SPY',
        sharesHeld: 100,
        shortCallsOpen: 1,
        shortPutsOpen: 0,
        cashAvailable: 1_970,
      }),
    ).toBe('100 SPY held · 1 call open · $1,970.00 cash');
  });
});

describe('the cost floor (§4, §9.1, G8)', () => {
  const list: ContractListEntry[] = [700, 705, 710, 715, 720, 725, 730, 735, 740, 745].map((k) => ({
    symbol: `SPY261231C00${k}000`,
    expiry: '2026-12-31',
    right: 'call',
    strike: String(k),
    multiplier: '100',
    standard: true,
  }));
  const resolve = (floor?: Decimal) =>
    resolveContract({
      spec: WHEEL_DEFAULTS.call,
      underlying: 'SPY',
      underlyingPrice: 700,
      decisionDate: '2026-12-01',
      list,
      strikeFloor: floor,
    });
  it('F2: rule strike 2% over $700 is 714 (listed 715); the floor at basis 730 sells the 730', () => {
    const floor = wheelStrikeFloor({ costFloor: true, sharesHeld: 100, shareCost: 73_000 });
    expect(floor?.toString()).toBe('730');
    const r = resolve(floor);
    expect(r.ok && r.contract.strike).toBe('730');
    expect(r.ok && r.ruleStrike).toBe('715');
  });
  it('F3 floor off: the rule strike stands, below the basis', () => {
    const floor = wheelStrikeFloor({ costFloor: false, sharesHeld: 100, shareCost: 73_000 });
    expect(floor).toBeUndefined();
    const r = resolve(floor);
    expect(r.ok && r.contract.strike).toBe('715');
  });
  it('F3 share leg: called away at 730 is $0; floor off at 714 is −$1,600', () => {
    const leg = (strike: number) => new Decimal(strike).minus(730).times(100).toNumber();
    expect(leg(730)).toBe(0);
    expect(leg(714)).toBe(-1600);
  });
  it('the floor above every listed strike sells no call and says why', () => {
    const r = resolve(new Decimal(800));
    expect(r.ok).toBe(false);
    expect(!r.ok && r.message).toContain("at or above the shares' cost of 800.00");
  });
  it('a floor below the rule strike changes nothing', () => {
    const r = resolve(new Decimal(600));
    expect(r.ok && r.contract.strike).toBe('715');
    expect(r.ok && r.ruleStrike).toBeUndefined();
  });
});

describe('when a Wheel decides (G2)', () => {
  // Tue 2026-12-01: the session opens 14:30Z (09:30 New York).
  const at = (iso: string) => Date.parse(iso);
  it('after the first 30-minute bar, once a day', () => {
    expect(wheelDecisionDue(undefined, at('2026-12-01T14:45:00Z'), undefined)).toBeUndefined();
    expect(wheelDecisionDue(undefined, at('2026-12-01T15:00:00Z'), undefined)).toBe('2026-12-01');
    expect(wheelDecisionDue(undefined, at('2026-12-01T19:00:00Z'), undefined)).toBe('2026-12-01');
    expect(wheelDecisionDue(undefined, at('2026-12-01T19:00:00Z'), '2026-12-01')).toBeUndefined();
  });
  it('never outside the regular session or on a holiday', () => {
    expect(wheelDecisionDue(undefined, at('2026-12-01T21:30:00Z'), undefined)).toBeUndefined();
    expect(wheelDecisionDue(undefined, at('2026-12-25T16:00:00Z'), undefined)).toBeUndefined();
  });
});

describe('rolls (C2, O270, F9)', () => {
  const put = { right: 'put' as const, strike: 730, expiry: '2026-12-18' };
  it('the default form has no roll, so nothing rolls', () => {
    const def = newWheelDefinition({ underlyingId: STOCK_A, accountId: PAPER_ACCOUNT });
    expect(def.exit.rules ?? []).toEqual([]);
    expect(
      wheelRollDue({ days: undefined, contract: put, underlyingPrice: 760, today: '2026-12-17' }),
    ).toBe(false);
  });
  it('with a roll set, an in-the-money put the day before expiry is not rolled', () => {
    expect(
      wheelRollDue({ days: 1, contract: put, underlyingPrice: 700, today: '2026-12-17' }),
    ).toBe(false);
  });
  it('an out-of-the-money one is', () => {
    expect(
      wheelRollDue({ days: 1, contract: put, underlyingPrice: 760, today: '2026-12-17' }),
    ).toBe(true);
    expect(
      wheelRollDue({ days: 1, contract: put, underlyingPrice: 760, today: '2026-12-15' }),
    ).toBe(false);
  });
});

describe('the Wheel form (N403, A2, A6)', () => {
  const ctx = context({ optionsTradingEnabled: true });
  const draft = () =>
    newWheelDefinition({ underlyingId: STOCK_A, accountId: PAPER_ACCOUNT, price: 730 });
  it('A2/A6: a new Wheel with S00074-ED’s call spec saves with no uncovered-call problem', () => {
    const def = draft();
    expect(wheelLegs(def).call?.option).toEqual(WHEEL_DEFAULTS.call);
    const r = validateStrategy(def, ctx);
    expect([...r.errors, ...r.warnings]).toEqual([]);
  });
  it('the same two legs without the Wheel are refused as an uncovered call', () => {
    const { process: _w, ...plain } = draft();
    void _w;
    const r = validateStrategy(plain, ctx);
    expect(r.errors.map((e) => e.code)).toContain('options_naked_call');
  });
  it('G7: no daily loss limit, no trailing stop, limits sized for one unit', () => {
    const def = draft();
    expect(def.risk.dailyLossLimit).toBeUndefined();
    expect(def.risk.trailingStopPct).toBeUndefined();
    expect(def.risk.maxOrderNotional).toBe('81000');
    expect(def.risk.maxStrategyExposure).toBe('81000');
    // O281: 10% headroom, so a put struck a little above today's price is not refused.
    expect(wheelRiskLimits(2, '731.40')).toBe('161000');
  });
  it('checks both specs, one underlying, no Exit legs, no trailing stop', () => {
    const def = draft();
    const noCall = { ...def, entry: { ...def.entry, orders: def.entry.orders.slice(0, 1) } };
    expect(validateStrategy(noCall, ctx).errors.map((e) => e.code)).toContain('process_block_leg');
    const trail = { ...def, risk: { ...def.risk, trailingStopPct: '5' } };
    expect(validateStrategy(trail, ctx).errors.map((e) => e.code)).toContain('wheel_trailing_stop');
    const daily = {
      ...def,
      entry: { ...def.entry, schedule: { which: 'every', bar: '1d', days: 'daily' } },
    };
    expect(validateStrategy(daily as typeof def, ctx).errors.map((e) => e.code)).toContain(
      'wheel_schedule',
    );
  });
  it('A2: the capital warning when U × strike estimate exceeds the starting capital', () => {
    expect(
      wheelCapitalWarning({
        units: 1,
        strikeEstimate: 730,
        startingCapital: 10_000,
        symbol: 'SPY',
      }),
    ).toBe(
      'One assignment of SPY needs about $73,000.00 of cash; this run starts with $10,000.00, so puts are sold only as far as the cash covers',
    );
    expect(
      wheelCapitalWarning({
        units: 1,
        strikeEstimate: 730,
        startingCapital: 75_000,
        symbol: 'SPY',
      }),
    ).toBeUndefined();
  });
});

describe('nextWheelDecision (N649)', () => {
  it('is today at the decision bar before it, the next trading day once decided', () => {
    // Mon Dec 7 2026, 9:00 AM New York (14:00Z): first 30-minute bar ends 10:00 AM.
    const monMorning = Date.parse('2026-12-07T14:00:00Z');
    expect(nextWheelDecision(undefined, monMorning, undefined)).toBe('2026-12-07T15:00:00.000Z');
    // Decided Monday: Tuesday 10:00 AM.
    const monNoon = Date.parse('2026-12-07T17:00:00Z');
    expect(nextWheelDecision(undefined, monNoon, '2026-12-07')).toBe('2026-12-08T15:00:00.000Z');
    // A retry waiting today comes first.
    expect(
      nextWheelDecision(undefined, monNoon, undefined, {
        day: '2026-12-07',
        at: '2026-12-07T17:30:00Z',
      }),
    ).toBe('2026-12-07T17:30:00.000Z');
  });
});
