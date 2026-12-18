import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { cycleLadder, cycleNow, readStoredExitCheck, type NowLeg } from './cycle-now';

const opt = (
  id: string,
  side: 'long' | 'short',
  right: 'call' | 'put',
  strike: string,
  openPrice: string,
  quantity = '1',
): NowLeg => ({
  instrumentId: id,
  side,
  quantity,
  openPrice,
  multiplier: '100',
  fees: '0',
  option: { right, strike, expiry: '2027-01-08' },
});

// Staging, Dec 9 2026 (brief §6 cycles).
const condor = [
  opt('lc', 'long', 'call', '765', '1.37'),
  opt('lp', 'long', 'put', '650', '2.82'),
  opt('sc', 'short', 'call', '758', '2.31'),
  opt('sp', 'short', 'put', '670', '4.2'),
];
const condorReading = {
  kind: 'option_exit',
  'line:1':
    'Block 1 (Sell put + Buy put + Sell call + Buy call) profit target 50%: credit $2.32 · cost to close at the touch $2.14 · 7.8% captured (at the mids $2.03)',
  'line:2':
    'SPY 670 put, expiring Fri Jan 8 (short): bid 3.65 · ask 3.74 · mid 3.695 · spread 2.4% · 0 s old',
};
const at = new Date('2026-12-09T20:45:42.740Z');
const spy = { symbol: 'SPY', price: 680, at: '2026-12-09T21:00:00Z', basis: 'close' as const };

describe('readStoredExitCheck (N668 line)', () => {
  it('reads credit, touch and captured', () => {
    const r = readStoredExitCheck(condorReading, at, 'false');
    expect(r?.kind).toBe('credit');
    expect(r?.open.toString()).toBe('2.32');
    expect(r?.touch?.toString()).toBe('2.14');
    expect(r?.capturedPct?.toString()).toBe('7.8');
  });
  it('reads a debit set and a negative capture', () => {
    const r = readStoredExitCheck(
      {
        kind: 'option_exit',
        'line:1':
          'Block 1 (Buy call + put) profit target 50%: paid $37.74 · worth at the touch $35.83 · -5.1% captured (at the mids $36.08)',
      },
      at,
      'false',
    );
    expect(r?.kind).toBe('debit');
    expect(r?.touch?.toString()).toBe('35.83');
    expect(r?.capturedPct?.toString()).toBe('-5.1');
  });
  it('keeps the gate reason when not judged', () => {
    const r = readStoredExitCheck(
      {
        kind: 'option_exit',
        'line:1': 'Block 1 profit target 50%: credit $0.71 · cost to close at the touch none',
        'line:2': 'Not judged: EEM 58 put: its quote was 67 seconds old (the limit is 60)',
      },
      at,
      'unknown',
    );
    expect(r?.touch).toBeNull();
    expect(r?.notJudged).toMatch(/^Not judged/);
  });
  it('ignores condition checks', () => {
    expect(readStoredExitCheck({ g1: 'true' }, at, 'true')).toBeNull();
  });
});

describe('cycleLadder (§2C)', () => {
  it('cash-secured put: S00108-ED 63.50 − 2.34 = 61.16, cushion from the underlying', () => {
    const l = cycleLadder([opt('p', 'short', 'put', '63.5', '2.34')], {
      symbol: 'XLE',
      price: 64.1,
      at: null,
      basis: 'last',
    });
    expect(l?.strikes.map((s) => s.label)).toEqual(['63.50']);
    expect(l?.strikes[0]?.distancePct).toBe('0.94');
    expect(l?.breakevenLow).toBe('61.16');
    expect(l?.breakevenHigh).toBeNull();
    expect(l?.cushionKind).toBe('cushion');
    expect(l?.cushionPct).toBe('4.59');
  });
  it('long straddle: S00083-SD 666 ± 37.74', () => {
    const l = cycleLadder(
      [opt('c', 'long', 'call', '666', '19.27'), opt('p', 'long', 'put', '666', '18.47')],
      null,
    );
    expect(l?.strikes.map((s) => s.label)).toEqual(['666.00']);
    expect([l?.breakevenLow, l?.breakevenHigh]).toEqual(['628.26', '703.74']);
    expect(l?.cushionPct).toBeNull();
  });
  it('iron condor: S00102-SD short strikes 670P / 758C ± 2.32', () => {
    const l = cycleLadder(condor, spy);
    expect(l?.strikes.map((s) => s.label)).toEqual(['670P', '758C']);
    expect([l?.breakevenLow, l?.breakevenHigh]).toEqual(['667.68', '760.32']);
    expect(l?.cushionPct).toBeNull();
  });
  it('put credit spread: short strike − credit (S00085-ED 58/55, 0.71)', () => {
    const l = cycleLadder(
      [opt('b', 'long', 'put', '55', '1.28'), opt('s', 'short', 'put', '58', '1.99')],
      null,
    );
    expect(l?.strikes.map((s) => s.label)).toEqual(['58.00']);
    expect(l?.breakevenLow).toBe('57.29');
  });
  it('call debit spread: long strike + debit, as the move it needs', () => {
    const l = cycleLadder(
      [opt('b', 'long', 'call', '100', '3'), opt('s', 'short', 'call', '105', '1')],
      { symbol: 'X', price: 100, at: null, basis: 'last' },
    );
    expect(l?.breakevenHigh).toBe('102.00');
    expect(l?.cushionKind).toBe('needs');
    expect(l?.cushionPct).toBe('2.00');
  });
  it('covered call: share cost − credit, strike is the cap', () => {
    const l = cycleLadder(
      [
        opt('c', 'short', 'call', '65', '1.10'),
        {
          instrumentId: 'xle',
          side: 'long',
          quantity: '100',
          openPrice: '63.50',
          multiplier: '1',
          fees: '0',
          option: null,
        },
      ],
      null,
    );
    expect(l?.strikeRole).toBe('cap');
    expect(l?.breakevenLow).toBe('62.40');
  });
});

describe('cycleNow', () => {
  it('a set judged by its exit check reads NOW and RETURN from that reading (S00102-SD)', () => {
    const now = cycleNow({
      legs: condor,
      realisedNet: null,
      reading: readStoredExitCheck(condorReading, at, 'false'),
      // Positions disagree ($2.37): never mixed in.
      prices: new Map([
        ['sc', { price: '1.85', at, stale: false }],
        ['lc', { price: '0.93', at, stale: false }],
        ['lp', { price: '2', at, stale: false }],
        ['sp', { price: '3.45', at, stale: false }],
      ]),
      underlying: spy,
    });
    expect(now.source).toBe('exit_check');
    expect(now.price).toBe('-2.14');
    expect(now.value).toBe('-214.00');
    expect(now.openPnl).toBe('18.00');
    expect(now.returnPct).toBe('7.80');
    expect(now.returnBasis).toBe('credit_captured');
    expect(now.at).toBe(at.toISOString());
  });

  it('a single sold contract with no exit check reads its Positions price (S00108-ED)', () => {
    const t = new Date('2026-12-10T01:06:12.813Z');
    const now = cycleNow({
      legs: [{ ...opt('p', 'short', 'put', '63.5', '2.34'), fees: '0.03' }],
      realisedNet: null,
      reading: null,
      prices: new Map([['p', { price: '1.85', at: t, stale: false }]]),
      underlying: null,
    });
    expect(now.source).toBe('positions');
    expect(now.price).toBe('-1.85');
    expect(now.value).toBe('-185.00');
    expect(now.openPnl).toBe('48.97');
    expect(now.returnPct).toBe('20.9');
    expect(now.returnBasis).toBe('credit_captured');
  });

  it('a reading of another set (a different credit) is not used', () => {
    const now = cycleNow({
      legs: [opt('p', 'short', 'put', '63.5', '2.34')],
      realisedNet: null,
      reading: readStoredExitCheck(condorReading, at, 'false'),
      prices: new Map([['p', { price: '2', at, stale: true }]]),
      underlying: null,
    });
    expect(now.source).toBe('positions');
    expect(now.stale).toBe(true);
  });

  it('a not-judged reading shows "—" with its reason, never a mid', () => {
    const now = cycleNow({
      legs: [opt('b', 'long', 'put', '55', '1.28'), opt('s', 'short', 'put', '58', '1.99')],
      realisedNet: null,
      reading: readStoredExitCheck(
        {
          kind: 'option_exit',
          'line:1': 'Block 1 profit target 50%: credit $0.71 · cost to close at the touch none',
          'line:2': 'Not judged: EEM 58 put: its quote was 67 seconds old (the limit is 60)',
        },
        at,
        'unknown',
      ),
      prices: new Map(),
      underlying: null,
    });
    expect(now.source).toBe('exit_check');
    expect(now.price).toBeNull();
    expect(now.note).toMatch(/67 seconds old/);
  });

  it('a stopped run reads Positions first, the last stored check only as a stamped fallback', () => {
    const reading = readStoredExitCheck(condorReading, at, 'false');
    const later = new Date('2026-12-10T01:06:12.813Z');
    const prices = new Map(
      ['sc', 'lc', 'lp', 'sp'].map((id) => [id, { price: '1', at: later, stale: false }]),
    );
    const fromPositions = cycleNow({
      legs: condor,
      realisedNet: null,
      reading,
      prices,
      underlying: null,
      stopped: true,
    });
    expect(fromPositions.source).toBe('positions');
    expect(fromPositions.at).toBe(later.toISOString());
    const fallback = cycleNow({
      legs: condor,
      realisedNet: null,
      reading,
      prices: new Map(),
      underlying: null,
      stopped: true,
    });
    expect(fallback.source).toBe('exit_check');
    expect(fallback.price).toBe('-2.14');
    expect(fallback.at).toBe(at.toISOString());
  });

  it('a held leg with no price leaves NOW "—"', () => {
    const now = cycleNow({
      legs: [opt('p', 'short', 'put', '63.5', '2.34')],
      realisedNet: null,
      reading: null,
      prices: new Map(),
      underlying: null,
    });
    expect(now.price).toBeNull();
    expect(now.net).toBeNull();
  });

  it('stock: per share NOW, gain %, and realised so far kept apart', () => {
    const now = cycleNow({
      legs: [
        {
          instrumentId: 'coin',
          side: 'long',
          quantity: '10',
          openPrice: '91.356',
          multiplier: '1',
          fees: '0',
          option: null,
        },
      ],
      realisedNet: new Decimal('12.5'),
      reading: null,
      prices: new Map([['coin', { price: '98.67', at, stale: false }]]),
      underlying: null,
    });
    expect(now.price).toBe('98.67');
    expect(now.openPnl).toBe('73.14');
    expect(now.realised).toBe('12.50');
    expect(now.net).toBe('85.64');
    expect(now.returnPct).toBe('8.01');
    expect(now.returnBasis).toBe('position_gain');
    expect(now.ladder).toBeNull();
  });
});
