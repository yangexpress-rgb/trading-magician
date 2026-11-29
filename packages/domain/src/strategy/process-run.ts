import Decimal from 'decimal.js';
import { OPTIONS_DEFAULTS } from '../options/trading';
import {
  blockAction,
  blockTitle,
  processBlocks,
  processOutcomeWords,
  type BlockAction,
  type ProcessOutcome,
} from './process';
import type { ProcessExit, StrategyDefinition } from './schema';

/**
 * An options process on paper (process brief v0.1 §§1–3, ADR 0127 as amended
 * for P2; N420 to N423). Each unit walks the blocks on its own track (C1-A):
 * it starts at Block 1, the block sells or buys one contract for it, and the
 * outcome of that contract's position (expired, assigned or closed early)
 * moves the unit where the block's transition says. A roll is not an outcome
 * (C3): the unit stays in its block and the block sells again. A unit that
 * reaches End retires; the run stops once every unit has (Yong 2026-11-29).
 *
 * Quantities are never read from the tracks alone: the book bounds every
 * sale, as for the Wheel (§5). Nothing here touches a broker; the worker's
 * process pass (`apps/worker/src/wheel-runtime.ts`) calls it.
 */

const ZERO = new Decimal(0);
const MULTIPLIER = OPTIONS_DEFAULTS.standardMultiplier;

/** What became of a sale's contracts, in the order they closed. */
export type SaleCloseKind = ProcessOutcome | 'rolled';

/** One sale (or purchase) a block made, as its fills tell it. */
export interface ProcessSale {
  /** The block that opened it (the order's planned leg id). */
  blockId: string | null;
  /** The block's order it came from: the pass's sale counter. */
  attempt: number | null;
  contracts: Decimal.Value;
  /** Closes in the order they happened. */
  closes: readonly { kind: SaleCloseKind; contracts: Decimal.Value }[];
}

/** One unit's place in the process. */
export interface ProcessTrack {
  /** 1 to U. */
  unit: number;
  blockId: string;
  /** When it entered the block (ISO). */
  since: string;
  /** The outcome that brought it here; none at Start. */
  cause?: { outcome: ProcessOutcome; fromBlockId: string } | undefined;
  /** Reached End: retired, so it opens nothing more (Yong 2026-11-29). */
  ended?: boolean | undefined;
  /** The block's order that opened this unit's position, and its place in that order. */
  open?: { attempt: number; slot: number } | undefined;
}

export interface ProcessMove {
  unit: number;
  fromBlockId: string;
  /** Undefined when the unit ended. */
  toBlockId: string | undefined;
  outcome: ProcessOutcome;
  /** The block's transition was Repeat. */
  repeat: boolean;
}

/** Every unit at Block 1, holding nothing (§5: a new run starts fresh). */
export function startTracks(def: StrategyDefinition, at: string): ProcessTrack[] {
  const first = def.process?.blocks[0];
  if (!first) return [];
  return Array.from({ length: def.process?.units ?? 0 }, (_, i) => ({
    unit: i + 1,
    blockId: first.id,
    since: at,
  }));
}

/**
 * Tracks for a run that has none yet: a Wheel run started before the process
 * runtime (ADR 0127 P2). Each contract still open goes to a unit in the block
 * that sold it; on a Wheel, a lot held with no call open puts a unit in the
 * call's block; every other unit is at Block 1.
 */
export function bootstrapTracks(input: {
  def: StrategyDefinition;
  sales: readonly ProcessSale[];
  lotsHeld: number;
  at: string;
}): ProcessTrack[] {
  const tracks = startTracks(input.def, input.at);
  const blocks = processBlocks(input.def);
  let next = 0;
  const take = () => (next < tracks.length ? tracks[next++] : undefined);
  let callsOpen = 0;
  for (const s of input.sales) {
    if (!s.blockId || s.attempt === null || !blocks.some((b) => b.block.id === s.blockId)) continue;
    const closed = s.closes.reduce((sum, c) => sum.plus(c.contracts), ZERO).toNumber();
    const open = new Decimal(s.contracts).toNumber() - closed;
    for (let i = 0; i < open; i++) {
      const t = take();
      if (!t) break;
      t.blockId = s.blockId;
      t.open = { attempt: s.attempt, slot: closed + i };
      const a = blockAction(blocks.find((b) => b.block.id === s.blockId)?.leg);
      if (a?.side === 'sell' && a.right === 'call') callsOpen += 1;
    }
  }
  const callBlock = blocks.find((b) => {
    const a = blockAction(b.leg);
    return a?.side === 'sell' && a.right === 'call';
  });
  if (callBlock)
    for (let i = callsOpen; i < input.lotsHeld; i++) {
      const t = take();
      if (!t) break;
      t.blockId = callBlock.block.id;
    }
  return tracks;
}

/**
 * Reads each unit's position from the sales and moves the units whose
 * position has ended (§3). A unit's order that ended without filling its
 * place, or that is gone, leaves it in its block to try again; a roll leaves
 * it in its block with no move (C3).
 */
export function resolveTracks(input: {
  def: StrategyDefinition;
  tracks: readonly ProcessTrack[];
  sales: readonly ProcessSale[];
  /** Whether the block's order of that attempt is still working. */
  working: (blockId: string, attempt: number) => boolean;
  at: string;
}): { tracks: ProcessTrack[]; moves: ProcessMove[] } {
  const blocks = processBlocks(input.def);
  const moves: ProcessMove[] = [];
  const tracks = input.tracks.map((t): ProcessTrack => {
    if (t.ended || !t.open) return { ...t };
    const { attempt, slot } = t.open;
    if (input.working(t.blockId, attempt)) return { ...t };
    const sale = input.sales.find((s) => s.blockId === t.blockId && s.attempt === attempt);
    if (!sale || new Decimal(sale.contracts).lte(slot)) return { ...t, open: undefined };
    // The close that covers this unit's place in the sale, closes taken oldest first.
    let upTo = ZERO;
    let kind: SaleCloseKind | undefined;
    for (const c of sale.closes) {
      upTo = upTo.plus(c.contracts);
      if (upTo.gt(slot)) {
        kind = c.kind;
        break;
      }
    }
    if (!kind) return { ...t };
    if (kind === 'rolled') return { ...t, open: undefined };
    const block = blocks.find((b) => b.block.id === t.blockId)?.block;
    const target = block?.on[kind] ?? { kind: 'repeat' as const };
    const cause = { outcome: kind, fromBlockId: t.blockId };
    if (target.kind === 'end') {
      moves.push({
        unit: t.unit,
        fromBlockId: t.blockId,
        toBlockId: undefined,
        outcome: kind,
        repeat: false,
      });
      return { ...t, open: undefined, ended: true, since: input.at, cause };
    }
    const to = target.kind === 'block' ? target.blockId : t.blockId;
    moves.push({
      unit: t.unit,
      fromBlockId: t.blockId,
      toBlockId: to,
      outcome: kind,
      repeat: target.kind === 'repeat',
    });
    return { unit: t.unit, blockId: to, since: input.at, cause };
  });
  return { tracks, moves };
}

// ---------------------------------------------------------------------------
// Sizing: what each block opens today, bounded by the book (§5, C4)
// ---------------------------------------------------------------------------

export interface BlockWant {
  blockId: string;
  /** 0-based. */
  index: number;
  title: string;
  action: BlockAction;
  /** Units in the block with nothing open. */
  wanting: number;
  /**
   * Per share: the strike a sold put pledges, or the price a bought contract
   * costs. Undefined when no contract could be picked.
   */
  price?: Decimal.Value | undefined;
}

export interface ProcessSizing {
  sizes: Map<string, number>;
  /** The book's numbers, as the Wheel's record has them. */
  lotsHeld: number;
  calls: number;
  puts: number;
  buys: number;
  why: string[];
}

const money = (d: Decimal.Value) =>
  `$${new Decimal(d)
    .toDecimalPlaces(2)
    .toNumber()
    .toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const unitsWord = (n: number) => `${n} unit${n === 1 ? '' : 's'}`;

/**
 * How many contracts each block opens: sold calls first (shares cover them,
 * not cash), then sold puts, then purchases, each in block order.
 *
 *   sold calls  ≤ lots held − calls open
 *   sold puts   ≤ U − lots held − puts open, and the cash at the strike
 *   purchases   ≤ the cash at the contract's price
 *
 * and never more than the block's units with nothing open.
 */
export function sizeProcess(input: {
  units: number;
  sharesHeld: Decimal.Value;
  callsOpen: number;
  putsOpen: number;
  cashAvailable: Decimal.Value;
  wants: readonly BlockWant[];
  multiplier?: number | undefined;
}): ProcessSizing {
  const m = input.multiplier ?? MULTIPLIER;
  const lotsHeld = Math.max(0, new Decimal(input.sharesHeld).div(m).floor().toNumber());
  let cash = Decimal.max(new Decimal(input.cashAvailable), ZERO);
  const sizes = new Map<string, number>();
  const why: string[] = [];
  let calls = 0;
  let puts = 0;
  let buys = 0;
  const rank = (w: BlockWant) =>
    w.action.side === 'sell' ? (w.action.right === 'call' ? 0 : 1) : 2;
  const ordered = [...input.wants].sort((a, b) => rank(a) - rank(b) || a.index - b.index);
  for (const w of ordered) {
    const name = `Block ${w.index + 1} (${w.title})`;
    if (w.wanting <= 0) continue;
    let n = 0;
    if (w.action.side === 'sell' && w.action.right === 'call') {
      const free = Math.max(0, lotsHeld - input.callsOpen - calls);
      n = Math.min(w.wanting, free);
      if (n < w.wanting)
        why.push(
          lotsHeld === 0
            ? `${name} waits: no shares are held to cover a call`
            : `${name}: ${unitsWord(w.wanting - n)} wait${w.wanting - n === 1 ? 's' : ''}: the ${lotsHeld * m} shares held already cover the calls open`,
        );
      calls += n;
    } else if (w.action.side === 'sell') {
      const capacity = Math.max(0, input.units - lotsHeld - input.putsOpen - puts);
      const room = Math.min(w.wanting, capacity);
      if (room < w.wanting && lotsHeld > 0)
        why.push(
          `${name}: ${unitsWord(w.wanting - room)} wait${w.wanting - room === 1 ? 's' : ''}: the ${lotsHeld * m} shares held use up ${room === 0 ? 'every' : 'their'} unit's put`,
        );
      if (room > 0 && w.price === undefined)
        why.push(`${name}: no put was sold: no put contract could be picked this time`);
      else if (room > 0 && w.price !== undefined) {
        const each = new Decimal(w.price).times(m);
        const fits = each.gt(0) ? cash.div(each).floor().toNumber() : 0;
        n = Math.min(room, fits);
        if (n < room)
          why.push(
            n === 0
              ? `${name}: no put was sold: cash available of ${money(cash)} doesn't cover a put at strike ${new Decimal(w.price).toString()} (${money(each)} each)`
              : `${name}: sold ${n} put${n === 1 ? '' : 's'} of the ${room} units free: cash available of ${money(cash)} covers ${n} at strike ${new Decimal(w.price).toString()} (${money(each)} each)`,
          );
        cash = cash.minus(each.times(n));
      }
      puts += n;
    } else {
      if (w.price === undefined)
        why.push(
          `${name}: nothing was bought: no ${w.action.right} contract could be picked this time`,
        );
      else {
        const each = new Decimal(w.price).times(m);
        const fits = each.gt(0) ? cash.div(each).floor().toNumber() : 0;
        n = Math.min(w.wanting, fits);
        if (n < w.wanting)
          why.push(
            `${name}: ${n === 0 ? 'nothing was bought' : `bought ${n} of ${w.wanting}`}: cash available of ${money(cash)} covers ${n} at ${money(each)} each`,
          );
        cash = cash.minus(each.times(n));
      }
      buys += n;
    }
    if (n > 0) sizes.set(w.blockId, n);
  }
  return { sizes, lotsHeld, calls, puts, buys, why };
}

// ---------------------------------------------------------------------------
// Block exits (§2): a profit target and a close N days before expiry
// ---------------------------------------------------------------------------

export type BlockExitHit =
  { kind: 'optionTarget'; pct: string } | { kind: 'optionDte'; days: number };

/**
 * The first of a block's exits that fires for a contract held. The profit
 * target reads the premium: a sold contract's profit is what was taken in
 * less what it costs to buy back now; a bought one's, what it is worth now
 * less what was paid; both as a percent of the opening price.
 */
export function blockExitDue(input: {
  exits: readonly ProcessExit[] | undefined;
  side: 'sell' | 'buy';
  /** Per share, at the open. */
  openPrice: Decimal.Value;
  /** Per share, now: the quote's mid; undefined when there is none. */
  priceNow: Decimal.Value | undefined;
  expiry: string;
  today: string;
}): BlockExitHit | undefined {
  for (const e of input.exits ?? []) {
    if (e.kind === 'optionDte') {
      const left = Math.round(
        (Date.parse(`${input.expiry}T12:00:00Z`) - Date.parse(`${input.today}T12:00:00Z`)) /
          86_400_000,
      );
      if (left <= e.days) return { kind: 'optionDte', days: e.days };
    }
    if (e.kind === 'optionTarget' && input.priceNow !== undefined) {
      const open = new Decimal(input.openPrice);
      if (!open.gt(0)) continue;
      const now = new Decimal(input.priceNow);
      const gain = input.side === 'sell' ? open.minus(now) : now.minus(open);
      if (gain.div(open).times(100).gte(e.pct)) return { kind: 'optionTarget', pct: e.pct };
    }
  }
  return undefined;
}

/** "Closed early: the block's profit target of 100% was reached." */
export function blockExitReason(hit: BlockExitHit, blockName: string): string {
  return hit.kind === 'optionTarget'
    ? `Closed early: ${blockName}'s profit target of ${hit.pct}% was reached, so the app closes the contract and the block's Closed early transition follows.`
    : `Closed early: ${blockName} closes its contract ${hit.days} day${hit.days === 1 ? '' : 's'} before expiry, and the block's Closed early transition follows.`;
}

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

/** "The put was assigned at Block 1 (Sell put), so unit 1 moves to Block 2 (Sell call)." */
export function moveWords(def: StrategyDefinition, move: ProcessMove, units: number): string {
  const blocks = processBlocks(def);
  const from = blocks.find((b) => b.block.id === move.fromBlockId);
  const to = move.toBlockId ? blocks.find((b) => b.block.id === move.toBlockId) : undefined;
  const fromName = from ? `Block ${from.index + 1} (${blockTitle(from)})` : 'a removed block';
  const what = processOutcomeWords(blockAction(from?.leg), move.outcome).replace(/^When /, '');
  const who = units > 1 ? `unit ${move.unit}` : 'the run';
  const lead = `${what.charAt(0).toUpperCase()}${what.slice(1)} at ${fromName}`;
  if (!move.toBlockId) return `${lead}, so ${who} ends the process there.`;
  if (move.repeat) return `${lead}, so ${who} repeats it.`;
  return `${lead}, so ${who} moves to ${to ? `Block ${to.index + 1} (${blockTitle(to)})` : 'a removed block'}.`;
}

/** "Block 2 (Sell call)". */
export function blockName(def: StrategyDefinition, blockId: string): string {
  const b = processBlocks(def).find((x) => x.block.id === blockId);
  return b ? `Block ${b.index + 1} (${blockTitle(b)})` : 'a removed block';
}

/** The block's index, 1-based, or 0 when it was removed. */
export function blockNumber(def: StrategyDefinition, blockId: string): number {
  return processBlocks(def).findIndex((b) => b.block.id === blockId) + 1;
}
