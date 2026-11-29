import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { newWheelDefinition, WHEEL_CALL_LEG_ID, WHEEL_PUT_LEG_ID } from './wheel';
import {
  blockExitDue,
  bootstrapTracks,
  moveWords,
  resolveTracks,
  sizeProcess,
  startTracks,
  type ProcessSale,
} from './process-run';
import { wheelAttribution, wheelSalesFromFills, type WheelFill } from './wheel-sales';
import type { StrategyDefinition } from './schema';

/** Options processes on paper, the pure part (ADR 0127 P2; N420 to N423). */

const AT = '2026-12-01T15:31:00.000Z';
const wheel = (units = 1): StrategyDefinition => {
  const def = newWheelDefinition({ underlyingId: 'u', accountId: 'a', units });
  return { ...def, process: { ...def.process!, units } };
};
const sale = (
  blockId: string,
  attempt: number,
  contracts: number,
  closes: ProcessSale['closes'] = [],
): ProcessSale => ({ blockId, attempt, contracts, closes });
const notWorking = () => false;

describe('process tracks (C1-A)', () => {
  it('start every unit at Block 1 with nothing open', () => {
    expect(startTracks(wheel(2), AT)).toEqual([
      { unit: 1, blockId: WHEEL_PUT_LEG_ID, since: AT, lots: 0 },
      { unit: 2, blockId: WHEEL_PUT_LEG_ID, since: AT, lots: 0 },
    ]);
  });

  it('PF6: one order of two puts, one assigned and one expired, moves each unit on its own', () => {
    const def = wheel(2);
    const tracks = startTracks(def, AT).map((t, slot) => ({ ...t, open: { attempt: 1, slot } }));
    const r = resolveTracks({
      def,
      tracks,
      sales: [
        sale(WHEEL_PUT_LEG_ID, 1, 2, [
          { kind: 'assigned', contracts: 1 },
          { kind: 'expired', contracts: 1 },
        ]),
      ],
      working: notWorking,
      at: AT,
    });
    expect(r.tracks.map((t) => [t.unit, t.blockId, t.open])).toEqual([
      [1, WHEEL_CALL_LEG_ID, undefined],
      [2, WHEEL_PUT_LEG_ID, undefined],
    ]);
    expect(r.moves).toEqual([
      {
        unit: 1,
        fromBlockId: WHEEL_PUT_LEG_ID,
        toBlockId: WHEEL_CALL_LEG_ID,
        outcome: 'assigned',
        repeat: false,
      },
      {
        unit: 2,
        fromBlockId: WHEEL_PUT_LEG_ID,
        toBlockId: WHEEL_PUT_LEG_ID,
        outcome: 'expired',
        repeat: true,
      },
    ]);
    expect(moveWords(def, r.moves[0]!, 2)).toBe(
      'The put is assigned at Block 1 (Sell put), so unit 1 moves to Block 2 (Sell call).',
    );
    // F4: next, 1 call on the lot held and 1 put on the cash.
    const sizing = sizeProcess({
      units: 2,
      sharesHeld: 100,
      callsOpen: 0,
      putsOpen: 0,
      cashAvailable: 50_000,
      wants: [
        {
          blockId: WHEEL_PUT_LEG_ID,
          index: 0,
          title: 'Sell put',
          action: { side: 'sell', right: 'put' },
          wanting: 1,
          price: 100,
        },
        {
          blockId: WHEEL_CALL_LEG_ID,
          index: 1,
          title: 'Sell call',
          action: { side: 'sell', right: 'call' },
          wanting: 1,
          price: 0,
        },
      ],
    });
    expect([...sizing.sizes]).toEqual([
      [WHEEL_CALL_LEG_ID, 1],
      [WHEEL_PUT_LEG_ID, 1],
    ]);
  });

  it('a roll is not an outcome (C3); an order that never filled leaves the unit to try again', () => {
    const def = wheel(1);
    const open = [{ unit: 1, blockId: WHEEL_PUT_LEG_ID, since: AT, open: { attempt: 1, slot: 0 } }];
    const rolled = resolveTracks({
      def,
      tracks: open,
      sales: [sale(WHEEL_PUT_LEG_ID, 1, 1, [{ kind: 'rolled', contracts: 1 }])],
      working: notWorking,
      at: AT,
    });
    expect(rolled.moves).toEqual([]);
    expect(rolled.tracks[0]).toMatchObject({ blockId: WHEEL_PUT_LEG_ID, open: undefined });
    const unfilled = resolveTracks({ def, tracks: open, sales: [], working: notWorking, at: AT });
    expect(unfilled.tracks[0]?.open).toBeUndefined();
    const still = resolveTracks({ def, tracks: open, sales: [], working: () => true, at: AT });
    expect(still.tracks[0]?.open).toEqual({ attempt: 1, slot: 0 });
  });

  it('End retires the unit (C2)', () => {
    const base = wheel(1);
    const def: StrategyDefinition = {
      ...base,
      process: {
        ...base.process!,
        blocks: base.process!.blocks.map((b) =>
          b.id === WHEEL_CALL_LEG_ID ? { ...b, on: { ...b.on, assigned: { kind: 'end' } } } : b,
        ),
      },
    };
    const r = resolveTracks({
      def,
      tracks: [{ unit: 1, blockId: WHEEL_CALL_LEG_ID, since: AT, open: { attempt: 2, slot: 0 } }],
      sales: [sale(WHEEL_CALL_LEG_ID, 2, 1, [{ kind: 'assigned', contracts: 1 }])],
      working: notWorking,
      at: AT,
    });
    expect(r.tracks[0]).toMatchObject({ ended: true, blockId: WHEEL_CALL_LEG_ID });
    expect(r.moves[0]).toMatchObject({ toBlockId: undefined, outcome: 'assigned' });
  });

  it('a run from before P2 gets its tracks from its open sales and the lots it holds', () => {
    const def = wheel(2);
    const tracks = bootstrapTracks({
      def,
      sales: [
        sale(WHEEL_PUT_LEG_ID, 1, 1, [{ kind: 'assigned', contracts: 1 }]),
        sale(WHEEL_PUT_LEG_ID, 2, 1),
      ],
      lotsHeld: 1,
      at: AT,
    });
    expect(tracks.map((t) => [t.blockId, t.open])).toEqual([
      [WHEEL_PUT_LEG_ID, { attempt: 2, slot: 0 }],
      [WHEEL_CALL_LEG_ID, undefined],
    ]);
  });
});

describe('process sizing (§5, C4)', () => {
  it('a Sell Put block waits while the shares use up the units, and says so', () => {
    const s = sizeProcess({
      units: 1,
      sharesHeld: 100,
      callsOpen: 1,
      putsOpen: 0,
      cashAvailable: 100_000,
      wants: [
        {
          blockId: 'p',
          index: 1,
          title: 'Sell put',
          action: { side: 'sell', right: 'put' },
          wanting: 1,
        },
      ],
    });
    expect(s.sizes.size).toBe(0);
    expect(s.why).toEqual([
      'Block 2 (Sell put): 1 unit waits: the 100 shares held use up every unit’s put'.replace(
        '’',
        "'",
      ),
    ]);
  });

  it('a Buy block buys what the cash covers at the ask', () => {
    const s = sizeProcess({
      units: 3,
      sharesHeld: 0,
      callsOpen: 0,
      putsOpen: 0,
      cashAvailable: 500,
      wants: [
        {
          blockId: 'b',
          index: 0,
          title: 'Buy put',
          action: { side: 'buy', right: 'put' },
          wanting: 3,
          price: '2.10',
        },
      ],
    });
    expect(s.sizes.get('b')).toBe(2);
    expect(s.buys).toBe(2);
  });
});

describe('block exits (§2)', () => {
  it('a profit target reads the premium for either side; a DTE close reads the calendar', () => {
    const target = [{ kind: 'optionTarget' as const, id: 't', pct: '100' }];
    const today = '2026-12-01';
    const expiry = '2026-12-18';
    expect(
      blockExitDue({ exits: target, side: 'buy', openPrice: 2, priceNow: 4, expiry, today }),
    ).toEqual({
      kind: 'optionTarget',
      pct: '100',
    });
    expect(
      blockExitDue({ exits: target, side: 'buy', openPrice: 2, priceNow: 3.9, expiry, today }),
    ).toBeUndefined();
    const half = [{ kind: 'optionTarget' as const, id: 't', pct: '50' }];
    expect(
      blockExitDue({ exits: half, side: 'sell', openPrice: 2, priceNow: 1, expiry, today }),
    ).toBeDefined();
    const dte = [{ kind: 'optionDte' as const, id: 'd', days: 17 }];
    expect(
      blockExitDue({ exits: dte, side: 'sell', openPrice: 2, priceNow: undefined, expiry, today }),
    ).toEqual({
      kind: 'optionDte',
      days: 17,
    });
  });
});

describe('long-leg records (N421)', () => {
  const fill = (f: Partial<WheelFill>): WheelFill => ({
    intentId: 'i1',
    instrumentId: 'c1',
    direction: 'buy',
    side: 'buy',
    quantity: 1,
    price: '2.00',
    fee: 0,
    kind: 'trade',
    at: '2026-12-01T15:31:00Z',
    multiplier: 100,
    option: { right: 'put', strike: '95', expiry: '2026-12-04', underlyingId: 'u' },
    phase: 'entry',
    plannedOrderId: 'buy-put',
    attempt: 1,
    ...f,
  });

  it('a buy to open is a long record; the standard expiry close counts as Expired, an exit as sold early', () => {
    const records = wheelSalesFromFills([
      fill({}),
      fill({
        intentId: 'x1',
        direction: 'sell',
        side: 'sell',
        price: '0.40',
        phase: 'flatten',
        plannedOrderId: null,
        closeReason: 'Closed before expiry: the option expires today',
        at: '2026-12-04T20:05:00Z',
      }),
      fill({ intentId: 'i2', at: '2026-12-07T15:31:00Z', instrumentId: 'c2', attempt: 2 }),
      fill({
        intentId: 'x2',
        instrumentId: 'c2',
        direction: 'sell',
        side: 'sell',
        price: '4.50',
        phase: 'flatten',
        closeReason: "Closed early: Block 1 (Buy put)'s profit target of 100% was reached",
        at: '2026-12-08T15:31:00Z',
      }),
    ]);
    expect(records.map((r) => [r.side, r.blockId, r.attempt, r.status, r.closes])).toEqual([
      ['long', 'buy-put', 1, 'expired', [{ kind: 'expired', contracts: '1' }]],
      ['long', 'buy-put', 2, 'sold', [{ kind: 'closedEarly', contracts: '1' }]],
    ]);
    expect(records.map((r) => [r.premium, r.closeCost, r.openPrice])).toEqual([
      ['-200.00', '-40.00', '2'],
      ['-200.00', '-450.00', '2'],
    ]);
    const a = wheelAttribution(records);
    expect([a.longLegs, a.total, a.putPremium]).toEqual(['90.00', '90.00', '0.00']);
    expect(new Decimal(a.total).eq(-200 + 40 - 200 + 450)).toBe(true);
  });

  it('a roll of a sold contract is told apart from a buy-back (C3)', () => {
    const records = wheelSalesFromFills([
      fill({ direction: 'sell', side: 'sell_short', plannedOrderId: 'wheel-put' }),
      fill({
        intentId: 'r1',
        direction: 'buy',
        side: 'buy_to_cover',
        phase: 'flatten',
        price: '0.20',
        closeReason: 'Rolled: the contract has 5 days or fewer to expiry',
      }),
    ]);
    expect(records[0]).toMatchObject({
      side: 'short',
      status: 'bought_back',
      closes: [{ kind: 'rolled' }],
    });
  });
});
