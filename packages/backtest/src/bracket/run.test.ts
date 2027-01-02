import { bracketProfile, regularSession, tradingDays, type Bar } from '@tm/domain';
import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { runBracket, type BracketRunInput, type BracketSignal } from './run';
import { scheduledExitDue, sessionNumber } from './schedule';
import { bracketTrade, rStats } from './trades';
import { bracketCosts } from './ledger';

const d = (v: Decimal.Value) => new Decimal(v);
const HOUR = 3_600_000;

/** Clock-hour bars (N847) for each session from `from` to `to`: 9:30–10:00, 10:00–11:00, … */
function sessionBars(
  from: string,
  to: string,
  price: (i: number, start: number) => { o: number; h: number; l: number; c: number } = () => ({
    o: 50,
    h: 50.5,
    l: 49.5,
    c: 50,
  }),
  volume = 1_000_000,
): Bar[] {
  const out: Bar[] = [];
  let i = 0;
  for (const day of tradingDays(from, to)) {
    const s = regularSession(day)!;
    const open = Date.parse(s.open);
    const close = Date.parse(s.close);
    let t = open;
    while (t < close) {
      const end = Math.min(close, Math.floor(t / HOUR) * HOUR + HOUR);
      const p = price(i, t);
      out.push({
        start: new Date(t).toISOString(),
        end: new Date(end).toISOString(),
        open: d(p.o),
        high: d(p.h),
        low: d(p.l),
        close: d(p.c),
        volume: d(volume),
      });
      t = end;
      i += 1;
    }
  }
  return out;
}
const nyHour = (iso: string) =>
  new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(iso));

/** One signal on A at the close of the first bar ending at or after `at`. */
const once = (at: string, stop = 46): ((closeAt: number) => BracketSignal[]) => {
  let done = false;
  return (closeAt) => {
    if (done || closeAt < Date.parse(at)) return [];
    done = true;
    return [{ instrumentId: 'A', stop: d(stop), rank: 1 }];
  };
};
const input = (over: Partial<BracketRunInput>): BracketRunInput => ({
  bracket: bracketProfile('frozen_stop'),
  initialCash: 100_000,
  maxVolumePct: 10,
  bars: new Map([['A', sessionBars('2024-03-04', '2024-04-10')]]),
  signals: once('2024-03-04T15:00:00Z'),
  ...over,
});

describe('scheduled exit (section 7)', () => {
  it('counts the entry session as 1, and falls due one hour before session 20’s close', () => {
    expect(sessionNumber('2024-03-04', '2024-03-04')).toBe(1);
    expect(sessionNumber('2024-03-04', '2024-03-29')).toBe(19); // Good Friday 29 Mar is closed …
    expect(sessionNumber('2024-03-04', '2024-04-01')).toBe(20); // … so session 20 is Mon 1 Apr
    expect(scheduledExitDue('2024-03-04', Date.parse('2024-04-01T18:00:00Z'), 20)).toBe(false); // 14:00
    expect(scheduledExitDue('2024-03-04', Date.parse('2024-04-01T19:00:00Z'), 20)).toBe(true); // 15:00
  });

  it('G1: session 20: sold at the open of its 15:00 bar', () => {
    const r = runBracket(input({}));
    const t = r.trades[0]!;
    expect(t.exits).toHaveLength(1);
    expect(t.exits[0]).toMatchObject({ reason: 'scheduled_exit' });
    expect(t.exits[0]!.time).toBe('2024-04-01T19:00:00.000Z');
    expect(nyHour(t.exits[0]!.time)).toBe('15:00');
  });

  it('G2: session 20 closes at 13:00: sold at the open of its 12:00 bar', () => {
    // Entry on 25 Oct 2024; session 20 is Fri 22 Nov? Count it: the day after Thanksgiving (29 Nov) closes at 13:00.
    const entryDay = tradingDays('2024-10-01', '2024-11-29').reverse()[19]!; // 20 sessions back from 29 Nov
    const r = runBracket(
      input({
        bars: new Map([['A', sessionBars(entryDay, '2024-12-06')]]),
        signals: once(regularSession(entryDay)!.open),
      }),
    );
    const exit = r.trades[0]!.exits[0]!;
    expect(exit.reason).toBe('scheduled_exit');
    expect(exit.time.slice(0, 10)).toBe('2024-11-29');
    expect(nyHour(exit.time)).toBe('12:00');
  });

  it('G3: Check Exit false on session 20: the exit follows Check Exit, to the next checked close', () => {
    const checked = (closeAt: number) => !new Date(closeAt).toISOString().startsWith('2024-04-01');
    const r = runBracket(input({ checkExit: checked }));
    const exit = r.trades[0]!.exits[0]!;
    expect(exit.reason).toBe('scheduled_exit');
    // Decided at the first checked close after session 20's (2 Apr, 9:30–10:00), filled at 10:00.
    expect(exit.time).toBe('2024-04-02T14:00:00.000Z');
  });
});

describe('a whole run (3a-5)', () => {
  it('places, fills, protects and exits; the ledger holds at every slot; equity adds up', () => {
    const r = runBracket(input({}));
    expect(r.decisions[0]).toMatchObject({
      outcome: 'placed',
      maxEntry: '50',
      planned: '125',
      shares: '125',
      binding: 'risk',
    });
    // 0.5% of 100,000 ÷ (50 − 46) = 125 shares; filled at the next bar's 50 open.
    const t = r.trades[0]!;
    expect(t).toMatchObject({
      filled: '125',
      averageEntry: '50',
      riskPerShare: '4',
      status: 'closed',
    });
    // Sold at 50 less 5 bps: R = (125 × 49.975 − 125 × 50) ÷ (125 × 4) = −0.00625.
    expect(t.realizedR).toBe('-0.00625');
    expect(t.slippage).toBe('3.125');
    expect(r.totals.finalEquity).toBe(d(100_000).minus('3.125').toString());
    expect(r.entries[0]).toMatchObject({ status: 'filled' });
    for (const p of r.equity) expect(d(p.reservedCash).lte(p.totalCash)).toBe(true);
  });

  it('H1: a signal with no following bar expires unfilled', () => {
    const bars = sessionBars('2024-03-04', '2024-03-04');
    const r = runBracket(input({ bars: new Map([['A', bars]]), signals: once(bars.at(-1)!.end) }));
    expect(r.entries).toEqual([
      { id: 'e1', instrumentId: 'A', status: 'no_bar', shares: '125', filled: '0' },
    ]);
    expect(r.trades).toEqual([]);
  });

  it('A8: a stock that leaves the group before the fill: canceled', () => {
    const r = runBracket(
      input({ inGroup: (_id, day) => day < '2024-03-05', signals: once('2024-03-04T21:00:00Z') }),
    );
    expect(r.entries[0]?.status).toBe('left_group');
  });

  it('funds same-bar signals in rank order with the cash left (N764, D4)', () => {
    const bars = new Map([
      ['A', sessionBars('2024-03-04', '2024-03-08')],
      ['B', sessionBars('2024-03-04', '2024-03-08')],
    ]);
    let done = false;
    const r = runBracket(
      input({
        bars,
        initialCash: 8_000,
        signals: () => {
          if (done) return [];
          done = true;
          return [
            { instrumentId: 'B', stop: d(49), rank: 2 },
            { instrumentId: 'A', stop: d(49), rank: 1 },
          ];
        },
      }),
    );
    // U = 49 ÷ 0.92 = 53.26; 0.5% of 8,000 ÷ 4.26 = 9 shares each; A first.
    expect(r.decisions.map((x) => [x.instrumentId, x.outcome, x.shares])).toEqual([
      ['A', 'placed', '9'],
      ['B', 'placed', '9'],
    ]);
  });

  it('a second confirmation while held places nothing (cycle_open)', () => {
    let n = 0;
    const r = runBracket(
      input({ signals: () => (n++ < 3 ? [{ instrumentId: 'A', stop: d(46), rank: 1 }] : []) }),
    );
    expect(r.decisions.map((x) => x.outcome)).toEqual(['placed', 'cycle_open', 'cycle_open']);
  });

  it('T04–T05 profile: the trail moves only after the third is sold, from a caller-given level', () => {
    const bars = sessionBars('2024-03-04', '2024-04-10', (i) =>
      i < 2 ? { o: 50, h: 50.5, l: 49.5, c: 50 } : { o: 60, h: 61, l: 59, c: 60 },
    );
    const r = runBracket(
      input({
        bracket: bracketProfile('scale_out_trail'),
        bars: new Map([['A', bars]]),
        signals: once(bars[0]!.end),
        trailLevel: (_id, seen) => (seen.length > 4 ? d(58) : undefined),
      }),
    );
    const t = r.trades[0]!;
    expect(t.exits.map((e) => [e.reason, e.shares])).toEqual([
      ['profit_take', '41'],
      ['scheduled_exit', '84'],
    ]);
  });

  it('H5: the same input gives a byte-identical result', () => {
    const a = JSON.stringify(runBracket(input({ signals: once('2024-03-04T15:00:00Z') })));
    const b = JSON.stringify(runBracket(input({ signals: once('2024-03-04T15:00:00Z') })));
    expect(a).toBe(b);
  });
});

describe('realized R (section 5, clarification A)', () => {
  const S0 = bracketCosts({ commissionPerShare: '0', commissionMin: '0', slippageBps: '0' });
  const S4 = bracketCosts({ commissionPerShare: '0.0035', commissionMin: '0', slippageBps: '5' });
  const entry = { id: 'e1', instrumentId: 'A', stop: d(46), maxEntry: d(50), shares: d(100) };
  const fill = (
    side: 'buy' | 'sell',
    shares: number,
    price: string,
    base = price,
    reason?: string,
  ) => ({
    orderId: 'e1',
    instrumentId: 'A',
    time: '2024-03-04T15:00:00.000Z',
    side,
    shares: d(shares),
    price: d(price),
    base: d(base),
    at: 'open' as const,
    ...(reason ? { reason } : {}),
  });

  it('E1: entry 50, S 46, exit 54, no costs: R = +1.0', () => {
    expect(
      bracketTrade(entry, [fill('buy', 100, '50'), fill('sell', 100, '54')], S0, false).realizedR,
    ).toBe('1');
  });

  it('E2/E5: with 5 bps and S4 commissions, R falls by exactly the costs ÷ risk', () => {
    const t = bracketTrade(
      entry,
      [fill('buy', 100, '50'), fill('sell', 100, '53.973', '54')],
      S4,
      false,
    );
    // (5,397.30 − 5,000 − 0.70) ÷ 400 = 0.9915; slippage 2.70 reported, not charged again.
    expect(t.realizedR).toBe('0.9915');
    expect(t).toMatchObject({ commissions: '0.7', slippage: '2.7', netPnl: '396.6' });
  });

  it('E4: stop gapped to 44: R = −1.5', () => {
    expect(
      bracketTrade(entry, [fill('buy', 100, '50'), fill('sell', 100, '44')], S0, false).realizedR,
    ).toBe('-1.5');
  });

  it('D3: entry at or below S: R unavailable, money kept, counted apart', () => {
    const t = bracketTrade(
      entry,
      [fill('buy', 100, '45'), fill('sell', 100, '44.9775', '45')],
      S0,
      false,
    );
    expect(t).toMatchObject({ realizedR: null, rUnavailable: 'gap_at_entry', netPnl: '-2.25' });
    const s = rStats([
      t,
      bracketTrade(entry, [fill('buy', 100, '50'), fill('sell', 100, '44')], S0, false),
    ]);
    expect(s).toMatchObject({
      trades: 2,
      withR: 1,
      rUnavailable: 1,
      meanR: '-1.5',
      atOrBelowMinusOnePct: '100',
    });
  });

  it('reports mean, median and the R bands', () => {
    const t = (exit: string) =>
      bracketTrade(entry, [fill('buy', 100, '50'), fill('sell', 100, exit)], S0, false);
    const s = rStats([t('54'), t('58'), t('42'), t('50')]);
    // R: +1, +2, −2 and 0.
    expect(s).toMatchObject({ meanR: '0.25', medianR: '0.5', atOrBelowMinusOnePct: '25' });
    expect(s.distribution).toEqual({
      '< -2': 0,
      '-2 to -1': 1,
      '-1 to 0': 0,
      '0 to 1': 1,
      '1 to 2': 1,
      '>= 2': 1,
    });
  });
});
