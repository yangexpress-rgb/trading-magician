import { describe, expect, it } from 'vitest';
import {
  addBlockLeg,
  blockActionWords,
  changeBlockAction,
  isSoldSet,
  outcomesOf,
  outcomeWordsOf,
  processBlocks,
  processReach,
  removeBlockLeg,
  removeProcessBlock,
  setLegSide,
} from './process';
import {
  outcomePastWords,
  resolveTracks,
  setPosition,
  sizeProcess,
  trackWaitWords,
  unsettledShares,
  type ProcessSale,
  type ProcessTrack,
} from './process-run';
import { assetTradesFromFills, wheelSalesFromFills, type WheelFill } from './wheel-sales';
import type { StrategyDefinition } from './schema';
import { parseDefinition } from './serialize';
import { context, CAPS, PAPER_ACCOUNT, STOCK_A } from './test-fixtures';
import { validateStrategy } from './validate';
import { newWheelDefinition, WHEEL_CALL_LEG_ID, WHEEL_DEFAULTS, WHEEL_PUT_LEG_ID } from './wheel';

/**
 * Sold sets, SS1 (sold-set design v0.1, accepted by Yong 2026-11-29; N431,
 * N432): a set may sell legs, defined risk only, on a spreads account; the
 * shares an assigned put delivers are sold or held; sold sets save but don't
 * start until SS2. SF8 is the validation fixture.
 */

const ctx = context({ optionsTradingEnabled: true });
const codes = (def: StrategyDefinition, c = ctx) => {
  const r = validateStrategy(def, c);
  return { errors: r.errors.map((e) => e.code), warnings: r.warnings.map((w) => w.code) };
};
let n = 0;
const ids = () => `leg-${++n}`;

/** One block: Sell put + Buy put, a put credit spread. */
function putSpread(): StrategyDefinition {
  const one = removeProcessBlock(
    newWheelDefinition({ underlyingId: STOCK_A, accountId: PAPER_ACCOUNT, price: 730 }),
    WHEEL_CALL_LEG_ID,
  );
  return addBlockLeg(one, WHEEL_PUT_LEG_ID, 'put', ids, 'buy');
}

/** Sell put + Buy put + Sell call + Buy call: an iron condor. */
function condor(): StrategyDefinition {
  const a = addBlockLeg(putSpread(), WHEEL_PUT_LEG_ID, 'call', ids, 'sell');
  return addBlockLeg(a, WHEEL_PUT_LEG_ID, 'call', ids, 'buy');
}

const block = (def: StrategyDefinition) => processBlocks(def)[0]!;

describe('sold sets in a block (SS1, N431)', () => {
  it('a put credit spread is a sold set with three outcomes, Assigned among them', () => {
    const def = putSpread();
    const b = block(def);
    expect(isSoldSet(b)).toBe(true);
    expect(blockActionWords(b)).toBe('Sell put + Buy put');
    expect(outcomesOf(b)).toEqual(['expired', 'assigned', 'closedEarly']);
    expect(outcomeWordsOf(b, 'expired')).toBe('When the legs reach expiry');
    expect(outcomeWordsOf(b, 'assigned')).toBe('When a leg is assigned');
    expect(outcomeWordsOf(b, 'closedEarly')).toBe('When the legs are closed early');
    expect(outcomePastWords(b, 'assigned')).toBe('a leg of the set was assigned');
    // The single Sell put's Assigned is kept where it led.
    expect(b.block.on.assigned).toEqual({ kind: 'block', blockId: WHEEL_CALL_LEG_ID });
    // It saves and loads as it was.
    expect(parseDefinition(JSON.parse(JSON.stringify(def))).process?.blocks[0]).toEqual(b.block);
  });

  it('SF8: defined risk saves and starts (SS2 lifted the Start guard); a naked leg in a set is refused', () => {
    const spread = codes(putSpread()).errors;
    // Its Assigned still leads to the removed call block; nothing else stops it.
    expect(spread).toEqual(['process_transition_target']);
    expect(spread).not.toContain('process_set_naked_put');
    expect(spread).not.toContain('process_set_sell');
    const ic = codes(condor()).errors;
    expect(ic.filter((c) => c.startsWith('process_set_naked'))).toEqual([]);
    expect(blockActionWords(block(condor()))).toBe('Sell put + Buy put + Sell call + Buy call');

    // The put's long leg sold too: two puts sold, none bought.
    const def = putSpread();
    const second = block(def).legs[1]!.id;
    const naked = setLegSide(def, WHEEL_PUT_LEG_ID, second, 'sell');
    expect(codes(naked).errors).toContain('process_set_naked_put');
    // A call sold with no call bought.
    const call = addBlockLeg(putSpread(), WHEEL_PUT_LEG_ID, 'call', ids, 'sell');
    const r = validateStrategy(call, ctx);
    expect(r.errors.map((e) => e.code)).toContain('process_set_naked_call');
    expect(r.errors.find((e) => e.code === 'process_set_naked_call')?.message).toBe(
      'Block 1 sells more calls than it buys, so its loss has no limit as the price rises: buy a call for each call the set sells',
    );
  });

  it('SF8: a sold set needs a spreads account (options level 3)', () => {
    const level2 = context({
      optionsTradingEnabled: true,
      accounts: new Map([
        [
          PAPER_ACCOUNT,
          {
            nickname: 'Paper',
            mode: 'paper',
            isActive: true,
            capabilities: { ...CAPS, optionsLevel: 2 },
          },
        ],
      ]),
    });
    expect(codes(putSpread(), level2).errors).toContain('options_level');
    // A bought set needs level 2 only, as before.
    const bought = setLegSide(putSpread(), WHEEL_PUT_LEG_ID, WHEEL_PUT_LEG_ID, 'buy');
    expect(isSoldSet(block(bought))).toBe(false);
    expect(codes(bought, level2).errors).not.toContain('options_level');
  });

  it('a leg’s side follows the editor; Assigned and the shares’ choice follow the legs', () => {
    const def = { ...putSpread() };
    const p = def.process!;
    const held: StrategyDefinition = {
      ...def,
      process: { ...p, blocks: [{ ...p.blocks[0]!, assignedShares: 'hold' }] },
    };
    expect(codes(held).errors).not.toContain('process_assigned_shares');
    // Every leg bought: no Assigned, no shares' choice.
    const bought = setLegSide(held, WHEEL_PUT_LEG_ID, WHEEL_PUT_LEG_ID, 'buy');
    expect(block(bought).block.on.assigned).toBeUndefined();
    expect(block(bought).block.assignedShares).toBeUndefined();
    expect(outcomesOf(block(bought))).toEqual(['expired', 'closedEarly']);
    // Sold again: Assigned comes back, repeating the block until chosen.
    const sold = setLegSide(bought, WHEEL_PUT_LEG_ID, WHEEL_PUT_LEG_ID, 'sell');
    expect(block(sold).block.on.assigned).toEqual({ kind: 'repeat' });
    // Back to one leg: a single Sell put, no shares' choice (it always holds).
    const one = removeBlockLeg(held, WHEEL_PUT_LEG_ID, block(held).legs[1]!.id);
    expect(block(one).block.legs).toBeUndefined();
    expect(block(one).block.assignedShares).toBeUndefined();
    expect(block(one).block.on.assigned).toBeDefined();
    // The choice set on a block that isn't a sold set is refused.
    const wrong: StrategyDefinition = {
      ...one,
      process: {
        ...one.process!,
        blocks: [{ ...one.process!.blocks[0]!, assignedShares: 'sell' }],
      },
    };
    expect(codes(wrong).errors).toContain('process_assigned_shares');
  });

  it('changing a set’s first leg keeps its other legs; an Asset block drops them', () => {
    const def = putSpread();
    const call = changeBlockAction(
      def,
      WHEEL_PUT_LEG_ID,
      { kind: 'option', side: 'sell', right: 'call' },
      WHEEL_DEFAULTS.put,
    );
    expect(block(call).legs).toHaveLength(2);
    expect(blockActionWords(block(call))).toBe('Sell call + Buy put');
    const asset = changeBlockAction(
      def,
      WHEEL_PUT_LEG_ID,
      { kind: 'asset', side: 'buy' },
      WHEEL_DEFAULTS.put,
    );
    expect(block(asset).block.legs).toBeUndefined();
    expect(block(asset).block.assignedShares).toBeUndefined();
  });

  it('holding a sold set’s put shares reaches the next block holding a lot (D1)', () => {
    const def = putSpread();
    const p = def.process!;
    const sell = processReach(def).reached;
    expect(sell.every((r) => !r.holding)).toBe(true);
    const held: StrategyDefinition = {
      ...def,
      process: {
        ...p,
        blocks: [
          {
            ...p.blocks[0]!,
            assignedShares: 'hold',
            on: { ...p.blocks[0]!.on, assigned: { kind: 'end' } },
          },
        ],
      },
    };
    expect(processReach(held).endHolding).toEqual([
      { fromBlockId: WHEEL_PUT_LEG_ID, outcome: 'assigned' },
    ]);
    expect(codes(held).warnings).toContain('process_end_holding');
  });

  it('the Wheel preset is unchanged', () => {
    const w = newWheelDefinition({ underlyingId: STOCK_A, accountId: PAPER_ACCOUNT, price: 730 });
    const c = codes(w);
    expect(c.errors).toEqual([]);
    expect(processBlocks(w).map((b) => outcomesOf(b))).toEqual([
      ['expired', 'assigned', 'closedEarly'],
      ['expired', 'assigned', 'closedEarly'],
    ]);
  });
});

describe('sold sets on paper, the domain (SS2, N433 to N436)', () => {
  const def = putSpread();
  const longId = block(def).legs[1]!.id;
  const at = '2026-12-01T15:00:00.000Z';
  const open: ProcessTrack = {
    unit: 1,
    blockId: WHEEL_PUT_LEG_ID,
    since: at,
    lots: 0,
    open: { attempt: 3, slot: 0 },
  };
  const sale = (legId: string, closes: ProcessSale['closes'] = []): ProcessSale => ({
    blockId: WHEEL_PUT_LEG_ID,
    legId,
    attempt: 3,
    contracts: 1,
    closes,
  });
  const resolve = (
    sales: ProcessSale[],
    track: ProcessTrack = open,
    d: StrategyDefinition = def,
    filled = 0,
  ) =>
    resolveTracks({
      def: d,
      tracks: [track],
      sales,
      working: () => false,
      assetFilled: () => filled,
      at,
    });

  it('a whole set held is no outcome; both legs closed early, Closed early; at the expiry close, Expired; rolled, none', () => {
    expect(resolve([sale(WHEEL_PUT_LEG_ID), sale(longId)]).moves).toEqual([]);
    const early = resolve([
      sale(WHEEL_PUT_LEG_ID, [{ kind: 'closedEarly', contracts: 1 }]),
      sale(longId, [{ kind: 'closedEarly', contracts: 1 }]),
    ]);
    expect(early.moves.map((m) => m.outcome)).toEqual(['closedEarly']);
    const expiry = resolve([
      sale(WHEEL_PUT_LEG_ID, [{ kind: 'expired', contracts: 1 }]),
      sale(longId, [{ kind: 'expired', contracts: 1 }]),
    ]);
    expect(expiry.moves.map((m) => m.outcome)).toEqual(['expired']);
    const rolled = resolve([
      sale(WHEEL_PUT_LEG_ID, [{ kind: 'rolled', contracts: 1 }]),
      sale(longId, [{ kind: 'rolled', contracts: 1 }]),
    ]);
    expect(rolled.moves).toEqual([]);
    expect(rolled.tracks[0]?.open).toBeUndefined();
  });

  it('SF3 in the domain: the assigned put breaks the set; Assigned only once the long is closed and the 100 shares are sold', () => {
    const assigned = sale(WHEEL_PUT_LEG_ID, [{ kind: 'assigned', contracts: 1 }]);
    const broken = resolve([assigned, sale(longId)]);
    expect(broken.moves).toEqual([]);
    expect(broken.tracks[0]?.open?.broken).toEqual({ shares: 100, lots: 0 });
    expect(unsettledShares(broken.tracks[0]?.open)).toBe(100);
    expect(trackWaitWords(def, broken.tracks[0]!)).toBe(
      'A leg of the set was assigned: the rest of the set closes, short legs first, and the 100 shares it delivered are sold',
    );
    // The long is closed (Closed early), the shares not yet sold: still no move.
    const longGone = sale(longId, [{ kind: 'closedEarly', contracts: 1 }]);
    expect(resolve([assigned, longGone], broken.tracks[0]).moves).toEqual([]);
    // The share order placed and filled: Assigned, whatever became of the long (O294).
    const placed: ProcessTrack = {
      ...broken.tracks[0]!,
      open: {
        ...broken.tracks[0]!.open!,
        broken: { shares: 100, lots: 0, settle: { attempt: 4, done: 0 } },
      },
    };
    const done = resolve([assigned, longGone], placed, def, 100);
    expect(done.moves.map((m) => [m.outcome, m.toBlockId])).toEqual([
      ['assigned', WHEEL_CALL_LEG_ID],
    ]);
    expect(done.tracks[0]).toMatchObject({ blockId: WHEEL_CALL_LEG_ID, lots: 0 });
    // Part of the shares sold: the rest goes again.
    const part = resolve([assigned, longGone], placed, def, 40);
    expect(part.tracks[0]?.open?.broken?.settle).toEqual({ attempt: 0, done: 40 });
    expect(unsettledShares(part.tracks[0]?.open)).toBe(60);
  });

  it('Hold the shares: the lot is the unit’s once the long is closed (D1); a call assigned is always bought back (O295)', () => {
    const p = def.process!;
    const held: StrategyDefinition = {
      ...def,
      process: {
        ...p,
        blocks: [{ ...p.blocks[0]!, assignedShares: 'hold' }, ...p.blocks.slice(1)],
      },
    };
    const assigned = sale(WHEEL_PUT_LEG_ID, [{ kind: 'assigned', contracts: 1 }]);
    const first = resolve([assigned, sale(longId)], open, held);
    expect(first.tracks[0]?.open?.broken).toEqual({ shares: 0, lots: 1 });
    expect(trackWaitWords(held, first.tracks[0]!)).toBe(
      "A leg of the set was assigned: the rest of the set closes, short legs first; the shares it delivered are kept as the unit's lot",
    );
    const moved = resolve(
      [assigned, sale(longId, [{ kind: 'closedEarly', contracts: 1 }])],
      first.tracks[0],
      held,
    );
    expect(moved.tracks[0]).toMatchObject({ blockId: WHEEL_CALL_LEG_ID, lots: 1 });
    // A call credit spread's short call assigned: −100 to buy back, hold or not.
    const calls = setLegSide(
      changeBlockAction(
        held,
        WHEEL_PUT_LEG_ID,
        { kind: 'option', side: 'sell', right: 'call' },
        WHEEL_DEFAULTS.put,
      ),
      WHEEL_PUT_LEG_ID,
      longId,
      'buy',
    );
    const callLong = processBlocks(calls)[0]!.legs[1]!;
    const callDef: StrategyDefinition = {
      ...calls,
      entry: {
        ...calls.entry,
        orders: calls.entry.orders.map((o) =>
          o.id === callLong.id ? { ...o, option: { ...o.option!, right: 'call' } } : o,
        ),
      },
    };
    expect(blockActionWords(block(callDef))).toBe('Sell call + Buy call');
    const short = resolve([assigned, sale(longId)], open, callDef);
    expect(short.tracks[0]?.open?.broken).toEqual({ shares: -100, lots: 0 });
    expect(trackWaitWords(callDef, short.tracks[0]!)).toBe(
      'A leg of the set was assigned: the rest of the set closes, short legs first, and the 100 shares it took are bought back',
    );
  });

  it('SF9 in the domain: a sold set is bounded by the cash at its reserve only, with a Why line', () => {
    const sizing = sizeProcess({
      units: 2,
      sharesHeld: 0,
      callsOpen: 0,
      putsOpen: 0,
      cashAvailable: 450,
      wants: [
        {
          blockId: 'b1',
          index: 0,
          title: 'Sell put + Buy put',
          action: { side: 'sell', right: 'put' },
          wanting: 2,
          price: 3,
          reserve: true,
        },
      ],
    });
    expect(sizing.sizes.get('b1')).toBe(1);
    expect(sizing.sets).toBe(1);
    expect(sizing.puts).toBe(0);
    expect(sizing.why).toEqual([
      "Block 1 (Sell put + Buy put): sized 1 set of 2: cash available of $450.00 covers 1 at the set's reserve of $300.00 each",
    ]);
    expect(sizing.cashLeft.toString()).toBe('150');
  });

  it('O296: a sold set’s target reads the credit captured; a debit set reads as bought', () => {
    // Credit 0.60 (3.00 − 2.40), costs 0.20 to close: 0.40 of 0.60 captured.
    expect(
      setPosition([
        { openPrice: '3', priceNow: '0.5', sign: -1 },
        { openPrice: '2.4', priceNow: '0.3', sign: 1 },
      ]),
    ).toMatchObject({ side: 'sell' });
    const credit = setPosition([
      { openPrice: '3', priceNow: '0.5', sign: -1 },
      { openPrice: '2.4', priceNow: '0.3', sign: 1 },
    ]);
    expect([credit.openPrice.toString(), credit.priceNow?.toString()]).toEqual(['0.6', '0.2']);
    const debit = setPosition([
      { openPrice: '1', priceNow: '0.5', sign: -1 },
      { openPrice: '2.4', priceNow: '3', sign: 1 },
    ]);
    expect([debit.side, debit.openPrice.toString(), debit.priceNow?.toString()]).toEqual([
      'buy',
      '1.4',
      '2.5',
    ]);
    // A bought set as before.
    expect(setPosition([{ openPrice: '1', priceNow: '2' }]).side).toBe('buy');
  });

  it('O293 and O295 in the sales: the expiry-day close of a sold leg is Expired; a call’s shares bought back realise the strike less the fill', () => {
    const base = {
      fee: '0',
      multiplier: '100',
      at: '2026-12-01T15:00:00.000Z',
    };
    const put = { right: 'put' as const, strike: '100', expiry: '2026-12-04', underlyingId: 'u' };
    const fills: WheelFill[] = [
      {
        ...base,
        intentId: 'o',
        instrumentId: 'p',
        direction: 'sell',
        side: 'sell_short',
        quantity: 1,
        price: '2',
        kind: 'trade',
        option: put,
        phase: 'entry',
        plannedOrderId: 'b',
        attempt: 1,
      },
      {
        ...base,
        at: '2026-12-04T20:05:00.000Z',
        intentId: 'c',
        instrumentId: 'p',
        direction: 'buy',
        side: 'buy_to_cover',
        quantity: 1,
        price: '0.1',
        kind: 'trade',
        option: put,
        closeReason: 'Closed before expiry: the option expires today',
      },
    ];
    expect(wheelSalesFromFills(fills)[0]?.closes).toEqual([{ kind: 'expired', contracts: '1' }]);
    const shares: WheelFill[] = [
      {
        ...base,
        intentId: 'a',
        instrumentId: 'u',
        direction: 'sell',
        side: 'sell_short',
        quantity: 100,
        price: '105',
        kind: 'assignment',
        option: null,
      },
      {
        ...base,
        at: '2026-12-01T15:01:00.000Z',
        intentId: 'b',
        instrumentId: 'u',
        direction: 'buy',
        side: 'buy',
        quantity: 100,
        price: '107',
        fee: '1',
        kind: 'trade',
        option: null,
        phase: 'entry',
        plannedOrderId: 'b',
        attempt: 2,
      },
    ];
    const trades = assetTradesFromFills(shares);
    expect(trades.pl).toBe('-201.00');
    expect(trades.trades[0]).toMatchObject({ side: 'buy', basis: '105.0000', pl: '-201.00' });
  });
});
