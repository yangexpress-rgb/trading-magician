import type { Bar } from '@tm/domain';
import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { BracketBook, averageEntry } from './book';
import { BracketLedger, bracketCosts, LedgerError } from './ledger';

const d = (v: Decimal.Value) => new Decimal(v);
const S1 = bracketCosts({ commissionPerShare: '0', commissionMin: '0', slippageBps: '5' });
const T0 = Date.parse('2024-03-04T15:00:00Z'); // 10:00 New York: the confirmation close
const HOUR = 3_600_000;
/** An hourly bar starting `n` hours after the confirmation close. */
const bar = (n: number, o: number, h: number, l: number, c: number, volume = 100_000): Bar => ({
  start: new Date(T0 + n * HOUR).toISOString(),
  end: new Date(T0 + (n + 1) * HOUR).toISOString(),
  open: d(o),
  high: d(h),
  low: d(l),
  close: d(c),
  volume: d(volume),
});
/** A book with 100,000 cash, a 10% volume cap and one entry: S 46, U 50. */
function book(shares = 100, maxVolumePct = '10') {
  const ledger = new BracketLedger(100_000, S1);
  const b = new BracketBook(ledger, d(maxVolumePct));
  b.place({
    id: 'e1',
    instrumentId: 'A',
    stop: d(46),
    maxEntry: d(50),
    shares: d(shares),
    placedAt: T0,
  });
  return { b, ledger };
}
/** Runs one bar through the entry steps in the section 3 order. */
function run(b: BracketBook, x: Bar) {
  const open = b.entryAtOpen('A', x);
  const intrabar = b.entryIntrabar('A', x);
  b.endOfBar('A', x);
  return { open, intrabar };
}

describe('entry lifecycle (N1005, section 1)', () => {
  it('A1: next bar opens below U: fills at the open, with no slippage', () => {
    const { b, ledger } = book();
    const r = run(b, bar(0, 49.5, 51, 49, 50));
    expect(r.open).toMatchObject({ price: d('49.5'), shares: d(100), at: 'open' });
    expect(r.intrabar).toBeUndefined();
    expect(b.ended[0]).toMatchObject({ status: 'filled' });
    expect(ledger.totalCash.toString()).toBe('95050');
    expect(ledger.reservedCash.toString()).toBe('0');
  });

  it('A2: next bar opens above U and trades down to it: fills at U', () => {
    const { b } = book();
    const r = run(b, bar(0, 51, 52, 49.8, 51));
    expect(r.open).toBeUndefined();
    expect(r.intrabar).toMatchObject({ price: d(50), at: 'intrabar' });
    expect(b.positions.get('A')).toMatchObject({ shares: d(100), firstAt: 'intrabar' });
  });

  it('never fills above U', () => {
    const { b } = book();
    const r = run(b, bar(0, 50.01, 52, 50.01, 51));
    expect(r.open ?? r.intrabar).toBeUndefined();
    for (const f of b.fills) expect(f.price.lte(50)).toBe(true);
  });

  it('A3 (D1): U not reached on the next bar: canceled at its end, never carried', () => {
    const { b, ledger } = book();
    run(b, bar(0, 52, 53, 51, 52));
    expect(b.ended[0]).toMatchObject({ status: 'expired', filled: d(0) });
    expect(ledger.reservedCash.toString()).toBe('0');
    // A later bar that would fill it finds nothing working.
    expect(run(b, bar(1, 48, 49, 47, 48)).open).toBeUndefined();
    expect(b.positions.size).toBe(0);
  });

  it('A4, D5 (D2, requirement 3): the pool fills 40 of 100; 40 held, 60 reserved until the bar ends, then canceled', () => {
    const { b, ledger } = book(100);
    const x = bar(0, 49.5, 51, 49, 50, 400); // 10% of 400 = 40
    expect(b.entryAtOpen('A', x)).toMatchObject({ shares: d(40) });
    expect(ledger.reservation('e1').toString()).toBe('3001.5'); // 60 × 50 × 1.0005
    b.entryIntrabar('A', x);
    b.endOfBar('A', x);
    expect(b.ended[0]).toMatchObject({ status: 'partial', filled: d(40) });
    expect(ledger.reservedCash.toString()).toBe('0');
    expect(b.positions.get('A')?.shares.toString()).toBe('40');
  });

  it('A5 (D2): 2 of 9 filled keep the position (3a-5 gives it protection and the scheduled exit, no profit-take)', () => {
    const { b } = book(9);
    run(b, bar(0, 49.5, 51, 49, 50, 20)); // pool 2
    expect(b.positions.get('A')?.shares.toString()).toBe('2');
    expect(b.ended[0]?.status).toBe('partial');
  });

  it('L3: an empty pool on the only eligible bar: the entry expires unfilled', () => {
    const { b, ledger } = book();
    run(b, bar(0, 49.5, 51, 49, 50, 9)); // 10% of 9 rounds down to 0
    expect(b.ended[0]).toMatchObject({ status: 'expired', filled: d(0) });
    expect(b.fills).toHaveLength(0);
    expect(ledger.reservedCash.toString()).toBe('0');
  });

  it('C: the pool is one per stock per bar, shared by every fill on it', () => {
    const { b } = book(100);
    const x = bar(0, 49.5, 51, 49, 50, 500); // pool 50
    b.entryAtOpen('A', x);
    expect(b.poolLeft('A', x).toString()).toBe('0');
    expect(b.takePool('A', x, d(10)).toString()).toBe('0'); // a later exit on the bar gets nothing
  });

  it('H1: the entry’s only eligible bar is missing: it expires (no_bar)', () => {
    const { b, ledger } = book();
    b.missingBar('A', T0);
    expect(b.ended[0]).toMatchObject({ status: 'no_bar' });
    expect(ledger.reservedCash.toString()).toBe('0');
    expect(run(b, bar(1, 48, 49, 47, 48)).open).toBeUndefined();
  });

  it('A8: the stock leaves the group before the fill: canceled, reservation released', () => {
    const { b, ledger } = book();
    b.cancelEntry('A', 'left_group');
    expect(b.ended[0]).toMatchObject({ status: 'left_group' });
    expect(ledger.availableCash.toString()).toBe('100000');
  });

  it('B6 (requirement 4): protection closes the 40 held while 60 still work: the 60 are canceled at once', () => {
    const { b, ledger } = book(100);
    const x = bar(0, 49.5, 51, 45, 50, 400);
    b.entryAtOpen('A', x);
    b.cancelEntry('A', 'closed_by_protection');
    expect(b.ended[0]).toMatchObject({ status: 'closed_by_protection', filled: d(40) });
    expect(ledger.reservedCash.toString()).toBe('0');
  });

  it('one entry per stock: a second confirmation while one works or the stock is held places nothing', () => {
    const { b } = book();
    expect(b.canEnter('A')).toBe(false);
    expect(() =>
      b.place({
        id: 'e2',
        instrumentId: 'A',
        stop: d(46),
        maxEntry: d(50),
        shares: d(10),
        placedAt: T0,
      }),
    ).toThrow(LedgerError);
    run(b, bar(0, 49.5, 51, 49, 50));
    expect(b.canEnter('A')).toBe(false); // held
    expect(b.canEnter('B')).toBe(true);
  });

  it('E3: the average entry comes from every part filled', () => {
    const ledger = new BracketLedger(100_000, S1);
    const b = new BracketBook(ledger, d(100));
    b.place({
      id: 'e1',
      instrumentId: 'A',
      stop: d(46),
      maxEntry: d(50),
      shares: d(100),
      placedAt: T0,
    });
    b.entryAtOpen('A', bar(0, 49, 51, 48, 50, 60)); // 60 at 49
    const p = b.positions.get('A')!;
    // A second part at a different price, as if a later fill (averaging is what is checked).
    p.bought = p.bought.plus(40);
    p.cost = p.cost.plus(d(40).times(50));
    expect(averageEntry(p).toString()).toBe('49.4');
  });
});
