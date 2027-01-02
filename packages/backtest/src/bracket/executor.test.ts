import type { Bar } from '@tm/domain';
import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { BracketBook } from './book';
import { BracketExecutor } from './executor';
import { BracketLedger, LedgerError, bracketCosts } from './ledger';

const d = (v: Decimal.Value) => new Decimal(v);
const S1 = bracketCosts({ commissionPerShare: '0', commissionMin: '0', slippageBps: '5' });
const S4 = bracketCosts({ commissionPerShare: '0.0035', commissionMin: '0', slippageBps: '5' });
const T0 = Date.parse('2024-03-04T15:00:00Z');
const HOUR = 3_600_000;
const bar = (
  n: number,
  o: number,
  h: number,
  l: number,
  c: number,
  volume = 100_000,
  partsMissing?: number,
): Bar => ({
  start: new Date(T0 + n * HOUR).toISOString(),
  end: new Date(T0 + (n + 1) * HOUR).toISOString(),
  open: d(o),
  high: d(h),
  low: d(l),
  close: d(c),
  volume: d(volume),
  ...(partsMissing ? { partsMissing } : {}),
});

/** An executor with one entry placed: S 46, U 50, `shares` shares; a third at +2R when `scale`. */
function setup(o: { shares?: number; scale?: boolean; trail?: boolean; costs?: typeof S1 } = {}) {
  const costs = o.costs ?? S1;
  const ledger = new BracketLedger(100_000, costs);
  const book = new BracketBook(ledger, d(10));
  const ex = new BracketExecutor(book, {
    costs,
    maxVolumePct: d(10),
    minShares: 3,
    profitTake: o.scale === false ? undefined : { divisor: 3, atR: d(2) },
    trail: o.trail ?? o.scale !== false,
  });
  book.place({
    id: 'e1',
    instrumentId: 'A',
    stop: d(46),
    maxEntry: d(50),
    shares: d(o.shares ?? 300),
    placedAt: T0,
  });
  return { ledger, book, ex };
}
const sells = (book: BracketBook) =>
  book.fills
    .filter((f) => f.side === 'sell')
    .map((f) => [f.reason, f.shares.toString(), f.price.toString()]);

describe('protection and gaps (D3, section 2)', () => {
  it('B1: entry bar opens below S: fills at the open, stop at the open less 5 bps, R unavailable', () => {
    const { book, ex, ledger } = setup();
    ex.bar('A', bar(0, 45, 46, 44, 45));
    expect(book.fills[0]).toMatchObject({ side: 'buy', price: d(45), shares: d(300) });
    expect(sells(book)).toEqual([['protective_stop', '300', '44.9775']]);
    expect(ex.closed[0]?.riskPerShare).toBeUndefined(); // R₀ = 45 − 46 < 0
    expect(ledger.totalCash.toString()).toBe('99993.25'); // −13,500 + 13,493.25
  });

  it('B2: entry fills exactly at S: R₀ = 0, so R is unavailable and no profit-take', () => {
    const ledger = new BracketLedger(100_000, S1);
    const book = new BracketBook(ledger, d(10));
    const ex = new BracketExecutor(book, {
      costs: S1,
      maxVolumePct: d(10),
      minShares: 3,
      profitTake: { divisor: 3, atR: d(2) },
      trail: true,
    });
    book.place({
      id: 'e1',
      instrumentId: 'A',
      stop: d(50),
      maxEntry: d(50),
      shares: d(30),
      placedAt: T0,
    });
    ex.bar('A', bar(0, 50, 51, 50.5, 51)); // low 50.5 > ... opens at the stop, which is crossed
    expect(sells(book)).toEqual([['protective_stop', '30', '49.975']]);
    expect(ex.closed[0]?.riskPerShare).toBeUndefined();
  });

  it('B3: fill at U inside the bar with low ≤ S: stopped on that bar at S less slippage', () => {
    const { book, ex } = setup();
    ex.bar('A', bar(0, 51, 52, 45, 47));
    expect(book.fills[0]).toMatchObject({ price: d(50), at: 'intrabar' });
    expect(sells(book)).toEqual([['protective_stop', '300', '45.977']]);
    expect(ex.counts.intrabarEntryStop).toBe(1);
  });

  it('B4 (requirement 1): intrabar fill with high ≥ +2R on the same bar: no profit fill, target from the next bar', () => {
    const { book, ex } = setup();
    ex.bar('A', bar(0, 51, 60, 49.9, 55)); // fill at 50; R₀ 4; target 58
    expect(sells(book)).toEqual([]);
    expect(ex.counts.targetDeferred).toBe(1);
    expect(ex.exits.get('A')?.profitTake).toMatchObject({ target: d(58), shares: d(100) });
    ex.bar('A', bar(1, 57, 59, 56, 58));
    expect(sells(book)).toEqual([['profit_take', '100', '58']]);
  });

  it('B5: open fill, high ≥ target, low > stop: the profit-take may fill on that bar', () => {
    const { book, ex } = setup();
    ex.bar('A', bar(0, 49.5, 57, 49, 56)); // R₀ 3.5; target 56.5
    expect(sells(book)).toEqual([['profit_take', '100', '56.5']]);
  });

  it('B7 (F1): the stop works on every bar; nothing gates it', () => {
    const { book, ex } = setup();
    ex.bar('A', bar(0, 49.5, 50, 49, 49.5));
    ex.bar('A', bar(1, 49, 49.5, 45.5, 46));
    expect(sells(book)).toEqual([['protective_stop', '300', '45.977']]);
  });

  it('H2: a missing bar while the stop works: it fills at the next bar’s open when gapped', () => {
    const { book, ex } = setup();
    ex.bar('A', bar(0, 49.5, 50, 49, 49.5));
    ex.missingBar('A', T0 + HOUR);
    ex.bar('A', bar(2, 44, 45, 43, 44));
    expect(sells(book)).toEqual([['protective_stop', '300', '43.978']]);
  });
});

describe('order inside the bar (section 3)', () => {
  it('C1: a bar that touches the stop and the target: stop first, profit not filled, counted', () => {
    const { book, ex } = setup();
    ex.bar('A', bar(0, 49.5, 50, 49, 49.5));
    ex.bar('A', bar(1, 50, 57, 45, 50));
    expect(sells(book)).toEqual([['protective_stop', '300', '45.977']]);
    expect(ex.counts.intrabarCollision).toBe(1);
  });

  it('C2: a bar opening above the target: profit fills at the open, never below the limit', () => {
    const { book, ex } = setup();
    ex.bar('A', bar(0, 49.5, 50, 49, 49.5));
    ex.bar('A', bar(1, 58, 59, 57, 58));
    expect(sells(book)).toEqual([['profit_take', '100', '58']]);
    for (const f of book.fills.filter((x) => x.reason === 'profit_take'))
      expect(f.price.gte('56.5')).toBe(true);
  });

  it('C3 (requirement 2): a scheduled exit at the open; the bar then trades below S: no stop fill', () => {
    const { book, ex } = setup();
    ex.bar('A', bar(0, 49.5, 50, 49, 49.5));
    ex.liquidate('A', 'scheduled_exit', bar(0, 0, 0, 0, 0).end);
    ex.bar('A', bar(1, 48, 48, 40, 41));
    expect(sells(book)).toEqual([['scheduled_exit', '300', '47.976']]);
  });

  it('C4: a raised trail and the protective stop both touched: one close, no oversale', () => {
    const { book, ex } = setup();
    ex.bar('A', bar(0, 49.5, 57, 49, 56)); // a third at 56.5 fills; the trail may move
    ex.raiseStop('A', d(52));
    ex.bar('A', bar(1, 55, 55, 45, 46));
    expect(sells(book)).toEqual([
      ['profit_take', '100', '56.5'],
      ['trailing_stop', '200', '51.974'],
    ]);
    expect(book.sharesHeld('A').toString()).toBe('0');
  });
});

describe('profit-take and trail (D5, D6)', () => {
  it('F1: 300 filled, target touched: 100 sold once; the trail starts after all 100 fill', () => {
    const { book, ex } = setup();
    ex.bar('A', bar(0, 49.5, 50, 49, 49.5));
    ex.raiseStop('A', d(48)); // refused: the profit-take hasn't filled
    expect(ex.exits.get('A')?.pendingStop).toBeUndefined();
    ex.bar('A', bar(1, 56, 57, 55, 56));
    ex.bar('A', bar(2, 57, 60, 56, 59)); // no second profit-take
    expect(sells(book)).toEqual([['profit_take', '100', '56.5']]);
    expect(ex.exits.get('A')?.trailActive).toBe(true);
  });

  it('F2: the pool fills 60 of the 100: the trail waits; 40 keep working; the trail starts once they fill', () => {
    const { book, ex } = setup();
    ex.bar('A', bar(0, 49.5, 50, 49, 49.5));
    ex.bar('A', bar(1, 56, 57, 55, 56, 600)); // pool 60
    expect(ex.exits.get('A')?.trailActive).toBe(false);
    ex.raiseStop('A', d(50));
    expect(ex.exits.get('A')?.pendingStop).toBeUndefined();
    ex.bar('A', bar(2, 56, 57, 55, 56, 600));
    expect(sells(book)).toEqual([
      ['profit_take', '60', '56.5'],
      ['profit_take', '40', '56.5'],
    ]);
    expect(ex.exits.get('A')?.trailActive).toBe(true);
  });

  it('F3, F4: a trailing level applies from the next bar, rises only, never below S', () => {
    const { ex } = setup();
    ex.bar('A', bar(0, 49.5, 57, 49, 56));
    ex.raiseStop('A', d(51));
    expect(ex.exits.get('A')?.stop.toString()).toBe('46'); // not on the bar it was computed on
    ex.bar('A', bar(1, 56, 57, 55, 56));
    expect(ex.exits.get('A')?.stop.toString()).toBe('51');
    ex.raiseStop('A', d(50)); // lower: ignored
    ex.raiseStop('A', d(40));
    ex.bar('A', bar(2, 56, 57, 55, 56));
    expect(ex.exits.get('A')?.stop.toString()).toBe('51');
  });

  it('A5: fewer than 3 shares filled: protected, no profit-take', () => {
    const { ex } = setup({ shares: 9 });
    ex.bar('A', bar(0, 49.5, 50, 49, 49.5, 20)); // pool 2
    expect(ex.exits.get('A')).toMatchObject({ stop: d(46) });
    expect(ex.exits.get('A')?.profitTake).toBeUndefined();
  });

  it('T01–T03 settings: no profit-take, the trail never moves', () => {
    const { book, ex } = setup({ scale: false, trail: false });
    ex.bar('A', bar(0, 49.5, 60, 49, 59));
    ex.raiseStop('A', d(55));
    ex.bar('A', bar(1, 59, 60, 54, 55));
    expect(sells(book)).toEqual([]);
    expect(ex.exits.get('A')?.stop.toString()).toBe('46');
  });

  it('S4: 100 bought and sold in partial exits cost $0.70 in commission', () => {
    const { ledger, ex } = setup({ shares: 100, costs: S4 });
    ex.bar('A', bar(0, 49.5, 50, 49, 49.5)); // 100 in; 33 to take profit
    ex.bar('A', bar(1, 56, 57, 55, 56, 200)); // pool 20: 20 of the 33
    ex.bar('A', bar(2, 56, 57, 55, 56)); // the other 13; the trail may move
    ex.liquidate('A', 'scheduled_exit', bar(2, 0, 0, 0, 0).end);
    ex.bar('A', bar(3, 55, 55, 54, 54, 300)); // pool 30 of the 67
    ex.bar('A', bar(4, 54, 54, 53, 53)); // the last 37
    expect(ledger.sharesHeld('A').toString()).toBe('0');
    expect(ledger.commissions.toString()).toBe('0.7');
  });
});

describe('partial stops and the volume pool (clarifications B, C)', () => {
  it('K1, K2: the stop triggers and the pool fills 60 of 100; the 40 sell at the next open, even above the target', () => {
    const { book, ex } = setup({ shares: 100 });
    ex.bar('A', bar(0, 49.5, 50, 49, 49.5));
    ex.bar('A', bar(1, 47, 47, 45, 45.5, 600));
    ex.bar('A', bar(2, 60, 61, 59, 60)); // recovered above the 56.5 target
    expect(sells(book)).toEqual([
      ['protective_stop', '60', '45.977'],
      ['protective_stop', '40', '59.97'],
    ]);
    expect(ex.counts).toMatchObject({
      volumeCapCarry: 1,
      liquidationCarry: 1,
      liquidationCarryShares: 40,
    });
  });

  it('K3: after a trigger, a trail, a due scheduled exit and the liquidation: one order, no oversale', () => {
    const { book, ex } = setup({ shares: 100 });
    ex.bar('A', bar(0, 49.5, 50, 49, 49.5));
    ex.bar('A', bar(1, 47, 47, 45, 45.5, 600));
    ex.raiseStop('A', d(48)); // ignored while liquidating
    ex.liquidate('A', 'scheduled_exit', bar(1, 0, 0, 0, 0).end); // already liquidating: merged
    ex.bar('A', bar(2, 46, 47, 45, 46));
    expect(sells(book).map((s) => s[0])).toEqual(['protective_stop', 'protective_stop']);
    expect(book.sharesHeld('A').toString()).toBe('0');
  });

  it('L1: pool 100; entry fills 80; the stop triggers later that bar: it sells 20, 60 carried', () => {
    const { book, ex } = setup({ shares: 80 });
    ex.bar('A', bar(0, 51, 52, 45, 46, 1000)); // pool 100: 80 in at U, then the stop
    expect(sells(book)).toEqual([['protective_stop', '20', '45.977']]);
    expect(book.sharesHeld('A').toString()).toBe('60');
    ex.bar('A', bar(1, 46, 47, 45, 46));
    expect(book.sharesHeld('A').toString()).toBe('0');
  });

  it('L2: profit-take and stop on one bar with a small pool: the pool is used once, stop first', () => {
    const { book, ex } = setup();
    ex.bar('A', bar(0, 49.5, 50, 49, 49.5));
    ex.bar('A', bar(1, 50, 57, 45, 50, 500)); // pool 50
    expect(sells(book)).toEqual([['protective_stop', '50', '45.977']]);
    // The bar is finished: its pool is gone and can't be opened again.
    expect(book.poolsHeld).toBe(0);
    expect(() => book.poolLeft('A', bar(1, 50, 57, 45, 50, 500))).toThrow(LedgerError);
  });

  it('never reactivates the profit-take or trail after a liquidation was triggered', () => {
    const { ex } = setup();
    ex.bar('A', bar(0, 49.5, 50, 49, 49.5));
    ex.bar('A', bar(1, 47, 47, 45, 45.5, 600));
    expect(ex.exits.get('A')?.profitTake).toBeUndefined();
    ex.bar('A', bar(2, 60, 61, 59, 60, 600));
    expect(ex.exits.get('A')?.profitTake).toBeUndefined();
    expect(ex.exits.get('A')?.trailActive).toBe(false);
  });
});

describe('conflicting opening events (clarification E)', () => {
  it('N1a: scheduled exit due and the open gaps below the stop: the liquidation sells everything', () => {
    const { book, ex } = setup();
    ex.bar('A', bar(0, 49.5, 50, 49, 49.5));
    ex.liquidate('A', 'scheduled_exit', bar(0, 0, 0, 0, 0).end);
    ex.bar('A', bar(1, 44, 45, 43, 44));
    expect(sells(book)).toEqual([['scheduled_exit', '300', '43.978']]);
  });

  it('N1b: scheduled exit due and the open gaps above the target: sold at the open, no profit-take', () => {
    const { book, ex } = setup();
    ex.bar('A', bar(0, 49.5, 50, 49, 49.5));
    ex.liquidate('A', 'scheduled_exit', bar(0, 0, 0, 0, 0).end);
    ex.bar('A', bar(1, 60, 61, 59, 60));
    expect(sells(book)).toEqual([['scheduled_exit', '300', '59.97']]);
  });

  it('N2a: the same gap below the stop with a thin pool: the liquidation first, the rest from the next bar', () => {
    const { book, ex } = setup();
    ex.bar('A', bar(0, 49.5, 50, 49, 49.5));
    ex.liquidate('A', 'scheduled_exit', bar(0, 0, 0, 0, 0).end);
    ex.bar('A', bar(1, 44, 45, 43, 44, 1000)); // pool 100
    ex.bar('A', bar(2, 43, 44, 42, 43, 1000));
    ex.bar('A', bar(3, 42, 44, 41, 43, 1000));
    expect(sells(book)).toEqual([
      ['scheduled_exit', '100', '43.978'],
      ['scheduled_exit', '100', '42.9785'],
      ['scheduled_exit', '100', '41.979'],
    ]);
  });

  it('N2b: the gap above the target with a thin pool: liquidation at the open, no profit-take ever', () => {
    const { book, ex } = setup();
    ex.bar('A', bar(0, 49.5, 50, 49, 49.5));
    ex.liquidate('A', 'scheduled_exit', bar(0, 0, 0, 0, 0).end);
    ex.bar('A', bar(1, 60, 61, 59, 60, 1000));
    ex.bar('A', bar(2, 62, 63, 61, 62, 2000));
    expect(sells(book)).toEqual([
      ['scheduled_exit', '100', '59.97'],
      ['scheduled_exit', '200', '61.969'],
    ]);
  });
});

describe('missing or incomplete scheduled-exit bar (clarification D)', () => {
  it('M1: the due bar is missing: it fills at the next bar’s open, delay recorded', () => {
    const { book, ex } = setup();
    ex.bar('A', bar(0, 49.5, 50, 49, 49.5));
    ex.liquidate('A', 'scheduled_exit', bar(0, 0, 0, 0, 0).end);
    ex.missingBar('A', T0 + HOUR);
    ex.bar('A', bar(2, 50, 51, 49, 50));
    expect(sells(book)).toEqual([['scheduled_exit', '300', '49.975']]);
    expect(ex.counts.scheduledDelayed).toBe(1);
  });

  it('M2: the due bar has partsMissing: not filled there; the next complete bar', () => {
    const { book, ex } = setup();
    ex.bar('A', bar(0, 49.5, 50, 49, 49.5));
    ex.liquidate('A', 'scheduled_exit', bar(0, 0, 0, 0, 0).end);
    ex.bar('A', bar(1, 50, 51, 49, 50, 100_000, 1));
    expect(sells(book)).toEqual([]);
    ex.bar('A', bar(2, 51, 52, 50, 51));
    expect(sells(book)).toEqual([['scheduled_exit', '300', '50.9745']]);
    expect(ex.counts.scheduledDelayed).toBe(1);
  });

  it('M2: the stop still protects on the incomplete bar', () => {
    const { book, ex } = setup();
    ex.bar('A', bar(0, 49.5, 50, 49, 49.5));
    ex.liquidate('A', 'scheduled_exit', bar(0, 0, 0, 0, 0).end);
    ex.bar('A', bar(1, 47, 47, 45, 45, 100_000, 1));
    expect(sells(book)).toEqual([['protective_stop', '300', '45.977']]);
  });
});

describe('the ledger through it all (H3, H4, P3)', () => {
  it('H4: after the profit-take, the rest is protected and nothing is oversold', () => {
    const { book, ex, ledger } = setup();
    ex.bar('A', bar(0, 49.5, 57, 49, 56));
    expect(book.sharesHeld('A').toString()).toBe('200');
    ex.bar('A', bar(1, 50, 50, 45, 46));
    expect(sells(book)).toEqual([
      ['profit_take', '100', '56.5'],
      ['protective_stop', '200', '45.977'],
    ]);
    expect(ledger.totalCash.toString()).toBe(
      d(100_000)
        .minus(d(300).times('49.5'))
        .plus(d(100).times('56.5'))
        .plus(d(200).times('45.977'))
        .toString(),
    );
    ledger.check();
  });
});

describe('incomplete bars for held positions (PR 980 review)', () => {
  it('an entry expires on an incomplete bar, but a held position’s stop still works on one', () => {
    const { book, ex } = setup();
    ex.bar('A', { ...bar(0, 49.5, 50, 49, 49.5), partsMissing: 1 });
    expect(book.ended[0]?.status).toBe('incomplete_bar');
    expect(book.sharesHeld('A').toString()).toBe('0');

    const held = setup();
    held.ex.bar('A', bar(0, 49.5, 50, 49, 49.5)); // 300 in
    held.ex.bar('A', { ...bar(1, 47, 47, 45, 45.5), partsMissing: 1 });
    expect(sells(held.book)).toEqual([['protective_stop', '300', '45.977']]);
  });
});
