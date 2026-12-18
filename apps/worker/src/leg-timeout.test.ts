import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import {
  dayText,
  holdingsVsTarget,
  machineLegTimeouts,
  nextAttemptText,
  nextCloseFor,
} from './machine-runtime';
import { logHeldWait, releaseHeldOrder } from './runtime';

/**
 * N475, replayed on the Dec 1, 2026 open (9:30 New York = 14:30 UTC): the state
 * machine's leg timeout runs from Alpaca's acceptance, 180 s for market orders;
 * a held order judges its prices against the time after it read them, and says
 * why it is still waiting.
 */
const at = (hms: string) => new Date(`2026-12-01T${hms}Z`);
const exec = { legTimeoutSec: 60, marketHoursPolicy: 'queue' as const };

const order = (
  id: string,
  o: { submittedAt?: string; acknowledgedAt?: string; orderType?: string } = {},
) => ({
  intent: {
    id,
    // Decided overnight (the evening decision of Nov 30).
    eligibleAt: at('04:40:37.586'),
    orderType: o.orderType ?? 'market',
  } as never,
  cancelRequested: false,
  submittedAt: o.submittedAt ? at(o.submittedAt) : null,
  acknowledgedAt: o.acknowledgedAt ? at(o.acknowledgedAt) : null,
});

describe('state machine leg timeouts on the Dec 1 open (N475)', () => {
  const s107 = order('S00107', { submittedAt: '14:30:00.554', acknowledgedAt: '14:30:04.755' });
  const s069 = order('S00069', { submittedAt: '14:30:21.813', acknowledgedAt: '14:30:38.839' });
  const s096 = order('S00096', { submittedAt: '14:30:03.618', acknowledgedAt: '14:30:10.348' });
  // Sent, but Alpaca's acceptance not heard yet: timed from the send.
  const sentOnly = order('sent', { submittedAt: '14:30:21.813' });
  const s099 = order('S00099');

  it('cancels none of them at 9:31, where the old clock canceled all four', () => {
    for (const now of ['14:31:01.496', '14:31:02.971', '14:31:03.405', '14:31:04.819'])
      expect(machineLegTimeouts([s107, s069, s096, s099], exec, at(now))).toEqual([]);
  });

  it('no longer cancels a market order during its session (N647)', () => {
    expect(machineLegTimeouts([s107, s069, sentOnly], exec, at('14:33:04.800'))).toEqual([]);
    expect(machineLegTimeouts([s107, s069, sentOnly], exec, at('20:59:59'))).toEqual([]);
  });

  it('times a limit order 60 s from acceptance', () => {
    const limit = order('limit', {
      submittedAt: '14:30:00.554',
      acknowledgedAt: '14:30:04.755',
      orderType: 'limit',
    });
    expect(machineLegTimeouts([limit], exec, at('14:31:04.700'))).toEqual([]);
    expect(machineLegTimeouts([limit], exec, at('14:31:04.800'))).toEqual([
      { intentId: 'limit', reason: 'Leg timeout' },
    ]);
  });

  it('leaves an order never sent until its session closes, then ends it as not sent', () => {
    expect(machineLegTimeouts([s099], exec, at('20:59:59'))).toEqual([]);
    expect(machineLegTimeouts([s099], exec, at('21:00:00'))).toEqual([
      { intentId: 'S00099', reason: 'Not sent before the close' },
    ]);
  });
});

describe('held order release at the open (N476)', () => {
  const ref = { symbol: 'SQQQ', intent: { instrumentId: 'sqqq' } };
  const quote = (iso: string) => ({
    instrumentId: 'sqqq',
    symbol: 'SQQQ',
    bid: new Decimal('43.51'),
    ask: new Decimal('43.53'),
    last: new Decimal('43.52'),
    size: new Decimal(1),
    at: iso,
    receivedAt: iso,
    source: 'test',
    marketOpen: true,
  });
  const quotes = (snap: string, fresh: string) =>
    ({
      latestQuote: async () => quote(snap),
      freshQuote: async () => quote(fresh),
    }) as never;

  it('a fresh quote stamped after the pass started no longer reads as from the future', async () => {
    const pass = at('14:30:00.200');
    const q = quotes('2026-12-01T14:30:00.100Z', '2026-12-01T14:30:00.492Z');
    // Without the worker clock (the old behaviour) it waited.
    expect((await releaseHeldOrder({ quotes: q, now: pass }, ref, '5')).kind).toBe('wait');
    // Judged against the time after the read, it is released.
    const r = await releaseHeldOrder(
      { quotes: q, now: pass, clock: () => at('14:30:00.600') },
      ref,
      '5',
    );
    expect(r.kind).toBe('send');
  });

  it('logs why a held order that never releases is waiting', async () => {
    const logs: { o: Record<string, unknown>; msg: string }[] = [];
    const logger = {
      info: (o: Record<string, unknown>, msg: string) => logs.push({ o, msg }),
      warn: () => undefined,
      error: () => undefined,
    };
    const work = { id: 'rt-S00099' } as never;
    const held = { intent: { id: 'S00099' }, symbol: 'SQQQ' } as never;
    const q = quotes('2026-12-01T14:29:59.000Z', '2026-12-01T14:29:59.000Z');
    const r = await releaseHeldOrder({ quotes: q, now: at('14:30:01') }, ref, '5');
    expect(r).toEqual({ kind: 'wait', reason: 'price_before_session', on: 'snapshot' });
    if (r.kind !== 'wait') throw new Error('expected a wait');
    logHeldWait({ now: at('14:30:01'), logger: logger as never, work }, held, r);
    // The same reason again within a minute is not logged again; a gap of 20 s is named.
    logHeldWait({ now: at('14:30:21'), logger: logger as never, work }, held, r);
    logHeldWait({ now: at('14:31:02'), logger: logger as never, work }, held, r);
    expect(logs.map((l) => l.msg)).toEqual([
      'held order waiting for release',
      'held order waiting for release',
    ]);
    expect(logs[0]!.o).toMatchObject({
      event: 'order.held_wait',
      intentId: 'S00099',
      reason: 'price_before_session',
      on: 'snapshot',
      sinceOpenMs: 1000,
    });
    expect(logs[1]!.o).toMatchObject({ sincePrevPassMs: 41_000, noPassFor: 'runtime_got_no_pass' });
  });
});

/**
 * N647, replayed on the Dec 7, 2026 open: S00127's Buy 64 SQQQ (accepted
 * 09:30:31) and S00144's Buy 86 SQQQ (accepted 09:30:34) were canceled by the
 * 180 s market leg timeout. A state machine's market order now works the whole
 * session; only one still shown as working 15 minutes after the close is ended.
 */
describe('state machine market orders work the whole session (N647)', () => {
  const dec7 = (hms: string) => new Date(`2026-12-07T${hms}Z`);
  const mk = (id: string, sent: string, acked: string) => ({
    intent: { id, eligibleAt: new Date('2026-12-05T22:53:00Z'), orderType: 'market' } as never,
    cancelRequested: false,
    submittedAt: dec7(sent),
    acknowledgedAt: dec7(acked),
  });
  const s127 = mk('S00127', '14:30:14', '14:30:31');
  const s144 = mk('S00144', '14:30:17', '14:30:34');

  it('keeps both orders working past 180 s and up to the close', () => {
    for (const now of ['14:33:35', '14:33:37', '15:30:00', '20:59:59', '21:14:59'])
      expect(machineLegTimeouts([s127, s144], exec, dec7(now))).toEqual([]);
  });

  it('ends one still shown as working 15 minutes after the close', () => {
    expect(machineLegTimeouts([s127, s144], exec, dec7('21:15:00'))).toEqual([
      { intentId: 'S00127', reason: 'Not filled by the close' },
      { intentId: 'S00144', reason: 'Not filled by the close' },
    ]);
  });

  it('still times a limit order from acceptance', () => {
    const limit = { ...s127, intent: { ...(s127.intent as object), orderType: 'limit' } as never };
    expect(machineLegTimeouts([limit], exec, dec7('14:31:31'))).toEqual([]);
    expect(machineLegTimeouts([limit], exec, dec7('14:31:31.001'))).toEqual([
      { intentId: 'S00127', reason: 'Leg timeout' },
    ]);
  });
});

describe('an unfinished attempt says holdings vs target and the next attempt (N647)', () => {
  it('names the next attempt after a Monday morning cancel: Monday close, Tuesday open', () => {
    const a = { roundOn: '2026-12-04', decidedOn: '2026-12-04', round: 1 };
    expect(nextCloseFor(a, '2026-12-07')).toBe('2026-12-07');
    expect(dayText('2026-12-07')).toBe('Mon Dec 7');
    expect(nextAttemptText(a, '2026-12-07')).toBe(
      'Next attempt (attempt 2): placed once the close of Mon Dec 7 is decided, sent at the open on Tue Dec 8, 9:30 AM ET. Attempts go on through the close of Fri Dec 11; after that the move is marked stuck.',
    );
  });

  it('on a weekend or the round day itself, waits for the next trading close', () => {
    expect(nextCloseFor({ roundOn: '2026-12-04' }, '2026-12-05')).toBe('2026-12-07');
    expect(nextCloseFor({ roundOn: '2026-12-07' }, '2026-12-07')).toBe('2026-12-08');
  });

  it('past the 5-trading-day limit, says the move will be marked stuck', () => {
    const a = { decidedOn: '2026-12-04', round: 6 };
    expect(nextAttemptText(a, '2026-12-14')).toBe(
      'No attempts are left: the move is marked stuck after the close of Mon Dec 14 (5 trading days after Fri Dec 4).',
    );
  });

  it("states S00144's holding vs its BEAR target", () => {
    const def = {
      machine: {
        states: [
          { id: 'bear', name: 'BEAR', targets: [{ instrumentId: 'sqqq', weightPct: '80' }] },
        ],
      },
    } as never;
    // $5,000 equity, 32 SQQQ at $46.98 held ($1,503.36, 30.1%), target 80% ($4,000).
    const equity = new Decimal('5000');
    const difference = new Decimal('4000').minus(new Decimal('1503.36'));
    const plan = {
      equity,
      done: false,
      underSwitchBand: false,
      legs: [
        {
          instrumentId: 'sqqq',
          difference,
          fraction: difference.div(equity),
          quantity: new Decimal(53),
        },
      ],
    };
    expect(
      holdingsVsTarget(
        def,
        'bear',
        plan,
        () => new Decimal(32),
        () => 'SQQQ',
      ),
    ).toBe('SQQQ: holds 32 (30.07% of $5,000.00) vs target 80.00% (53 still to buy)');
  });
});
