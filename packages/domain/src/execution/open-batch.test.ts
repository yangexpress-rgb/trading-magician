import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import {
  allocateBatch,
  batchResendDecision,
  batchSessionOf,
  batchTieOut,
  currentBatchSession,
  heldForBatchAt,
  joinWindowAt,
  netOfBatch,
  openBatchTimes,
  sendsAtOpen,
  type BatchMember,
} from './open-batch';

const et = (iso: string) => Date.parse(iso);
const m = (
  intentId: string,
  direction: 'buy' | 'sell',
  quantity: number,
  decidedAt = 0,
): BatchMember => ({ intentId, direction, quantity: new Decimal(quantity), decidedAt });

describe('open batch times (N686)', () => {
  it('puts the batch together at 9:27, takes market-on-open until 9:28, lets Entries join from 9:20', () => {
    // Thursday 2026-12-10: 9:30 ET is 14:30Z.
    const t = openBatchTimes('2026-12-10')!;
    expect(new Date(t.joinFrom).toISOString()).toBe('2026-12-10T14:20:00.000Z');
    expect(new Date(t.formAt).toISOString()).toBe('2026-12-10T14:27:00.000Z');
    expect(new Date(t.mooCutoff).toISOString()).toBe('2026-12-10T14:28:00.000Z');
    expect(openBatchTimes('2026-12-12')).toBeUndefined();
  });

  it('holds an order decided after the close for the next session until 9:27', () => {
    // Dec 9 at 4:05 PM ET, the Exit check.
    const decided = et('2026-12-09T21:05:08Z');
    expect(batchSessionOf(decided)).toBe('2026-12-10');
    expect(heldForBatchAt(decided, et('2026-12-10T14:26:59Z'))).toBe(true);
    expect(heldForBatchAt(decided, et('2026-12-10T14:27:00Z'))).toBe(false);
    // Decided in the session: sent at once, never held.
    expect(batchSessionOf(et('2026-12-10T15:00:00Z'))).toBeUndefined();
    // A Friday evening order waits for Monday.
    expect(batchSessionOf(et('2026-12-11T22:00:00Z'))).toBe('2026-12-14');
  });

  it('opens the join window 9:20–9:27 and sends at the open 9:27–9:28', () => {
    expect(joinWindowAt(et('2026-12-10T14:19:59Z'))).toBe(false);
    expect(joinWindowAt(et('2026-12-10T14:20:00Z'))).toBe(true);
    expect(joinWindowAt(et('2026-12-10T14:27:00Z'))).toBe(false);
    expect(sendsAtOpen(et('2026-12-10T14:27:30Z'))).toBe(true);
    expect(sendsAtOpen(et('2026-12-10T14:28:00Z'))).toBe(false);
    expect(sendsAtOpen(et('2026-12-10T14:31:00Z'))).toBe(false);
  });

  it('names the latest session whose batch time has come', () => {
    expect(currentBatchSession(et('2026-12-10T14:26:00Z'))?.date).toBe('2026-12-09');
    expect(currentBatchSession(et('2026-12-10T14:27:00Z'))?.date).toBe('2026-12-10');
    expect(currentBatchSession(et('2026-12-13T12:00:00Z'))?.date).toBe('2026-12-11');
  });
});

describe('netting and booking (N686)', () => {
  it('Dec 10 COIN: S00038 sell 52 and S00112 sell 5 against S00039 buy 4 send a net sell of 53', () => {
    const members = [m('s38', 'sell', 52, 1), m('s112', 'sell', 5, 2), m('s39', 'buy', 4, 3)];
    const net = netOfBatch(members);
    expect(net.direction).toBe('sell');
    expect(net.quantity.toString()).toBe('53');
    expect(net.crossed.toString()).toBe('4');
    const booked = allocateBatch(members, 53);
    expect(Object.fromEntries([...booked].map(([k, v]) => [k, v.toString()]))).toEqual({
      s38: '52',
      s112: '5',
      s39: '4',
    });
    const tie = batchTieOut(members, booked, { direction: 'sell', filled: 53 });
    expect(tie).toMatchObject({ ok: true });
    expect(tie.members.toString()).toBe('-53');
  });

  it('fully offset: no broker order, both sides book in full', () => {
    const members = [m('a', 'sell', 10), m('b', 'buy', 10)];
    const net = netOfBatch(members);
    expect(net.direction).toBeUndefined();
    expect(net.quantity.isZero()).toBe(true);
    const booked = allocateBatch(members, 0);
    expect(booked.get('a')?.toString()).toBe('10');
    expect(booked.get('b')?.toString()).toBe('10');
    expect(batchTieOut(members, booked, { direction: undefined, filled: 0 }).ok).toBe(true);
  });

  it('a net order filled in part books the net side oldest first and still ties out', () => {
    const members = [m('late', 'sell', 5, 2), m('early', 'sell', 52, 1), m('buy', 'buy', 4, 3)];
    // Net sell 53, only 20 filled: the sell side gets 4 crossed + 20 = 24.
    const booked = allocateBatch(members, 20);
    expect(booked.get('early')?.toString()).toBe('24');
    expect(booked.get('late')?.toString()).toBe('0');
    expect(booked.get('buy')?.toString()).toBe('4');
    expect(batchTieOut(members, booked, { direction: 'sell', filled: 20 }).ok).toBe(true);
  });

  it('a net order that filled nothing still crosses what can be crossed', () => {
    const members = [m('s', 'sell', 52), m('b', 'buy', 4)];
    const booked = allocateBatch(members, 0);
    expect(booked.get('s')?.toString()).toBe('4');
    expect(booked.get('b')?.toString()).toBe('4');
  });
});

describe('batchResendDecision (N733)', () => {
  const open = Date.parse('2026-12-15T14:30:00Z');
  const close = Date.parse('2026-12-15T21:00:00Z');
  const d = (x: Decimal.Value) => new Decimal(x);
  const broker = (status: string, quantity: string, filled: string) => ({
    status,
    terminal: true,
    quantity: d(quantity),
    filled: d(filled),
  });
  const base = { open, close, now: open + 60_000 };

  it('F1/F2: a one-way order resends what the broker confirms unfilled', () => {
    expect(
      batchResendDecision({
        ...base,
        ordered: d(21),
        appFilled: d(0),
        appTerminal: true,
        broker: broker('expired', '21', '0'),
      }),
    ).toMatchObject({ kind: 'resend', quantity: d(21) });
    const bx = batchResendDecision({
      ...base,
      ordered: d(4),
      appFilled: d(2),
      appTerminal: true,
      broker: broker('expired', '4', '2'),
    });
    expect(bx).toMatchObject({ kind: 'resend' });
    expect(bx.kind === 'resend' && bx.quantity.toString()).toBe('2');
  });

  it('F4: a full fill sends nothing; a rejection is not a trigger', () => {
    expect(
      batchResendDecision({ ...base, ordered: d(3), appFilled: d(3), appTerminal: true }),
    ).toEqual({ kind: 'none' });
    expect(
      batchResendDecision({
        ...base,
        ordered: d(3),
        appFilled: d(0),
        appTerminal: true,
        broker: broker('rejected', '3', '0'),
      }),
    ).toMatchObject({ kind: 'no_resend', code: 'not_expired' });
  });

  it('waits for the app to agree with the broker, until 9:45 AM ET', () => {
    const input = {
      ...base,
      ordered: d(5),
      appFilled: d(0),
      appTerminal: true,
      broker: broker('expired', '5', '1'),
    };
    expect(batchResendDecision(input)).toEqual({ kind: 'wait' });
    expect(batchResendDecision({ ...input, now: open + 15 * 60_000 })).toMatchObject({
      kind: 'no_resend',
      code: 'fill_mismatch',
    });
    expect(
      batchResendDecision({
        ...base,
        now: open + 15 * 60_000,
        ordered: d(5),
        appFilled: d(0),
        appTerminal: false,
      }),
    ).toMatchObject({ kind: 'no_resend', code: 'unknown_by_945' });
  });

  it('netted: waits for the booking until 10:00 AM ET, and never exceeds the net order unfilled', () => {
    const netted = {
      booked: false,
      sent: true,
      netQuantity: d(1),
      recordedFilled: d(0),
      broker: broker('expired', '1', '0'),
    };
    const input = { ...base, ordered: d(3), appFilled: d(2), appTerminal: true, netted };
    expect(batchResendDecision(input)).toEqual({ kind: 'wait' });
    expect(batchResendDecision({ ...input, now: open + 30 * 60_000 })).toMatchObject({
      kind: 'no_resend',
      code: 'not_booked_by_1000',
    });
    const r = batchResendDecision({ ...input, netted: { ...netted, booked: true } });
    expect(r.kind === 'resend' && r.quantity.toString()).toBe('1');
    // A member's rest larger than the broker's unfilled is capped to it.
    const capped = batchResendDecision({
      ...input,
      appFilled: d(0),
      netted: { ...netted, booked: true },
    });
    expect(capped.kind === 'resend' && capped.quantity.toString()).toBe('1');
    expect(
      batchResendDecision({
        ...input,
        netted: { ...netted, booked: true, broker: broker('expired', '1', '1') },
      }),
    ).toMatchObject({ kind: 'no_resend', code: 'fill_mismatch' });
    expect(
      batchResendDecision({ ...input, netted: { ...netted, booked: true, sent: false } }),
    ).toMatchObject({ kind: 'no_resend', code: 'net_not_sent' });
  });

  it('nothing goes after the close', () => {
    expect(
      batchResendDecision({
        ...base,
        now: close,
        ordered: d(1),
        appFilled: d(0),
        appTerminal: true,
      }),
    ).toMatchObject({ kind: 'no_resend', code: 'session_over' });
  });
});
