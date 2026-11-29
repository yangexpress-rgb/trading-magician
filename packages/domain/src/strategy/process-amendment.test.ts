import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import {
  addBlockLeg,
  blockOfLeg,
  blockTitle,
  newAssetBlock,
  outcomeWordsOf,
  processBlocks,
  processReach,
  removeBlockLeg,
  removeProcessBlock,
} from './process';
import {
  completeEmptySells,
  moveWords,
  resolveTracks,
  setPosition,
  sizeAssets,
  sizeProcess,
  withLots,
  type ProcessSale,
  type ProcessTrack,
} from './process-run';
import type { ProcessTarget, StrategyDefinition } from './schema';
import { parseDefinition } from './serialize';
import { context, PAPER_ACCOUNT, STOCK_A } from './test-fixtures';
import { validateStrategy } from './validate';
import { newWheelDefinition, WHEEL_CALL_LEG_ID, WHEEL_PUT_LEG_ID } from './wheel';
import { wheelSalesFromFills, assetTradesFromFills, type WheelFill } from './wheel-sales';

/**
 * The process amendment (v0.1, ADR 0128; N424 to N428): leg sets and Asset
 * blocks, the pure part. The worker suite runs AF1 to AF7 on paper.
 */

const AT = '2026-12-01T15:31:00.000Z';
const ctx = context({ optionsTradingEnabled: true });
const codes = (def: StrategyDefinition) => {
  const r = validateStrategy(def, ctx);
  return { errors: r.errors.map((e) => e.code), warnings: r.warnings.map((w) => w.code) };
};
const toBlock = (blockId: string): ProcessTarget => ({ kind: 'block', blockId });
const wheel = (units = 1) =>
  newWheelDefinition({ underlyingId: STOCK_A, accountId: PAPER_ACCOUNT, price: 730, units });
let n = 0;
const ids = () => `id-${++n}`;

/** Block 1 buys a call; a second leg buys a put at the money: a straddle. */
function straddle(): StrategyDefinition {
  const base = wheel();
  const one: StrategyDefinition = removeProcessBlock(base, WHEEL_CALL_LEG_ID);
  const leg = one.entry.orders[0]!;
  const def: StrategyDefinition = {
    ...one,
    entry: {
      ...one.entry,
      orders: [
        {
          ...leg,
          side: 'buy',
          legLabel: 'Buy call',
          option: { ...leg.option!, right: 'call', strikeRule: { type: 'atm' } },
        },
      ],
    },
    process: {
      ...one.process!,
      blocks: [
        {
          id: WHEEL_PUT_LEG_ID,
          exits: [{ kind: 'optionTarget', id: 't', pct: '50' }],
          on: { expired: { kind: 'end' }, closedEarly: { kind: 'repeat' } },
        },
      ],
    },
  };
  return addBlockLeg(def, WHEEL_PUT_LEG_ID, 'put', ids);
}

/** B4's wheel with an exit: Block 2's Expired goes to an Asset Sell block, Filled to Block 1. */
function wheelWithExit(units = 1): StrategyDefinition {
  const def = wheel(units);
  const { block, leg } = newAssetBlock(def, 'sell', () => 'sell-all');
  return {
    ...def,
    entry: { ...def.entry, orders: [...def.entry.orders, leg] },
    process: {
      ...def.process!,
      blocks: [
        ...def.process!.blocks.map((b) =>
          b.id === WHEEL_CALL_LEG_ID ? { ...b, on: { ...b.on, expired: toBlock('sell-all') } } : b,
        ),
        { ...block, on: { filled: toBlock(WHEEL_PUT_LEG_ID) } },
      ],
    },
  };
}

describe('leg sets (A1, N424)', () => {
  it('a straddle is a Buy block of two legs on one expiry rule, with the Buy outcomes', () => {
    const def = straddle();
    const [b] = processBlocks(def);
    expect(b!.legs.map((l) => [l.side, l.option?.right, l.option?.strikeRule])).toEqual([
      ['buy', 'call', { type: 'atm' }],
      ['buy', 'put', { type: 'atm' }],
    ]);
    expect(blockTitle(b!)).toBe('Buy call + put');
    expect(outcomeWordsOf(b!, 'closedEarly')).toBe('When the legs are sold early');
    expect(blockOfLeg(def, b!.legs[1]!.id)).toBe(WHEEL_PUT_LEG_ID);
    expect(codes(def).errors).toEqual([]);
    // It saves and loads as it was.
    expect(parseDefinition(JSON.parse(JSON.stringify(def))).process?.blocks[0]?.legs).toEqual(
      def.process?.blocks[0]?.legs,
    );
    // Removing the added leg leaves a block of one, with no legs list.
    const back = removeBlockLeg(def, WHEEL_PUT_LEG_ID, b!.legs[1]!.id);
    expect(back.process?.blocks[0]?.legs).toBeUndefined();
    expect(back.entry.orders).toHaveLength(1);
  });

  it('AF8 (as amended by the sold-set design, N431): a set with a naked Sell leg, or legs on two expiries, is refused at save', () => {
    const def = straddle();
    const second = def.entry.orders[1]!;
    const sells: StrategyDefinition = {
      ...def,
      entry: {
        ...def.entry,
        orders: [def.entry.orders[0]!, { ...second, side: 'sell_short' }],
      },
    };
    const r = validateStrategy(sells, ctx);
    expect(r.errors.map((e) => e.code)).toContain('process_set_naked_put');
    expect(r.errors.find((e) => e.code === 'process_set_naked_put')?.message).toBe(
      'Block 1 sells more puts than it buys: buy a put for each put the set sells, or sell one put on its own block as a cash-secured put',
    );
    expect(r.errors.find((e) => e.code === 'process_set_naked_put')?.path).toEqual([
      'process',
      'blocks',
      0,
      'legs',
    ]);
    const twoExpiries: StrategyDefinition = {
      ...def,
      entry: {
        ...def.entry,
        orders: [
          def.entry.orders[0]!,
          { ...second, option: { ...second.option!, expiryRule: { targetDte: 60, minDte: 50 } } },
        ],
      },
    };
    expect(codes(twoExpiries).errors).toContain('process_set_expiry');
    // At most 4 legs.
    let big = def;
    for (let i = 0; i < 4; i++) big = addBlockLeg(big, WHEEL_PUT_LEG_ID, 'call', ids);
    expect(big.process?.blocks[0]?.legs).toHaveLength(4);
  });

  it('AF8: a process with no option block is refused at save', () => {
    const def = wheel();
    const { block, leg } = newAssetBlock(def, 'buy', () => 'buy-lot');
    const assetOnly: StrategyDefinition = {
      ...def,
      entry: { ...def.entry, orders: [leg] },
      process: { ...def.process!, blocks: [{ ...block, on: { filled: { kind: 'end' } } }] },
    };
    const r = validateStrategy(assetOnly, ctx);
    expect(r.errors.map((e) => e.code)).toContain('process_no_option_block');
  });

  it('the set outcome: both legs closed by the profit target is Closed early, by the expiry close Expired', () => {
    const def = straddle();
    const [callId, putId] = processBlocks(def)[0]!.legs.map((l) => l.id) as [string, string];
    const tracks: ProcessTrack[] = [
      { unit: 1, blockId: WHEEL_PUT_LEG_ID, since: AT, lots: 0, open: { attempt: 1, slot: 0 } },
    ];
    const sale = (legId: string, kind?: ProcessSale['closes'][number]['kind']): ProcessSale => ({
      blockId: WHEEL_PUT_LEG_ID,
      legId,
      attempt: 1,
      contracts: 1,
      closes: kind ? [{ kind, contracts: 1 }] : [],
    });
    const run = (sales: ProcessSale[], working = () => false) =>
      resolveTracks({ def, tracks, sales, working, at: AT });
    // One leg sold, the other still held: no outcome yet.
    expect(run([sale(callId, 'closedEarly'), sale(putId)]).moves).toEqual([]);
    const early = run([sale(callId, 'closedEarly'), sale(putId, 'closedEarly')]);
    expect(early.moves).toEqual([
      {
        unit: 1,
        fromBlockId: WHEEL_PUT_LEG_ID,
        toBlockId: WHEEL_PUT_LEG_ID,
        outcome: 'closedEarly',
        repeat: true,
      },
    ]);
    const expired = run([sale(callId, 'expired'), sale(putId, 'expired')]);
    expect(expired.moves[0]).toMatchObject({ outcome: 'expired', toBlockId: undefined });
    expect(expired.tracks[0]?.ended).toBe(true);
    // D3: the set rolled is no outcome; the unit stays to open the set again.
    const rolled = run([sale(callId, 'rolled'), sale(putId, 'rolled')]);
    expect(rolled.moves).toEqual([]);
    expect(rolled.tracks[0]).toMatchObject({ blockId: WHEEL_PUT_LEG_ID, open: undefined });
  });

  it('D4: a set that filled partly holds the filled leg, tops up the other, and fires no outcome', () => {
    const def = straddle();
    const [callId, putId] = processBlocks(def)[0]!.legs.map((l) => l.id) as [string, string];
    const tracks: ProcessTrack[] = [
      { unit: 1, blockId: WHEEL_PUT_LEG_ID, since: AT, lots: 0, open: { attempt: 1, slot: 0 } },
    ];
    const held: ProcessSale = {
      blockId: WHEEL_PUT_LEG_ID,
      legId: callId,
      attempt: 1,
      contracts: 1,
      closes: [],
    };
    const partly = resolveTracks({ def, tracks, sales: [held], working: () => false, at: AT });
    expect(partly.moves).toEqual([]);
    expect(partly.tracks[0]?.open).toEqual({ attempt: 1, slot: 0, topUp: [putId] });
    // The put placed again next pass (attempt 2) is working: held, nothing topped up twice.
    const placed = [
      {
        ...partly.tracks[0]!,
        open: { attempt: 1, slot: 0, legs: { [putId]: { attempt: 2, slot: 0 } } },
      },
    ];
    const waiting = resolveTracks({
      def,
      tracks: placed,
      sales: [held],
      working: (leg, attempt) => leg === putId && attempt === 2,
      at: AT,
    });
    expect(waiting.tracks[0]?.open?.topUp).toBeUndefined();
    // Filled: the set is whole and open; closes then end it as usual.
    const whole = resolveTracks({
      def,
      tracks: placed,
      sales: [
        held,
        { blockId: WHEEL_PUT_LEG_ID, legId: putId, attempt: 2, contracts: 1, closes: [] },
      ],
      working: () => false,
      at: AT,
    });
    expect(whole.tracks[0]?.open).toMatchObject({ attempt: 1, topUp: undefined });
    // The filled leg closed (expiry) before the set was whole: no outcome, the block opens it again.
    const gone = resolveTracks({
      def,
      tracks,
      sales: [{ ...held, closes: [{ kind: 'expired', contracts: 1 }] }],
      working: () => false,
      at: AT,
    });
    expect(gone.moves).toEqual([]);
    expect(gone.tracks[0]?.open).toBeUndefined();
  });

  it("the set's exit reads its combined value", () => {
    const p = setPosition([
      { openPrice: '2.00', priceNow: '3.40' },
      { openPrice: '2.00', priceNow: '0.60' },
    ]);
    expect([p.openPrice.toString(), p.priceNow?.toString()]).toEqual(['4', '4']);
    expect(setPosition([{ openPrice: 1, priceNow: undefined }]).priceNow).toBeUndefined();
  });
});

describe('Asset blocks (B1 to B3, N426 to N428)', () => {
  it('an Asset Sell block: its words, outcome, and the reach of shares', () => {
    const def = wheelWithExit();
    const b = processBlocks(def)[2]!;
    expect(blockTitle(b)).toBe('Sell shares');
    expect(outcomeWordsOf(b, 'filled')).toBe('When the shares are sold');
    expect(codes(def).errors).toEqual([]);
    // After the Asset Sell the unit holds nothing again at Block 1.
    expect(processReach(def).reached).toContainEqual({ blockId: 'sell-all', holding: true });
    expect(processReach(def).reached).not.toContainEqual({
      blockId: WHEEL_PUT_LEG_ID,
      holding: true,
    });
  });

  it('warns where an Asset Sell can be reached holding nothing, and an Asset Buy holding a lot', () => {
    const def = wheel();
    const { block, leg } = newAssetBlock(def, 'sell', () => 'sell-all');
    // Block 1's Expired goes straight to the Asset Sell: reached holding nothing.
    const early: StrategyDefinition = {
      ...def,
      entry: { ...def.entry, orders: [...def.entry.orders, leg] },
      process: {
        ...def.process!,
        blocks: [
          ...def.process!.blocks.map((b) =>
            b.id === WHEEL_PUT_LEG_ID ? { ...b, on: { ...b.on, expired: toBlock('sell-all') } } : b,
          ),
          { ...block, on: { filled: toBlock(WHEEL_PUT_LEG_ID) } },
        ],
      },
    };
    expect(codes(early).warnings).toContain('process_asset_sell_empty');
    const buy = newAssetBlock(def, 'buy', () => 'buy-lot');
    const twice: StrategyDefinition = {
      ...def,
      entry: { ...def.entry, orders: [...def.entry.orders, buy.leg] },
      process: {
        ...def.process!,
        blocks: [
          ...def.process!.blocks.map((b) =>
            b.id === WHEEL_CALL_LEG_ID ? { ...b, on: { ...b.on, expired: toBlock('buy-lot') } } : b,
          ),
          { ...buy.block, on: { filled: { kind: 'repeat' } } },
        ],
      },
    };
    expect(codes(twice).warnings).toContain('process_asset_buy_cash');
  });

  it('the lot ledger (D1): an assignment adds the unit a lot, a call-away and an Asset Sell take it', () => {
    const def = wheelWithExit(2);
    const tracks: ProcessTrack[] = [
      { unit: 1, blockId: WHEEL_PUT_LEG_ID, since: AT, lots: 0, open: { attempt: 1, slot: 0 } },
      {
        unit: 2,
        blockId: 'sell-all',
        since: AT,
        lots: 1,
        open: { attempt: 2, slot: 0, asset: { shares: 100, done: 0 } },
      },
    ];
    const r = resolveTracks({
      def,
      tracks,
      sales: [
        {
          blockId: WHEEL_PUT_LEG_ID,
          attempt: 1,
          contracts: 1,
          closes: [{ kind: 'assigned', contracts: 1 }],
        },
      ],
      working: () => false,
      assetFilled: (blockId, attempt) => (blockId === 'sell-all' && attempt === 2 ? 100 : 0),
      at: AT,
    });
    expect(r.tracks.map((t) => [t.unit, t.blockId, t.lots])).toEqual([
      [1, WHEEL_CALL_LEG_ID, 1],
      [2, WHEEL_PUT_LEG_ID, 0],
    ]);
    expect(r.moves[1]).toMatchObject({ outcome: 'filled', toBlockId: WHEEL_PUT_LEG_ID });
  });

  it('D5: a market order that fills partly keeps the block current; the remainder goes next decision', () => {
    const def = wheelWithExit();
    const tracks: ProcessTrack[] = [
      {
        unit: 1,
        blockId: 'sell-all',
        since: AT,
        lots: 1,
        open: { attempt: 3, slot: 0, asset: { shares: 100, done: 0 } },
      },
    ];
    const part = resolveTracks({
      def,
      tracks,
      sales: [],
      working: () => false,
      assetFilled: () => 40,
      at: AT,
    });
    expect(part.moves).toEqual([]);
    expect(part.tracks[0]?.open).toEqual({ attempt: 0, slot: 0, asset: { shares: 100, done: 40 } });
    // The remainder of 60 placed and filled: Filled once the whole lot has moved.
    const rest = resolveTracks({
      def,
      tracks: [
        { ...part.tracks[0]!, open: { attempt: 4, slot: 0, asset: { shares: 100, done: 40 } } },
      ],
      sales: [],
      working: () => false,
      assetFilled: (_b, attempt) => (attempt === 4 ? 60 : 0),
      at: AT,
    });
    expect(rest.moves[0]).toMatchObject({ outcome: 'filled' });
    expect(rest.tracks[0]?.lots).toBe(0);
  });

  it('AF4 (as rewritten): unit 2 sells exactly its own 100; the safety check waits if the ledger ever claims more', () => {
    const want = {
      blockId: 'sell-all',
      index: 2,
      title: 'Sell shares',
      side: 'sell' as const,
      units: [{ unit: 2, shares: 100 }],
    };
    // 200 held, unit 1's 100 under an open call.
    const r = sizeAssets({
      sharesHeld: 200,
      callsOpen: 1,
      cashAvailable: 0,
      price: 50,
      wants: [want],
      units: 2,
    });
    expect(r.orders).toEqual([{ blockId: 'sell-all', unit: 2, shares: 100 }]);
    // A ledger claiming shares the call covers: nothing is sold, and the Why line says so.
    const bad = sizeAssets({
      sharesHeld: 100,
      callsOpen: 1,
      cashAvailable: 0,
      price: 50,
      wants: [want],
      units: 2,
    });
    expect(bad.orders).toEqual([]);
    expect(bad.why).toEqual([
      'Block 3 (Sell shares): unit 2 waits: of the 100 shares held, 100 cover open calls, so selling 100 would leave a call uncovered',
    ]);
  });

  it('B2: a Buy fires only when the cash covers the whole lot with slippage', () => {
    const want = {
      blockId: 'buy-lot',
      index: 0,
      title: 'Buy shares',
      side: 'buy' as const,
      units: [{ unit: 1, shares: 100 }],
    };
    // $5,000 at $50: 100 × 50.025 = $5,002.50 is not covered.
    const short = sizeAssets({
      sharesHeld: 0,
      callsOpen: 0,
      cashAvailable: 5000,
      price: 50,
      wants: [want],
      units: 1,
    });
    expect(short.orders).toEqual([]);
    expect(short.why).toEqual([
      "Block 1 (Buy shares): the run waits: cash available of $5,000.00 doesn't cover 100 shares at $50.00 ($5,002.50 with slippage)",
    ]);
    const enough = sizeAssets({
      sharesHeld: 0,
      callsOpen: 0,
      cashAvailable: 5003,
      price: 50,
      wants: [want],
      units: 1,
    });
    expect(enough.orders).toHaveLength(1);
    expect(enough.cashLeft.toFixed(2)).toBe('0.50');
  });

  it('AF5 (pure): a unit at an Asset Sell holding no lots completes Filled with the B3 Why line', () => {
    const def = wheelWithExit();
    const r = completeEmptySells({
      def,
      tracks: [{ unit: 1, blockId: 'sell-all', since: AT, lots: 0 }],
      at: AT,
    });
    expect(r.why).toEqual(['Block 3 (Sell shares): held no shares; nothing to sell']);
    expect(r.moves).toEqual([
      {
        unit: 1,
        fromBlockId: 'sell-all',
        toBlockId: WHEEL_PUT_LEG_ID,
        outcome: 'filled',
        repeat: false,
        note: 'held no shares; nothing to sell',
      },
    ]);
    expect(r.tracks[0]).toMatchObject({ blockId: WHEEL_PUT_LEG_ID, lots: 0 });
    expect(moveWords(def, r.moves[0]!, 1)).toBe(
      'Block 3 (Sell shares) held no shares; nothing to sell, so the run moves to Block 1 (Sell put).',
    );
  });

  it('a Sell Call unit with no lot of its own waits; runs from before the amendment get their lots from the book', () => {
    const s = sizeProcess({
      units: 2,
      sharesHeld: 100,
      callsOpen: 0,
      putsOpen: 0,
      cashAvailable: 0,
      wants: [
        {
          blockId: 'c',
          index: 1,
          title: 'Sell call',
          action: { side: 'sell', right: 'call' },
          wanting: 2,
          covered: 1,
          price: 0,
        },
      ],
    });
    expect(s.sizes.get('c')).toBe(1);
    expect(s.why).toEqual([
      'Block 2 (Sell call): 1 unit waits: it holds no shares of its own to cover a call',
    ]);
    const def = wheel(2);
    const lots = withLots(
      def,
      [
        { unit: 1, blockId: WHEEL_PUT_LEG_ID, since: AT },
        { unit: 2, blockId: WHEEL_CALL_LEG_ID, since: AT },
      ],
      1,
    );
    expect(lots.map((t) => t.lots)).toEqual([0, 1]);
  });

  it("asset trades: an Asset Sell's fill less the shares' average cost then", () => {
    const share = (f: Partial<WheelFill>): WheelFill => ({
      intentId: 'a',
      instrumentId: 'u',
      direction: 'buy',
      side: 'buy',
      quantity: 100,
      price: '50',
      fee: 0,
      kind: 'trade',
      at: '2026-12-01T15:31:00Z',
      multiplier: 1,
      option: null,
      phase: 'entry',
      plannedOrderId: 'buy-lot',
      attempt: 1,
      ...f,
    });
    const fills = [
      share({}),
      // An assignment's shares (not an Asset fill) move the average cost too.
      share({
        intentId: 'b',
        price: '40',
        phase: 'flatten',
        plannedOrderId: null,
        kind: 'assignment',
        at: '2026-12-02T15:31:00Z',
      }),
      share({
        intentId: 'c',
        direction: 'sell',
        side: 'sell',
        quantity: 100,
        price: '48',
        plannedOrderId: 'sell-all',
        at: '2026-12-03T15:31:00Z',
        fee: '0.10',
      }),
    ];
    const t = assetTradesFromFills(fills);
    // Average cost 45: the sale makes (48 − 45) × 100 − 0.10.
    expect(t.pl).toBe('299.90');
    expect(t.trades.map((x) => [x.side, x.blockId, x.shares, x.pl])).toEqual([
      ['buy', 'buy-lot', '100', null],
      ['sell', 'sell-all', '100', '299.90'],
    ]);
    expect(new Decimal(wheelSalesFromFills(fills).length).toNumber()).toBe(0);
  });
});
