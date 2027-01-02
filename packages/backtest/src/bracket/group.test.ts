import { bracketProfile, regularSession, tradingDays, type Bar } from '@tm/domain';
import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { runBracket, type BracketRunInput, type BracketSignal } from './run';

/**
 * N1007 (ADR 0268), Phase 3b-3 (Yong, 2 Jan 2027, 14:51): several stocks in one bracket run share
 * one ledger. Every synthetic case checks the portfolio: cash, reservations, positions, costs.
 *
 * Bars: clock-hour bars per stock, flat at 50 (high 50.5, low 49.5) unless a case changes one.
 * A signal's frozen stop is 46, so U = 46 ÷ 0.92 = 50 and the entry fills at the next open (50).
 * Risk 0.5% of equity: 500 ÷ (50 − 46) = 125 shares planned at 100,000.
 */

const HOUR = 3_600_000;
const d = (v: Decimal.Value) => new Decimal(v);
type Ohlcv = [number, number, number, number, number?];

function bars(from: string, to: string, over: Record<string, Ohlcv | null> = {}): Bar[] {
  const out: Bar[] = [];
  for (const day of tradingDays(from, to)) {
    const s = regularSession(day)!;
    let t = Date.parse(s.open);
    const close = Date.parse(s.close);
    while (t < close) {
      const end = Math.min(close, Math.floor(t / HOUR) * HOUR + HOUR);
      const start = new Date(t).toISOString();
      const o = start in over ? over[start] : [50, 50.5, 49.5, 50];
      if (o) {
        const [op, h, l, c, v = 1_000_000] = o;
        out.push({
          start,
          end: new Date(end).toISOString(),
          open: d(op),
          high: d(h),
          low: d(l),
          close: d(c),
          volume: d(v),
        });
      }
      t = end;
    }
  }
  return out;
}

const AT = Date.parse('2024-03-04T15:00:00Z'); // close of 9:30–10:00, Mon 4 Mar
const NEXT = '2024-03-04T15:00:00.000Z'; // the 10:00–11:00 bar
/** Signals at the close `at`, in the order given (rank = position). */
const at =
  (when: number, ids: string[], stop = 46) =>
  (closeAt: number): BracketSignal[] =>
    closeAt === when
      ? ids.map((instrumentId, rank) => ({ instrumentId, stop: d(stop), rank }))
      : [];

function input(
  over: Partial<BracketRunInput> & { stocks?: Record<string, Bar[]> },
): BracketRunInput {
  const { stocks, ...rest } = over;
  return {
    bracket: bracketProfile('frozen_stop', 'S4'),
    initialCash: 100_000,
    maxVolumePct: 10,
    bars: new Map(
      Object.entries(
        stocks ?? { A: bars('2024-03-01', '2024-04-05'), B: bars('2024-03-01', '2024-04-05') },
      ),
    ),
    signals: at(AT, ['A', 'B']),
    ...rest,
  };
}

/** The ledger's own identities at the end of a run. */
function reconciles(r: ReturnType<typeof runBracket>, initial = 100_000) {
  const last = r.equity.at(-1)!;
  let cashFlow = d(0);
  for (const f of r.fills) {
    const money = f.shares.times(f.price);
    cashFlow = f.side === 'buy' ? cashFlow.minus(money) : cashFlow.plus(money);
  }
  cashFlow = cashFlow.minus(r.totals.commissions);
  expect(d(last.totalCash).minus(d(initial).plus(cashFlow)).abs().lt('1e-8')).toBe(true);
  const held = r.held.reduce((v, h) => v.plus(d(h.shares).times(h.lastClose)), d(0));
  expect(d(last.equity).minus(d(last.totalCash).plus(held)).abs().lt('1e-8')).toBe(true);
  expect(d(last.exposure).minus(held).abs().lt('1e-8')).toBe(true);
}

const entriesOf = (r: ReturnType<typeof runBracket>) =>
  r.entries.map((e) => [e.instrumentId, e.status, e.shares, e.filled]);

describe('multi-stock bracket execution on one ledger (3b-3)', () => {
  it('simultaneous entries: both sized from the same marked equity, funded in rank order', () => {
    const r = runBracket(input({}));
    expect(r.decisions.map((x) => [x.instrumentId, x.outcome, x.shares, x.equity])).toEqual([
      ['A', 'placed', '125', '100000'],
      ['B', 'placed', '125', '100000'],
    ]);
    expect(
      r.fills
        .filter((f) => f.side === 'buy')
        .map((f) => [f.instrumentId, f.shares.toString(), f.time]),
    ).toEqual([
      ['A', '125', NEXT],
      ['B', '125', NEXT],
    ]);
    reconciles(r);
  });

  it('insufficient cash: the better-ranked is funded first, the next gets only what is left, never twice', () => {
    // At 5% risk each plans 5,000 ÷ 4 = 1,250 shares (62,500 at U): A fits, B gets the cash left.
    const bracket = bracketProfile('frozen_stop', 'S4');
    bracket.sizing.riskPct = '5';
    const r = runBracket(input({ bracket }));
    const [a, b] = r.decisions;
    expect(a).toMatchObject({ instrumentId: 'A', outcome: 'placed', shares: '1250' });
    expect(b).toMatchObject({ instrumentId: 'B', outcome: 'placed', binding: 'cash' });
    const bShares = Number(b!.shares);
    expect(bShares).toBeGreaterThan(0);
    expect(bShares).toBeLessThan(1250);
    // Both reservations together never exceed the cash.
    expect(r.equity.every((p) => Number(p.reservedCash) <= Number(p.totalCash))).toBe(true);
    expect(r.equity.every((p) => Number(p.totalCash) >= 0)).toBe(true);
    reconciles(r);
  });

  it('repeated confirmations never open a second position in the same stock', () => {
    const twice = (closeAt: number): BracketSignal[] =>
      closeAt === AT || closeAt === AT + HOUR || closeAt === AT + 2 * HOUR
        ? [{ instrumentId: 'A', stop: d(46), rank: 0 }]
        : [];
    const r = runBracket(input({ signals: twice }));
    expect(r.decisions.map((x) => x.outcome)).toEqual(['placed', 'cycle_open', 'cycle_open']);
    expect(r.entries).toHaveLength(1);
    reconciles(r);
  });

  it('keeps a volume pool per stock: thin volume on A limits A only', () => {
    const stocks = {
      A: bars('2024-03-01', '2024-04-05', { [NEXT]: [50, 50.5, 49.5, 50, 400] }), // 10% = 40 shares
      B: bars('2024-03-01', '2024-04-05'),
    };
    const r = runBracket(input({ stocks }));
    expect(entriesOf(r)).toEqual([
      ['A', 'partial', '125', '40'],
      ['B', 'filled', '125', '125'],
    ]);
    reconciles(r);
  });

  it('simultaneous exits: both session-20 exits sell on the same bar, each from its own pool', () => {
    const r = runBracket(input({}));
    const exits = r.trades.map((t) => [
      t.instrumentId,
      t.exits.map((e) => [e.reason, e.shares, e.time]),
    ]);
    expect(exits).toEqual([
      ['A', [['scheduled_exit', '125', '2024-04-01T19:00:00.000Z']]],
      ['B', [['scheduled_exit', '125', '2024-04-01T19:00:00.000Z']]],
    ]);
    reconciles(r);
  });

  it('a stock leaving the group loses its working entry; the other stock is untouched', () => {
    const r = runBracket(input({ inGroup: (id, day) => !(id === 'B' && day >= '2024-03-04') }));
    expect(entriesOf(r).sort()).toEqual([
      ['A', 'filled', '125', '125'],
      ['B', 'left_group', '125', '0'],
    ]);
    reconciles(r);
  });

  it('a missing bar for one stock expires only that stock’s entry; for every stock, both expire', () => {
    const one = runBracket(
      input({
        stocks: {
          A: bars('2024-03-01', '2024-04-05', { [NEXT]: null }),
          B: bars('2024-03-01', '2024-04-05'),
        },
      }),
    );
    expect(entriesOf(one)).toEqual([
      ['A', 'no_bar', '125', '0'],
      ['B', 'filled', '125', '125'],
    ]);
    const all = runBracket(
      input({
        stocks: {
          A: bars('2024-03-01', '2024-04-05', { [NEXT]: null }),
          B: bars('2024-03-01', '2024-04-05', { [NEXT]: null }),
        },
      }),
    );
    expect(entriesOf(all).map((e) => e[1])).toEqual(['no_bar', 'no_bar']);
    reconciles(one);
    reconciles(all);
  });

  it('competing candidates: the better rank is funded in full, the next only from what is left', () => {
    const r = runBracket(input({ signals: at(AT, ['B', 'A']), maxExposure: 6_500 }));
    expect(r.decisions[0]).toMatchObject({ instrumentId: 'B', outcome: 'placed' });
    // A gets only the exposure left: (6,500 − 125 × 50) ÷ 50 = 5 shares.
    expect(r.decisions[1]).toMatchObject({ instrumentId: 'A', shares: '5', binding: 'exposure' });
    reconciles(r);
  });

  it('gives the same result whatever order the stocks are handed in', () => {
    const a = bars('2024-03-01', '2024-04-05', { [NEXT]: [50, 50.5, 49.5, 50, 400] });
    const b = bars('2024-03-01', '2024-04-05');
    const ab = runBracket(input({ stocks: { A: a, B: b } }));
    const ba = runBracket(input({ stocks: { B: b, A: a } }));
    expect(JSON.stringify(ba)).toBe(JSON.stringify(ab));
  });
});
