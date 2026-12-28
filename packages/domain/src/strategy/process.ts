import { shownPct } from '../decimals';
import Decimal from 'decimal.js';
import { optionStressLoss, UNDEFINED_RISK_STRESS_MOVE } from '../options/reserve';
import { randomId, type IdFactory } from './ids';
import {
  PROCESS_MAX_BLOCKS,
  PROCESS_MAX_SET_LEGS,
  type ConditionNode,
  type OptionLeg,
  type PlannedOrder,
  type ProcessBlock,
  type ProcessTarget,
  type StrategyDefinition,
} from './schema';
import type { ValidationAdd } from './validate';

/**
 * Options processes (process brief v0.1, ADR 0127; N417 to N419): a list of
 * blocks, each one options leg of the Entry, and where each block's outcome
 * leads. The Wheel is the preset: Block 1 sells puts, an assigned put moves
 * the unit to Block 2, which sells calls against the shares, and a call-away
 * moves it back to Block 1.
 *
 * The amendment (v0.1, ADR 0128; N424 to N428) adds leg sets, a Buy block of
 * up to 4 options legs opened and closed together, and Asset blocks, which buy
 * one 100-share lot for the unit or sell every lot it holds; their one
 * outcome is Filled.
 */

export type ProcessOutcome = 'expired' | 'assigned' | 'closedEarly' | 'filled';
export type BlockAction = { side: 'sell' | 'buy'; right: 'put' | 'call' };
export type AssetSide = 'buy' | 'sell';

export const isProcess = (def: Pick<StrategyDefinition, 'process'>): boolean =>
  def.process !== undefined;

/** A block with its Entry legs. */
export interface BlockWithLeg {
  block: ProcessBlock;
  index: number;
  /** The leg keyed by the block's id: its first. */
  leg: PlannedOrder | undefined;
  /** Every leg of the set, in order (one for most blocks); missing ones left out. */
  legs: PlannedOrder[];
}

/** The ids of a block's legs: `legs`, or the block's own id (N424). */
export const blockLegIds = (block: Pick<ProcessBlock, 'id' | 'legs'>): string[] =>
  block.legs ?? [block.id];

export function processBlocks(def: StrategyDefinition): BlockWithLeg[] {
  return (def.process?.blocks ?? []).map((block, index) => ({
    block,
    index,
    leg: def.entry.orders.find((o) => o.id === block.id),
    legs: blockLegIds(block)
      .map((id) => def.entry.orders.find((o) => o.id === id))
      .filter((o): o is PlannedOrder => o !== undefined),
  }));
}

/** The block a leg belongs to. */
export function blockOfLeg(def: StrategyDefinition, legId: string | null): string | null {
  if (!legId) return null;
  return (def.process?.blocks ?? []).find((b) => blockLegIds(b).includes(legId))?.id ?? legId;
}

/** A set of two or more legs (N424). */
export const isLegSet = (b: Pick<BlockWithLeg, 'block'>): boolean =>
  blockLegIds(b.block).length > 1;

/** A set that sells at least one of its legs: a credit spread, an iron condor (N431). */
export const isSoldSet = (b: Pick<BlockWithLeg, 'block' | 'legs'>): boolean =>
  isLegSet(b) && b.legs.some((l) => l.side === 'sell_short');

/**
 * A block whose position is sold (N640): a single Sell Put or Sell Call, or a
 * sold set. The credit-multiple stop (N565) is for these.
 */
export const isSoldBlock = (b: Pick<BlockWithLeg, 'block' | 'legs'>): boolean =>
  !isAssetBlock(b) && b.legs.some((l) => l.side === 'sell_short');

/**
 * N648: a block that sells one option on its own, a single Sell Put or Sell
 * Call (not a set, not an Asset block). Its entry walks to its floor, its
 * minimum credit or the bid.
 */
export const isSingleSoldOption = (b: Pick<BlockWithLeg, 'block' | 'legs'>): boolean =>
  !isAssetBlock(b) && !isLegSet(b) && b.legs.length === 1 && b.legs[0]?.side === 'sell_short';

/** A sold set's legs, short legs and long legs per right (N431): defined risk needs longs ≥ shorts. */
export function setShortsOverLongs(b: Pick<BlockWithLeg, 'legs'>): { call: number; put: number } {
  const net = (right: 'put' | 'call') =>
    b.legs
      .filter((l) => l.option?.right === right)
      .reduce((n, l) => n + (l.side === 'sell_short' ? 1 : -1), 0);
  return { call: net('call'), put: net('put') };
}

/** An Asset block's side: Buy one lot, or Sell the unit's lots (N426). */
export function assetSide(b: Pick<BlockWithLeg, 'block' | 'leg'>): AssetSide | undefined {
  if (b.block.kind !== 'asset') return undefined;
  if (b.leg?.side === 'buy') return 'buy';
  if (b.leg?.side === 'sell') return 'sell';
  return undefined;
}

export const isAssetBlock = (b: Pick<BlockWithLeg, 'block'>): boolean => b.block.kind === 'asset';

/** Sell or Buy, Put or Call, read from the block's leg. */
export function blockAction(leg: PlannedOrder | undefined): BlockAction | undefined {
  if (!leg?.option) return undefined;
  return { side: leg.side === 'sell_short' ? 'sell' : 'buy', right: leg.option.right };
}

/** The outcomes a block's position can end in (§3): only a sold option is assigned. */
export function blockOutcomes(action: BlockAction | undefined): ProcessOutcome[] {
  return action?.side === 'buy'
    ? ['expired', 'closedEarly']
    : ['expired', 'assigned', 'closedEarly'];
}

/** "Sell put", "Buy call". */
export function actionWords(action: BlockAction | undefined): string {
  if (!action) return 'Choose an action';
  return `${action.side === 'sell' ? 'Sell' : 'Buy'} ${action.right}`;
}

/** "Buy shares", "Sell shares". */
export const assetWords = (side: AssetSide | undefined): string =>
  side === 'sell' ? 'Sell shares' : side === 'buy' ? 'Buy shares' : 'Choose an action';

/** A block's action in words: "Sell put", "Buy put + call", "Sell shares". */
export function blockActionWords(b: Pick<BlockWithLeg, 'block' | 'leg' | 'legs'>): string {
  if (isAssetBlock(b)) return assetWords(assetSide(b));
  if (b.legs.length <= 1) return actionWords(blockAction(b.leg));
  if (b.legs.every((l) => l.side === 'buy'))
    return `Buy ${b.legs.map((l) => l.option?.right ?? 'option').join(' + ')}`;
  // A sold set (N431): "Sell put + Buy put".
  return b.legs.map((l) => actionWords(blockAction(l))).join(' + ');
}

/** The block's name, or its action in words (§2). */
export function blockTitle(b: BlockWithLeg): string {
  return b.block.name?.trim() || blockActionWords(b);
}

/** The outcomes a block's position can end in: an Asset block's is Filled (B3). */
export function outcomesOf(b: Pick<BlockWithLeg, 'block' | 'leg' | 'legs'>): ProcessOutcome[] {
  if (isAssetBlock(b)) return ['filled'];
  // A sold set can lose a leg to assignment (N431): Assigned comes first (D1).
  if (isLegSet(b))
    return isSoldSet(b) ? ['expired', 'assigned', 'closedEarly'] : ['expired', 'closedEarly'];
  return blockOutcomes(blockAction(b.leg));
}

/** "When the put is assigned", "When the call expires worthless". */
export function processOutcomeWords(
  action: BlockAction | undefined,
  outcome: ProcessOutcome,
): string {
  const what = action?.right ?? 'option';
  const sold = action?.side !== 'buy';
  switch (outcome) {
    case 'expired':
      return sold ? `When the ${what} expires worthless` : `When the ${what} reaches expiry`;
    case 'assigned':
      return what === 'call' ? 'When the call is called away' : `When the ${what} is assigned`;
    case 'closedEarly':
      return sold ? `When the ${what} is bought back early` : `When the ${what} is sold early`;
    case 'filled':
      return 'When the shares are bought';
  }
}

/** The same for any block: a set's legs, an Asset block's shares (N424, N426). */
export function outcomeWordsOf(
  b: Pick<BlockWithLeg, 'block' | 'leg' | 'legs'>,
  outcome: ProcessOutcome,
): string {
  if (isAssetBlock(b))
    return assetSide(b) === 'sell' ? 'When the shares are sold' : 'When the shares are bought';
  if (isLegSet(b)) {
    if (outcome === 'expired') return 'When the legs reach expiry';
    if (outcome === 'assigned') return 'When a leg is assigned';
    return isSoldSet(b) ? 'When the legs are closed early' : 'When the legs are sold early';
  }
  return processOutcomeWords(blockAction(b.leg), outcome);
}

/** "go to Block 2 (Sell call)", "repeat this block", "end the process". */
export function targetWords(def: StrategyDefinition, target: ProcessTarget | undefined): string {
  if (!target) return 'choose where to go';
  if (target.kind === 'repeat') return 'repeat this block';
  if (target.kind === 'end') return 'end the process';
  if (target.kind === 'awaitEntry') return 'wait for Entry conditions, then start again';
  const all = processBlocks(def);
  const to = all.find((b) => b.block.id === target.blockId);
  return to ? `go to Block ${to.index + 1} (${blockTitle(to)})` : 'a block that was removed';
}

// ---------------------------------------------------------------------------
// The Wheel preset (§4)
// ---------------------------------------------------------------------------

/**
 * Whether a process has the Wheel's shape (the P1 Start guard): Block 1 sells
 * a put, Block 2 sells a call, Assigned moves between them and the other
 * outcomes repeat, and the only exit is a roll. Its values (units, strikes,
 * expiries, cost floor, roll days) are free. The run view calls such a
 * process a Wheel (§8.5); P1's Start guard on it ended with the runtime (P2).
 */
export function isWheelShaped(def: StrategyDefinition): boolean {
  const blocks = processBlocks(def);
  if (blocks.length !== 2) return false;
  const [put, call] = blocks as [BlockWithLeg, BlockWithLeg];
  const a = blockAction(put.leg);
  const c = blockAction(call.leg);
  if (a?.side !== 'sell' || a.right !== 'put' || c?.side !== 'sell' || c.right !== 'call')
    return false;
  const repeat = (t: ProcessTarget | undefined) => t?.kind === 'repeat';
  const to = (t: ProcessTarget | undefined, id: string) => t?.kind === 'block' && t.blockId === id;
  const onlyRolls = (b: ProcessBlock) => (b.exits ?? []).every((e) => e.kind === 'optionRoll');
  if (isLegSet(put) || isLegSet(call)) return false;
  return (
    repeat(put.block.on.expired) &&
    repeat(put.block.on.closedEarly) &&
    to(put.block.on.assigned, call.block.id) &&
    repeat(call.block.on.expired) &&
    repeat(call.block.on.closedEarly) &&
    to(call.block.on.assigned, put.block.id) &&
    onlyRolls(put.block) &&
    onlyRolls(call.block) &&
    def.entry.orders.length === 2
  );
}

/** The roll days a block sets, if any. */
export function blockRollDays(block: ProcessBlock | undefined): number | undefined {
  const r = block?.exits?.find((e) => e.kind === 'optionRoll');
  return r?.kind === 'optionRoll' ? r.days : undefined;
}

// ---------------------------------------------------------------------------
// Editing
// ---------------------------------------------------------------------------

/**
 * A new block for the editor (§2): Sell Put on the process's underlying and
 * account, delta 0.50, 30/28 days, every outcome repeating this block.
 */
export function newProcessBlock(
  def: StrategyDefinition,
  option: OptionLeg,
  ids: IdFactory = randomId,
): { block: ProcessBlock; leg: PlannedOrder } {
  const first = def.entry.orders[0];
  const id = ids();
  const repeat = { kind: 'repeat' } as const;
  return {
    block: { id, on: { expired: repeat, assigned: repeat, closedEarly: repeat } },
    leg: {
      id,
      legLabel: actionWords({ side: 'sell', right: option.right }),
      instrumentId: first?.instrumentId ?? '',
      accountId: first?.accountId ?? '',
      side: 'sell_short',
      quantity: { type: 'units', value: '1', rounding: 'down' },
      orderType: 'market',
      timeInForce: 'day',
      timing: { mode: 'immediate' },
      option: structuredClone(option),
    },
  };
}

/**
 * A new Asset block (N426): Buy shares, one 100-share lot per unit at market,
 * on the process's underlying and account; Filled repeats the block until the
 * person chooses where it leads.
 */
export function newAssetBlock(
  def: StrategyDefinition,
  side: AssetSide,
  ids: IdFactory = randomId,
): { block: ProcessBlock; leg: PlannedOrder } {
  const first = def.entry.orders[0];
  const id = ids();
  return {
    block: { id, kind: 'asset', on: { filled: { kind: 'repeat' } } },
    leg: assetLeg(id, side, first),
  };
}

/** An Asset block's share order: 100 shares, at market, a day order. */
export function assetLeg(
  id: string,
  side: AssetSide,
  like: Pick<PlannedOrder, 'instrumentId' | 'accountId'> | undefined,
): PlannedOrder {
  return {
    id,
    legLabel: assetWords(side),
    instrumentId: like?.instrumentId ?? '',
    accountId: like?.accountId ?? '',
    side,
    quantity: { type: 'units', value: '100', rounding: 'down' },
    orderType: 'market',
    timeInForce: 'day',
    timing: { mode: 'immediate' },
  };
}

/**
 * Adds a leg to an options block (N424, N431): an option bought, or sold, on
 * the block's expiry rule, so the set keeps one expiry; up to 4 legs.
 */
export function addBlockLeg(
  def: StrategyDefinition,
  blockId: string,
  right: 'put' | 'call',
  ids: IdFactory = randomId,
  side: 'buy' | 'sell' = 'buy',
): StrategyDefinition {
  const p = def.process;
  const block = p?.blocks.find((b) => b.id === blockId);
  const first = def.entry.orders.find((o) => o.id === blockId);
  if (!p || !block || !first?.option || block.kind === 'asset') return def;
  const legIds = blockLegIds(block);
  if (legIds.length >= PROCESS_MAX_SET_LEGS) return def;
  const id = ids();
  const leg: PlannedOrder = {
    ...structuredClone(first),
    id,
    legLabel: actionWords({ side, right }),
    side: side === 'sell' ? 'sell_short' : 'buy',
    option: { ...structuredClone(first.option), right },
  };
  const last = legIds[legIds.length - 1];
  const at = def.entry.orders.findIndex((o) => o.id === last) + 1;
  const orders = [...def.entry.orders];
  orders.splice(at > 0 ? at : orders.length, 0, leg);
  return fitBlock(
    {
      ...def,
      entry: { ...def.entry, orders },
      process: {
        ...p,
        blocks: p.blocks.map((b) => (b.id === blockId ? { ...b, legs: [...legIds, id] } : b)),
      },
    },
    blockId,
  );
}

/** Sets one leg of a set to Buy or Sell (N431); the block's outcomes follow. */
export function setLegSide(
  def: StrategyDefinition,
  blockId: string,
  legId: string,
  side: 'buy' | 'sell',
): StrategyDefinition {
  const block = def.process?.blocks.find((b) => b.id === blockId);
  if (!block || block.kind === 'asset' || !blockLegIds(block).includes(legId)) return def;
  return fitBlock(
    {
      ...def,
      entry: {
        ...def.entry,
        orders: def.entry.orders.map((o) =>
          o.id === legId && o.option
            ? {
                ...o,
                side: side === 'sell' ? 'sell_short' : 'buy',
                legLabel: actionWords({ side, right: o.option.right }),
              }
            : o,
        ),
      },
    },
    blockId,
  );
}

/**
 * Keeps an options block's settings to what its legs allow (N431): Assigned
 * wherever a leg is sold (it repeats the block until chosen), the put shares'
 * choice on a sold set only, the cost floor on a single Sell Call only, the
 * minimum credit on a block that sells a leg (N648, N805).
 */
function fitBlock(def: StrategyDefinition, blockId: string): StrategyDefinition {
  const p = def.process;
  const b = processBlocks(def).find((x) => x.block.id === blockId);
  if (!p || !b || isAssetBlock(b)) return def;
  const sold = b.legs.some((l) => l.side === 'sell_short');
  const set = b.legs.length > 1;
  const { assigned, ...on } = b.block.on;
  const { assignedShares, costFloor, allowUndefinedRisk, minCredit, ...rest } = b.block;
  const action = blockAction(b.leg);
  const next: ProcessBlock = {
    ...rest,
    ...(set && sold && assignedShares !== undefined ? { assignedShares } : {}),
    ...(set && sold && allowUndefinedRisk !== undefined ? { allowUndefinedRisk } : {}),
    ...(!set && action?.side === 'sell' && action.right === 'call' && costFloor !== undefined
      ? { costFloor }
      : {}),
    // N648, N805: the minimum credit on a block that sells a leg.
    ...(sold && minCredit !== undefined ? { minCredit } : {}),
    on: { ...on, ...(sold ? { assigned: assigned ?? { kind: 'repeat' } } : {}) },
  };
  return {
    ...def,
    process: { ...p, blocks: p.blocks.map((x) => (x.id === blockId ? next : x)) },
  };
}

/** Removes a leg a set added (never its first, which carries the block's id). */
export function removeBlockLeg(
  def: StrategyDefinition,
  blockId: string,
  legId: string,
): StrategyDefinition {
  const p = def.process;
  const block = p?.blocks.find((b) => b.id === blockId);
  if (!p || !block || legId === blockId) return def;
  const left = blockLegIds(block).filter((id) => id !== legId);
  const removed: StrategyDefinition = {
    ...def,
    entry: { ...def.entry, orders: def.entry.orders.filter((o) => o.id !== legId) },
    process: {
      ...p,
      blocks: p.blocks.map((b) => {
        if (b.id !== blockId) return b;
        const { legs: _legs, ...rest } = b;
        void _legs;
        return left.length > 1 ? { ...rest, legs: left } : rest;
      }),
    },
  };
  return fitBlock(removed, blockId);
}

/** What a block does, as the editor's Action select sets it. */
export type BlockChoice =
  | { kind: 'option'; side: 'sell' | 'buy'; right: 'put' | 'call' }
  | { kind: 'asset'; side: AssetSide };

/**
 * Changes a block's action (the editor, N424, N426 and N431): its first
 * option bought or sold, or an Asset block's Buy or Sell. An Asset block keeps
 * one leg, so a set's other legs go, and sets no exits or cost floor; an
 * options block keeps its set's other legs, each with its own side. Each
 * outcome the new action has keeps where it led, or repeats the block.
 */
export function changeBlockAction(
  def: StrategyDefinition,
  blockId: string,
  choice: BlockChoice,
  /** The option a block that held shares trades once it trades options again. */
  option: OptionLeg,
): StrategyDefinition {
  const p = def.process;
  const block = p?.blocks.find((b) => b.id === blockId);
  if (!p || !block) return def;
  const first = def.entry.orders.find((o) => o.id === blockId);
  const dropped = new Set(choice.kind === 'asset' ? blockLegIds(block).slice(1) : []);
  const leg: PlannedOrder =
    choice.kind === 'asset'
      ? assetLeg(blockId, choice.side, first)
      : {
          ...(first?.option
            ? first
            : {
                ...assetLeg(blockId, 'buy', first),
                quantity: { type: 'units', value: '1', rounding: 'down' },
              }),
          side: choice.side === 'sell' ? 'sell_short' : 'buy',
          legLabel: actionWords(choice),
          option: { ...structuredClone(first?.option ?? option), right: choice.right },
        };
  const repeat = { kind: 'repeat' } as const;
  const {
    costFloor,
    exits,
    legs,
    kind: _k,
    assignedShares,
    allowUndefinedRisk,
    ivGate,
    minCredit,
    on,
    ...rest
  } = block;
  void _k;
  const keptLegs = legs?.filter((id) => !dropped.has(id));
  const next: ProcessBlock =
    choice.kind === 'asset'
      ? { ...rest, kind: 'asset', on: { filled: on.filled ?? repeat } }
      : {
          ...rest,
          ...(keptLegs && keptLegs.length > 1 ? { legs: keptLegs } : {}),
          ...(choice.side === 'sell' && choice.right === 'call' && costFloor !== undefined
            ? { costFloor }
            : {}),
          ...(exits && block.kind !== 'asset' ? { exits } : {}),
          ...(assignedShares !== undefined ? { assignedShares } : {}),
          ...(allowUndefinedRisk !== undefined ? { allowUndefinedRisk } : {}),
          ...(ivGate !== undefined ? { ivGate } : {}),
          ...(minCredit !== undefined ? { minCredit } : {}),
          // Assigned is kept here; `fitBlock` keeps it only where a leg is sold.
          on: {
            expired: on.expired ?? repeat,
            closedEarly: on.closedEarly ?? repeat,
            ...(on.assigned ? { assigned: on.assigned } : {}),
          },
        };
  return fitBlock(
    {
      ...def,
      entry: {
        ...def.entry,
        orders: def.entry.orders
          .filter((o) => !dropped.has(o.id))
          .map((o) => (o.id === blockId ? leg : o)),
      },
      process: { ...p, blocks: p.blocks.map((b) => (b.id === blockId ? next : b)) },
    },
    blockId,
  );
}

/** Sets a leg set's shared expiry on every leg (A1): the set opens and closes together. */
export function shareSetExpiry(def: StrategyDefinition, blockId: string): StrategyDefinition {
  const block = def.process?.blocks.find((b) => b.id === blockId);
  const rule = def.entry.orders.find((o) => o.id === blockId)?.option?.expiryRule;
  if (!block || !rule) return def;
  const ids = new Set(blockLegIds(block));
  return {
    ...def,
    entry: {
      ...def.entry,
      orders: def.entry.orders.map((o) =>
        ids.has(o.id) && o.option ? { ...o, option: { ...o.option, expiryRule: { ...rule } } } : o,
      ),
    },
  };
}

/**
 * Removes a block and its leg. Transitions that led to it are left pointing
 * at it on purpose: validation names each one, so the person chooses where
 * they lead instead of the editor guessing (§6).
 */
export function removeProcessBlock(def: StrategyDefinition, blockId: string): StrategyDefinition {
  if (!def.process || def.process.blocks.length <= 1) return def;
  const block = def.process.blocks.find((b) => b.id === blockId);
  const gone = new Set(block ? blockLegIds(block) : [blockId]);
  return {
    ...def,
    entry: { ...def.entry, orders: def.entry.orders.filter((o) => !gone.has(o.id)) },
    process: { ...def.process, blocks: def.process.blocks.filter((b) => b.id !== blockId) },
  };
}

/** Moves a block one place up or down; Block 1 is where every unit starts. */
export function moveProcessBlock(
  def: StrategyDefinition,
  blockId: string,
  by: -1 | 1,
): StrategyDefinition {
  const blocks = [...(def.process?.blocks ?? [])];
  const i = blocks.findIndex((b) => b.id === blockId);
  const j = i + by;
  const a = blocks[i];
  const b = blocks[j];
  if (!def.process || !a || !b) return def;
  blocks[i] = b;
  blocks[j] = a;
  return { ...def, process: { ...def.process, blocks } };
}

// ---------------------------------------------------------------------------
// Reach: what each unit holds when it arrives at a block (C2, C4)
// ---------------------------------------------------------------------------

/**
 * Walks every path a unit can take from Block 1, tracking whether it holds
 * shares: a sold put assigned or an Asset Buy delivers them, a sold call
 * called away or an Asset Sell takes them (N426). Returns each
 * (block, holding) pair a unit can reach, and whether End can be reached
 * holding shares.
 */
export function processReach(def: StrategyDefinition): {
  reached: { blockId: string; holding: boolean }[];
  endHolding: { fromBlockId: string; outcome: ProcessOutcome }[];
} {
  const blocks = processBlocks(def);
  const byId = new Map(blocks.map((b) => [b.block.id, b]));
  const seen = new Set<string>();
  const reached: { blockId: string; holding: boolean }[] = [];
  const endHolding: { fromBlockId: string; outcome: ProcessOutcome }[] = [];
  const first = blocks[0];
  if (!first) return { reached, endHolding };
  const queue: { id: string; holding: boolean }[] = [{ id: first.block.id, holding: false }];
  for (let next = queue.shift(); next; next = queue.shift()) {
    const { id, holding } = next;
    const key = `${id}|${holding}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const b = byId.get(id);
    if (!b) continue;
    reached.push({ blockId: id, holding });
    const action = blockAction(b.leg);
    const asset = assetSide(b);
    const set = isLegSet(b);
    // A sold set's put shares become the unit's lot only when the block holds them (D1).
    const setHolds =
      isSoldSet(b) &&
      b.block.assignedShares === 'hold' &&
      b.legs.some((l) => l.side === 'sell_short' && l.option?.right === 'put');
    for (const outcome of outcomesOf(b)) {
      // A sold put assigned delivers shares; a sold call called away takes them.
      const after = asset
        ? asset === 'buy'
        : set
          ? holding || (outcome === 'assigned' && setHolds)
          : outcome === 'assigned' && action?.side === 'sell'
            ? action.right === 'put'
            : holding;
      // A Sell Call with no shares opens nothing, so it can't be assigned.
      if (!set && outcome === 'assigned' && action?.right === 'call' && !holding) continue;
      const target = b.block.on[outcome];
      if (!target) continue;
      if (target.kind === 'end') {
        if (after) endHolding.push({ fromBlockId: id, outcome });
      } else
        queue.push({
          id:
            target.kind === 'repeat'
              ? id
              : target.kind === 'awaitEntry'
                ? first.block.id
                : target.blockId,
          holding: after,
        });
    }
  }
  return { reached, endHolding };
}

// ---------------------------------------------------------------------------
// Validation (N418)
// ---------------------------------------------------------------------------

/** The process's own checks: structure errors block Start, C2/C4 warnings don't. */
export function checkProcess(def: StrategyDefinition, add: ValidationAdd): void {
  const p = def.process;
  if (!p) return;
  const blocks = processBlocks(def);
  const ids = new Set(blocks.map((b) => b.block.id));
  if (blocks.length > PROCESS_MAX_BLOCKS)
    add('error', 'process_blocks', `A process has at most ${PROCESS_MAX_BLOCKS} blocks`, [
      'process',
      'blocks',
    ]);
  const owner = new Map<string, number>();
  for (const b of blocks) {
    const at = ['process', 'blocks', b.index];
    const action = blockAction(b.leg);
    const legIds = blockLegIds(b.block);
    for (const id of legIds) {
      if (owner.has(id) && owner.get(id) !== b.index)
        add(
          'error',
          'process_leg_twice',
          `Block ${b.index + 1}: a leg belongs to one block only`,
          [...at, 'legs'],
          b.block.id,
        );
      owner.set(id, b.index);
    }
    if (isAssetBlock(b)) {
      checkAssetBlock(b, at, add);
      checkTransitions(def, b, at, ids, add);
      continue;
    }
    if (legIds[0] !== b.block.id || new Set(legIds).size !== legIds.length)
      add(
        'error',
        'process_set_leg',
        `Block ${b.index + 1}: its first leg is its own, and each leg is listed once`,
        [...at, 'legs'],
        b.block.id,
      );
    if (legIds.length > PROCESS_MAX_SET_LEGS)
      add(
        'error',
        'process_set_size',
        `Block ${b.index + 1} has at most ${PROCESS_MAX_SET_LEGS} legs`,
        [...at, 'legs'],
        b.block.id,
      );
    if (legIds.length > 1) checkLegSet(b, at, add);
    if (!b.leg?.option) {
      add(
        'error',
        'process_block_leg',
        `Block ${b.index + 1} has no option to trade`,
        at,
        b.block.id,
      );
      continue;
    }
    if (b.leg.side !== 'sell_short' && b.leg.side !== 'buy')
      add(
        'error',
        'process_block_side',
        `Block ${b.index + 1} must sell or buy to open`,
        at,
        b.block.id,
      );
    checkTransitions(def, b, at, ids, add);
    if (b.block.assignedShares !== undefined && !isSoldSet(b))
      add(
        'error',
        'process_assigned_shares',
        `Block ${b.index + 1}: what to do with assigned shares is set on a set that sells a leg`,
        [...at, 'assignedShares'],
        b.block.id,
      );
    if (b.block.costFloor && (isLegSet(b) || !(action?.side === 'sell' && action.right === 'call')))
      add(
        'error',
        'process_cost_floor',
        `Block ${b.index + 1}: the cost floor is for a block that sells calls`,
        [...at, 'costFloor'],
        b.block.id,
      );
    if (b.block.minCredit !== undefined && !isSoldBlock(b))
      add(
        'error',
        'process_min_credit',
        `Block ${b.index + 1}: the minimum credit is for a block that sells an option`,
        [...at, 'minCredit'],
        b.block.id,
      );
    const kinds = (b.block.exits ?? []).map((e) => e.kind);
    if (new Set(kinds).size !== kinds.length)
      add(
        'error',
        'process_exit_twice',
        `Block ${b.index + 1}: set each exit once`,
        [...at, 'exits'],
        b.block.id,
      );
    if (b.block.ivGate && isAssetBlock(b))
      add(
        'error',
        'process_iv_gate_asset',
        `Block ${b.index + 1}: the IV percentile gate is for a block that trades options`,
        [...at, 'ivGate'],
        b.block.id,
      );
    if (kinds.includes('optionStop') && !isSoldBlock(b))
      add(
        'error',
        'process_stop_not_sold_set',
        `Block ${b.index + 1}: the stop at a multiple of the credit is for a block that sells options`,
        [...at, 'exits'],
        b.block.id,
      );
    // N714, N715: the delta-touch exit and the expiry-day pin-risk close read sold legs.
    if (kinds.includes('optionDelta') && !isSoldBlock(b))
      add(
        'error',
        'process_delta_not_sold',
        `Block ${b.index + 1}: the delta exit is for a block that sells options`,
        [...at, 'exits'],
        b.block.id,
      );
    if (kinds.includes('optionPin') && !isSoldBlock(b))
      add(
        'error',
        'process_pin_not_sold',
        `Block ${b.index + 1}: the expiry-day close of legs in the money is for a block that sells options`,
        [...at, 'exits'],
        b.block.id,
      );
  }
  // N734: a process reads its Entry conditions only while a unit waits for them.
  if (entryConditionSet(def) && !awaitsEntry(def))
    add(
      'warning',
      'process_entry_condition_unread',
      'The Entry conditions are not checked: a process reads them only after an outcome set to "Wait for Entry conditions, then start again"',
      ['entry', 'condition'],
    );
  if (!blocks.some((b) => !isAssetBlock(b)))
    add(
      'error',
      'process_no_option_block',
      'A process has at least one options block: add one that sells or buys an option',
      ['process', 'blocks'],
    );
  const others = def.entry.orders.filter((o) => !owner.has(o.id));
  if (others.length > 0)
    add(
      'error',
      'process_extra_legs',
      'Every leg of a process belongs to a block: remove the others',
      ['entry', 'orders'],
    );
  const underlyings = new Set(def.entry.orders.map((o) => o.instrumentId));
  if (underlyings.size > 1)
    add(
      'error',
      'process_two_underlyings',
      'Every block trades the same stock or ETF, or its options',
      ['entry', 'orders'],
    );
  const accounts = new Set(def.entry.orders.map((o) => o.accountId));
  if (accounts.size > 1)
    add('error', 'process_two_accounts', 'Every block trades on the same account', [
      'entry',
      'orders',
    ]);

  // C2: End with shares still held.
  const reach = processReach(def);
  const title = (id: string) => {
    const b = blocks.find((x) => x.block.id === id);
    return b ? `Block ${b.index + 1}` : 'A block';
  };
  for (const e of reach.endHolding)
    add(
      'warning',
      'process_end_holding',
      `${title(e.fromBlockId)} ends the process after an assignment: the run stops with the assigned shares still held, and nothing sells them`,
      ['process', 'blocks', blocks.findIndex((b) => b.block.id === e.fromBlockId), 'on', e.outcome],
      e.fromBlockId,
    );
  // C4: blocks that can be reached unable to act.
  const warned = new Set<string>();
  for (const r of reach.reached) {
    const b = blocks.find((x) => x.block.id === r.blockId);
    const asset = b ? assetSide(b) : undefined;
    if (b && asset && !warned.has(`${r.blockId}|asset|${r.holding}`)) {
      warned.add(`${r.blockId}|asset|${r.holding}`);
      if (asset === 'sell' && !r.holding)
        add(
          'warning',
          'process_asset_sell_empty',
          `Block ${b.index + 1} sells shares and can be reached holding none: it then completes at once, with nothing to sell, and its Filled transition follows`,
          ['process', 'blocks', b.index],
          b.block.id,
        );
      if (asset === 'buy' && r.holding)
        add(
          'warning',
          'process_asset_buy_cash',
          `Block ${b.index + 1} buys shares and can be reached holding a lot already: the unit then needs the cash for another lot, so it can wait, and says so each day`,
          ['process', 'blocks', b.index],
          b.block.id,
        );
      continue;
    }
    const action = blockAction(b?.leg);
    if (!b || !action || action.side !== 'sell') continue;
    const key = `${r.blockId}|${action.right}`;
    if (warned.has(key)) continue;
    if (action.right === 'call' && !r.holding) {
      warned.add(key);
      add(
        'warning',
        'process_call_waits',
        b.index === 0
          ? 'Block 1 sells calls, but a run starts holding no shares: it waits, and says so each day, until shares cover a call'
          : `Block ${b.index + 1} sells calls and can be reached holding no shares: it then waits, and says so each day, until shares cover a call`,
        ['process', 'blocks', b.index],
        b.block.id,
      );
    }
    if (action.right === 'put' && r.holding) {
      warned.add(key);
      add(
        'warning',
        'process_put_waits',
        `Block ${b.index + 1} sells puts and can be reached holding assigned shares: each unit's shares use up its put, so it waits, and says so each day`,
        ['process', 'blocks', b.index],
        b.block.id,
      );
    }
  }
}

/** Where each outcome leads: set, and to a block still there. */
function checkTransitions(
  def: StrategyDefinition,
  b: BlockWithLeg,
  at: (string | number)[],
  ids: ReadonlySet<string>,
  add: ValidationAdd,
) {
  for (const outcome of outcomesOf(b)) {
    const t = b.block.on[outcome];
    const words = outcomeWordsOf(b, outcome).toLowerCase();
    if (!t)
      add(
        'error',
        'process_transition_missing',
        `Block ${b.index + 1}: choose where to go ${words}`,
        [...at, 'on', outcome],
        b.block.id,
      );
    else if (t.kind === 'block' && !ids.has(t.blockId))
      add(
        'error',
        'process_transition_target',
        `Block ${b.index + 1}: ${words} leads to a block that was removed; choose another`,
        [...at, 'on', outcome],
        b.block.id,
      );
    else if (t.kind === 'awaitEntry' && !entryConditionSet(def))
      add(
        'error',
        'process_await_no_condition',
        'Add an Entry condition to wait for',
        [...at, 'on', outcome],
        b.block.id,
      );
  }
}

/** N734: whether any block's outcome waits for the Entry conditions. */
export function awaitsEntry(def: StrategyDefinition): boolean {
  return (def.process?.blocks ?? []).some((b) =>
    Object.values(b.on).some((t) => t?.kind === 'awaitEntry'),
  );
}

/** N734: the Entry condition has at least one comparison to wait for. */
export function entryConditionSet(def: StrategyDefinition): boolean {
  const has = (n: ConditionNode): boolean => (n.kind === 'group' ? n.children.some(has) : true);
  return has(def.entry.condition);
}

/** The ±move an undefined-risk set is stressed at, in percent, for words. */
const UNDEFINED_RISK_STRESS_PCT = new Decimal(UNDEFINED_RISK_STRESS_MOVE).times(100).toString();

/** Why an undefined-risk run can't start (brief v0.2 §2; P0b decides whether it ever can). */
export const UNDEFINED_RISK_START_REFUSAL = 'Alpaca does not accept uncovered short options.';

/** A sold set that sells more of a right than it buys, with the block's permission (N560). */
export function isUndefinedRiskSet(b: Pick<BlockWithLeg, 'block' | 'legs'>): boolean {
  if (!b.block.allowUndefinedRisk || b.legs.length < 2) return false;
  const net = setShortsOverLongs(b);
  return net.call > 0 || net.put > 0;
}

/** Whether any block of the process is an undefined-risk set (N560): Start refuses it. */
export function hasUndefinedRisk(def: StrategyDefinition): boolean {
  return processBlocks(def).some((b) => !isAssetBlock(b) && isUndefinedRiskSet(b));
}

/**
 * The builder's stress estimate for an undefined-risk set before any contract
 * is picked (N560): every leg taken at the money (strike = `price`), so one
 * straddle on a $739 stock reads 15% × 739 × 100 = $11,085 a set. The back
 * test and the reserve read the strikes actually picked.
 */
export function undefinedRiskStressEstimate(
  b: Pick<BlockWithLeg, 'legs'>,
  price: Decimal.Value,
): Decimal | undefined {
  const legs = b.legs.flatMap((l) =>
    l.option
      ? [
          {
            right: l.option.right,
            strike: new Decimal(price),
            quantity: l.side === 'sell_short' ? -1 : 1,
          },
        ]
      : [],
  );
  if (legs.length === 0 || !new Decimal(price).gt(0)) return undefined;
  return optionStressLoss(legs, price);
}

/**
 * Suggested order and exposure limits for a process with undefined-risk sets
 * (N560): units × the largest set's stress estimate, plus 10% for the price
 * to move, rounded up to $1,000 (the O281 headroom), in place of the
 * notional suggestion. Undefined when no set allows undefined risk.
 */
export function undefinedRiskLimits(
  def: StrategyDefinition,
  price: Decimal.Value,
): string | undefined {
  const units = def.process?.units ?? 1;
  let worst: Decimal | undefined;
  for (const b of processBlocks(def)) {
    if (isAssetBlock(b) || !isUndefinedRiskSet(b)) continue;
    const s = undefinedRiskStressEstimate(b, price);
    if (s && (!worst || s.gt(worst))) worst = s;
  }
  if (!worst) return undefined;
  return worst.times(units).times('1.1').div(1000).ceil().times(1000).toFixed(0);
}

/** A leg set (A1, N431): defined risk, on one expiry rule. */
function checkLegSet(b: BlockWithLeg, at: (string | number)[], add: ValidationAdd) {
  const ids = blockLegIds(b.block);
  if (b.legs.length !== ids.length || b.legs.some((l) => !l.option))
    add(
      'error',
      'process_set_leg',
      `Block ${b.index + 1}: every leg of a set is an option of the Entry`,
      [...at, 'legs'],
      b.block.id,
    );
  // Defined risk only (sold-set design D4, N431): for each right, a set sells
  // no more legs than it buys, the O2 combo rule (`comboStructureProblem`),
  // unless the block allows undefined risk (N560): then a standing warning.
  const net = setShortsOverLongs(b);
  if (b.block.allowUndefinedRisk && (net.call > 0 || net.put > 0)) {
    const sides = [
      net.call > 0 ? 'more calls than it buys, so its loss has no limit as the price rises' : '',
      net.put > 0 ? 'more puts than it buys, so it can lose down to a price of 0' : '',
    ].filter(Boolean);
    add(
      'warning',
      'process_set_undefined_risk',
      `Block ${b.index + 1} allows undefined risk: it sells ${sides.join(', and ')}. Its loss is not capped; it counts at its stress loss, the worse of a ${shownPct(UNDEFINED_RISK_STRESS_PCT)}% move either way. ${UNDEFINED_RISK_START_REFUSAL}`,
      [...at, 'legs'],
      b.block.id,
    );
  } else {
    if (net.call > 0)
      add(
        'error',
        'process_set_naked_call',
        `Block ${b.index + 1} sells more calls than it buys, so its loss has no limit as the price rises: buy a call for each call the set sells`,
        [...at, 'legs'],
        b.block.id,
      );
    if (net.put > 0)
      add(
        'error',
        'process_set_naked_put',
        `Block ${b.index + 1} sells more puts than it buys: buy a put for each put the set sells, or sell one put on its own block as a cash-secured put`,
        [...at, 'legs'],
        b.block.id,
      );
  }
  if (b.block.allowUndefinedRisk && net.call <= 0 && net.put <= 0)
    add(
      'error',
      'process_undefined_risk_unused',
      `Block ${b.index + 1}: allow undefined risk only on a set that sells more of a right than it buys`,
      [...at, 'allowUndefinedRisk'],
      b.block.id,
    );
  const rules = new Set(
    b.legs.map(
      (l) =>
        `${l.option?.expiryRule.targetDte}|${l.option?.expiryRule.minDte}|${!!l.option?.expiryRule.skipNoOpenInterest}`,
    ),
  );
  if (rules.size > 1)
    add(
      'error',
      'process_set_expiry',
      `Block ${b.index + 1}: every leg of a set uses the same expiry, so the legs open and close together`,
      [...at, 'legs'],
      b.block.id,
    );
}

/** An Asset block (B1): one share order, Buy or Sell, and nothing an options block sets. */
function checkAssetBlock(b: BlockWithLeg, at: (string | number)[], add: ValidationAdd) {
  if (!b.leg || b.leg.option || !assetSide(b))
    add(
      'error',
      'process_asset_leg',
      `Block ${b.index + 1}: an Asset block buys or sells shares of the process's stock or ETF`,
      at,
      b.block.id,
    );
  if (b.block.legs && b.block.legs.length > 1)
    add(
      'error',
      'process_asset_legs',
      `Block ${b.index + 1}: an Asset block has one order`,
      [...at, 'legs'],
      b.block.id,
    );
  if (b.block.costFloor || (b.block.exits?.length ?? 0) > 0)
    add(
      'error',
      'process_asset_exits',
      `Block ${b.index + 1}: an Asset block trades at market and completes once filled, so it sets no exits or cost floor`,
      at,
      b.block.id,
    );
}
