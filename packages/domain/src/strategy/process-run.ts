import { twoDecimalsPlain, shownPct } from '../decimals';
import Decimal from 'decimal.js';
import { comboBuyingPower, type ComboLeg } from '../options/combo';
import { optionStressLoss } from '../options/reserve';
import { OPTIONS_DEFAULTS } from '../options/trading';
import {
  assetSide,
  awaitsEntry,
  blockAction,
  blockLegIds,
  blockTitle,
  isAssetBlock,
  isLegSet,
  isSoldSet,
  outcomeWordsOf,
  processBlocks,
  type AssetSide,
  type BlockAction,
  type BlockWithLeg,
  type ProcessOutcome,
} from './process';
import type { ProcessBlock, ProcessExit, StrategyDefinition } from './schema';
import { legExitWords } from './process-leg-exits';
import { IV_RANK_MIN_HISTORY, type OptionSignal } from '../options/signals';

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
  /** The block that opened it. */
  blockId: string | null;
  /** The leg of the block's set (the order's planned leg id); absent reads as the block's id. */
  legId?: string | null | undefined;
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
  /**
   * N734: waiting at Block 1 for the Entry condition to fire (an outcome set
   * to Wait for Entry conditions, or the start of a run whose process waits):
   * it opens nothing until then.
   */
  waiting?: boolean | undefined;
  /** The block's order that opened this unit's position, and its place in that order. */
  open?: TrackOpen | undefined;
  /**
   * The unit's own lot ledger (D1, N427): +1 when its sold put is assigned or
   * its Asset Buy fills, −1 when its call is called away; an Asset Sell sells
   * them all. Absent on tracks from before the amendment (`withLots`).
   */
  lots?: number | undefined;
}

export interface TrackOpen {
  attempt: number;
  slot: number;
  /**
   * A leg set's legs placed again (D4): a leg's own order and place, where it
   * isn't the set's `attempt` and `slot`.
   */
  legs?: Record<string, { attempt: number; slot: number }> | undefined;
  /** A leg set's legs that didn't fill while the others are held: placed again next decision (D4). */
  topUp?: string[] | undefined;
  /**
   * An Asset block's order (N426): the unit's shares to move and those moved
   * by its earlier orders. `attempt` 0 is a remainder not placed yet (D5).
   */
  asset?: { shares: number; done: number } | undefined;
  /**
   * A sold set broken by an assignment (SS2, N434): the rest of its legs close,
   * short legs first, and the shares the assignment delivered are settled.
   * `shares` is what is left to settle, signed (+ long shares to sell, − short
   * shares to buy back); `lots` what the unit keeps (Hold the shares: +1 per
   * put assigned); `settle` the share order placed for them, as an Asset
   * block's (`attempt` 0: a remainder not placed yet).
   */
  broken?:
    | {
        shares: number;
        lots: number;
        settle?: { attempt: number; done: number } | undefined;
      }
    | undefined;
  /**
   * A whole sold set closing as one order (SS2, O292): the combo's key, why it
   * closes and the session it was decided in (N669: a new session judges the
   * exit again instead of retrying it).
   */
  closing?: { key: string; reason: string; on?: string | undefined } | undefined;
  /** N669: how many one-order closes of this set were placed, so each try has its own key. */
  closeTries?: number | undefined;
  /**
   * N714, N715: a sold set some of whose legs a leg exit closed on purpose (the
   * delta exit scoped to the touched leg, or the expiry-day close): the legs
   * left are held and judged on their own, never read as a broken set.
   */
  legExit?: boolean | undefined;
}

export interface ProcessMove {
  unit: number;
  fromBlockId: string;
  /** Undefined when the unit ended. */
  toBlockId: string | undefined;
  outcome: ProcessOutcome;
  /** The block's transition was Repeat. */
  repeat: boolean;
  /** N734: the transition was Wait for Entry conditions; `toBlockId` is Block 1. */
  awaitEntry?: boolean | undefined;
  /** What happened, where the outcome's own words don't say it: "held no shares; nothing to sell" (B3). */
  note?: string | undefined;
}

/**
 * Every unit at Block 1, holding nothing (§5: a new run starts fresh). Where
 * an outcome waits for the Entry conditions, the first block waits for them
 * too (N734), so every new position is gated, the first included.
 */
export function startTracks(def: StrategyDefinition, at: string): ProcessTrack[] {
  const first = def.process?.blocks[0];
  if (!first) return [];
  const waiting = awaitsEntry(def);
  return Array.from({ length: def.process?.units ?? 0 }, (_, i) => ({
    unit: i + 1,
    blockId: first.id,
    since: at,
    lots: 0,
    ...(waiting ? { waiting: true } : {}),
  }));
}

/** N734: the units waiting for the Entry conditions. */
export const waitingTracks = (tracks: readonly ProcessTrack[]): ProcessTrack[] =>
  tracks.filter((t) => t.waiting && !t.ended && !t.open);

/** N734: the Entry condition fired: every waiting unit starts again at its block (Block 1). */
export function releaseWaiting(tracks: readonly ProcessTrack[]): ProcessTrack[] {
  return tracks.map((t) => {
    if (!t.waiting) return t;
    const { waiting: _w, ...rest } = t;
    void _w;
    return rest;
  });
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
      delete t.waiting;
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
      delete t.waiting;
    }
  return withLots(
    input.def,
    tracks.map((t) => ({ ...t, lots: undefined })),
    input.lotsHeld,
  );
}

/**
 * The lot ledger for tracks that have none yet (runs started before the
 * amendment, D1): the lots the book holds go first to the units at a Sell Call
 * block, then to those an assignment brought where they are, then in unit
 * order; every other unit holds none.
 */
export function withLots(
  def: StrategyDefinition,
  tracks: readonly ProcessTrack[],
  lotsHeld: number,
): ProcessTrack[] {
  if (tracks.every((t) => t.lots !== undefined)) return tracks.map((t) => ({ ...t }));
  const blocks = processBlocks(def);
  const sellsCall = (id: string) => {
    const a = blockAction(blocks.find((b) => b.block.id === id)?.leg);
    return a?.side === 'sell' && a.right === 'call';
  };
  let left = lotsHeld - tracks.reduce((n, t) => n + (t.lots ?? 0), 0);
  const out = tracks.map((t) => ({ ...t }));
  const rank = (t: ProcessTrack) =>
    sellsCall(t.blockId) ? 0 : t.cause?.outcome === 'assigned' ? 1 : 2;
  const missing = out.filter((t) => t.lots === undefined && !t.ended);
  missing.sort((a, b) => rank(a) - rank(b) || a.unit - b.unit);
  for (const t of missing) {
    t.lots = left > 0 && rank(t) < 2 ? 1 : 0;
    left -= t.lots;
  }
  for (const t of out) t.lots ??= 0;
  return out;
}

/**
 * Reads each unit's position from the sales and moves the units whose
 * position has ended (§3). A unit's order that ended without filling its
 * place, or that is gone, leaves it in its block to try again; a roll leaves
 * it in its block with no move (C3).
 *
 * A leg set (N425) ends once every leg's place has closed: Closed early if any
 * leg was sold early, else Expired; a roll of the set is no outcome (D3). A set
 * that filled only partly is no outcome either (D4): the filled legs are
 * held, the missing ones are named in `topUp` for the next decision, and
 * nothing moves; if every filled leg closes before the set is whole, the unit
 * stays and the block opens the set again. An Asset block (N426) ends Filled
 * once the unit's shares have all moved; a part fill leaves the remainder to
 * the next decision (D5). Each move keeps the unit's lot ledger (D1).
 */
export function resolveTracks(input: {
  def: StrategyDefinition;
  tracks: readonly ProcessTrack[];
  sales: readonly ProcessSale[];
  /** Whether the order of that leg (a block's own id for one leg) and attempt is still working. */
  working: (legId: string, attempt: number) => boolean;
  /** Shares filled by an Asset block's order of that attempt. */
  assetFilled?: ((blockId: string, attempt: number) => number) | undefined;
  at: string;
}): { tracks: ProcessTrack[]; moves: ProcessMove[] } {
  const blocks = processBlocks(input.def);
  const moves: ProcessMove[] = [];
  const saleOf = (legId: string, attempt: number) =>
    input.sales.find((s) => (s.legId ?? s.blockId) === legId && s.attempt === attempt);
  const tracks = input.tracks.map((t): ProcessTrack => {
    if (t.ended || !t.open) return { ...t };
    const b = blocks.find((x) => x.block.id === t.blockId);
    const r =
      b && isAssetBlock(b)
        ? resolveAsset(t, t.open, b, input)
        : b && isSoldSet(b)
          ? resolveSoldSet(t, t.open, b, input, saleOf)
          : b && isLegSet(b)
            ? resolveSet(t, t.open, b, input.working, saleOf)
            : resolveOne(t, t.open, input.working, saleOf);
    if (r.kind === 'stay') return r.track;
    return moveUnit(
      t,
      b,
      r.outcome,
      { at: input.at, first: input.def.process?.blocks[0]?.id },
      moves,
      r.lots,
    );
  });
  return { tracks, moves };
}

type Resolved =
  | { kind: 'stay'; track: ProcessTrack }
  | { kind: 'move'; outcome: ProcessOutcome; lots?: number | undefined };

/** The close that covers a place in a sale, closes taken oldest first. */
export function closeAt(
  sale: Pick<ProcessSale, 'closes'>,
  slot: number,
): SaleCloseKind | undefined {
  let upTo = ZERO;
  for (const c of sale.closes) {
    upTo = upTo.plus(c.contracts);
    if (upTo.gt(slot)) return c.kind;
  }
  return undefined;
}

function resolveOne(
  t: ProcessTrack,
  open: TrackOpen,
  working: (legId: string, attempt: number) => boolean,
  saleOf: (legId: string, attempt: number) => ProcessSale | undefined,
): Resolved {
  const { attempt, slot } = open;
  if (working(t.blockId, attempt)) return { kind: 'stay', track: { ...t } };
  const sale = saleOf(t.blockId, attempt);
  if (!sale || new Decimal(sale.contracts).lte(slot))
    return { kind: 'stay', track: { ...t, open: undefined } };
  const kind = closeAt(sale, slot);
  if (!kind) return { kind: 'stay', track: { ...t } };
  if (kind === 'rolled') return { kind: 'stay', track: { ...t, open: undefined } };
  return { kind: 'move', outcome: kind };
}

function resolveSet(
  t: ProcessTrack,
  open: TrackOpen,
  b: BlockWithLeg,
  working: (legId: string, attempt: number) => boolean,
  saleOf: (legId: string, attempt: number) => ProcessSale | undefined,
): Resolved {
  const legs = blockLegIds(b.block).map((legId) => {
    const place = open.legs?.[legId] ?? { attempt: open.attempt, slot: open.slot };
    if (working(legId, place.attempt)) return { legId, state: 'working' as const };
    const sale = saleOf(legId, place.attempt);
    if (!sale || new Decimal(sale.contracts).lte(place.slot))
      return { legId, state: 'missing' as const };
    const kind = closeAt(sale, place.slot);
    return kind ? { legId, state: 'closed' as const, kind } : { legId, state: 'open' as const };
  });
  const stay = (o: TrackOpen | undefined): Resolved => ({ kind: 'stay', track: { ...t, open: o } });
  if (legs.some((l) => l.state === 'working')) return stay({ ...open, topUp: undefined });
  const missing = legs.filter((l) => l.state === 'missing').map((l) => l.legId);
  const closed = legs.filter((l) => l.state === 'closed');
  const held = legs.filter((l) => l.state === 'open');
  if (missing.length === legs.length) return stay(undefined);
  if (missing.length > 0) {
    // D4: the filled legs are held and the missing ones placed again; once
    // every filled leg has closed, the set never opened whole: no outcome.
    if (held.length === 0) return stay(undefined);
    return stay({ ...open, topUp: closed.length === 0 ? missing : undefined });
  }
  if (held.length > 0) return stay({ ...open, topUp: undefined });
  const kinds = closed.map((l) => l.kind);
  if (kinds.includes('rolled')) return stay(undefined);
  return { kind: 'move', outcome: kinds.includes('closedEarly') ? 'closedEarly' : 'expired' };
}

/**
 * A sold set (SS2, N433, N434): opened as one multi-leg order, so its legs
 * fill together or not at all (O292). It ends once every leg's place has
 * closed and, after an assignment, the delivered shares are settled; its one
 * outcome is Assigned if any leg was assigned, else Closed early if any leg
 * was closed early, else Expired (O294). An assigned leg breaks the set: the
 * pass closes the rest, short legs first, and sells the put's shares (or, on
 * Hold the shares, keeps them as the unit's lot) and buys back a call's
 * (O295); the unit stays on its block until then. A roll of the whole set is
 * no outcome (D3).
 */
function resolveSoldSet(
  t: ProcessTrack,
  open: TrackOpen,
  b: BlockWithLeg,
  input: {
    working: (legId: string, attempt: number) => boolean;
    assetFilled?: ((blockId: string, attempt: number) => number) | undefined;
  },
  saleOf: (legId: string, attempt: number) => ProcessSale | undefined,
): Resolved {
  const hold = b.block.assignedShares === 'hold';
  const legs = b.legs.map((leg) => {
    const place = open.legs?.[leg.id] ?? { attempt: open.attempt, slot: open.slot };
    const base = { right: leg.option?.right, sold: leg.side === 'sell_short' };
    if (input.working(leg.id, place.attempt)) return { ...base, state: 'working' as const };
    const sale = saleOf(leg.id, place.attempt);
    if (!sale || new Decimal(sale.contracts).lte(place.slot))
      return { ...base, state: 'missing' as const };
    const kind = closeAt(sale, place.slot);
    return kind ? { ...base, state: 'closed' as const, kind } : { ...base, state: 'open' as const };
  });
  const stay = (o: TrackOpen | undefined): Resolved => ({ kind: 'stay', track: { ...t, open: o } });
  if (legs.some((l) => l.state === 'working')) return stay({ ...open });
  if (legs.every((l) => l.state === 'missing')) return stay(undefined);
  const assigned = legs.filter((l) => l.state === 'closed' && l.kind === 'assigned');
  const held = legs.filter((l) => l.state === 'open');
  const partial = legs.some((l) => l.state === 'missing');
  if (assigned.length > 0 || partial) {
    // Each assigned short put delivers 100 shares, each short call takes 100 (−).
    let shares = 0;
    let lots = 0;
    for (const l of assigned) {
      if (l.right === 'call') shares -= MULTIPLIER;
      else if (hold) lots += 1;
      else shares += MULTIPLIER;
    }
    const prior = open.broken?.settle;
    if (prior && prior.attempt > 0 && input.working(b.block.id, prior.attempt))
      return stay({ ...open, closing: undefined, broken: { shares, lots, settle: prior } });
    const done = prior
      ? prior.done + (prior.attempt > 0 ? (input.assetFilled?.(b.block.id, prior.attempt) ?? 0) : 0)
      : 0;
    const settled = done >= Math.abs(shares);
    if (held.length === 0 && settled) {
      // A set that never opened whole (no leg assigned) has no outcome: the block opens it again.
      if (assigned.length === 0) return stay(undefined);
      return { kind: 'move', outcome: 'assigned', lots };
    }
    // The order has ended (or none was placed): what it moved is kept, and any rest goes next pass.
    const settle = prior || done > 0 ? { attempt: 0, done } : undefined;
    return stay({ ...open, closing: undefined, broken: { shares, lots, settle } });
  }
  if (held.length > 0) return stay({ ...open });
  const kinds = legs.map((l) => (l.state === 'closed' ? l.kind : undefined));
  if (kinds.includes('rolled')) return stay(undefined);
  return { kind: 'move', outcome: kinds.includes('closedEarly') ? 'closedEarly' : 'expired' };
}

/**
 * The buying power a sold set holds per set (SS2, N435), as Alpaca reserves
 * it: the full width plus any debit, ignoring the credit (O241). A block that
 * holds assigned shares reserves each short put's strike instead, the cash its
 * shares would take. Undefined when the legs, as picked, have no limit to
 * their loss, unless the block allows undefined risk (N560): then its stress
 * loss at the underlying's price (`optionStressLoss`), the figure exposure and
 * buying power count it at.
 */
export function soldSetReserve(
  b: Pick<BlockWithLeg, 'block'>,
  legs: readonly {
    right: 'call' | 'put';
    strike: Decimal.Value;
    sign: 1 | -1;
    price: Decimal.Value;
  }[],
  /** The underlying's price now; only an undefined-risk set reads it. */
  underlyingPrice?: Decimal.Value,
): Decimal | undefined {
  const combo: ComboLeg[] = legs.map((l) => ({
    right: l.right,
    strike: l.strike,
    quantity: l.sign,
  }));
  const debit = legs.reduce((sum, l) => sum.plus(new Decimal(l.price).times(l.sign)), ZERO);
  const width =
    comboBuyingPower(combo, debit, MULTIPLIER) ??
    (b.block.allowUndefinedRisk && underlyingPrice !== undefined
      ? optionStressLoss(combo, underlyingPrice, { debit, multiplier: MULTIPLIER })
      : undefined);
  if (!width || b.block.assignedShares !== 'hold') return width;
  const strikes = legs
    .filter((l) => l.right === 'put' && l.sign < 0)
    .reduce((sum, l) => sum.plus(new Decimal(l.strike).times(MULTIPLIER)), ZERO);
  return Decimal.max(width, strikes);
}

/** Shares a broken sold set still has to settle, signed (+ to sell, − to buy back). */
export function unsettledShares(open: TrackOpen | undefined): number {
  const b = open?.broken;
  if (!b || b.shares === 0) return 0;
  const left = Math.max(0, Math.abs(b.shares) - (b.settle?.done ?? 0));
  return Math.sign(b.shares) * left;
}

function resolveAsset(
  t: ProcessTrack,
  open: TrackOpen,
  b: BlockWithLeg,
  input: {
    working: (legId: string, attempt: number) => boolean;
    assetFilled?: ((blockId: string, attempt: number) => number) | undefined;
  },
): Resolved {
  const a = open.asset ?? { shares: 0, done: 0 };
  if (open.attempt > 0 && input.working(b.block.id, open.attempt))
    return { kind: 'stay', track: { ...t } };
  const done =
    a.done + (open.attempt > 0 ? (input.assetFilled?.(b.block.id, open.attempt) ?? 0) : 0);
  if (done >= a.shares) return { kind: 'move', outcome: 'filled' };
  // Nothing moved: the block tries again at the next decision, from the book then.
  if (done === 0) return { kind: 'stay', track: { ...t, open: undefined } };
  return {
    kind: 'stay',
    track: { ...t, open: { attempt: 0, slot: 0, asset: { shares: a.shares, done } } },
  };
}

/** The unit's lots after an outcome at its block (D1). */
function lotsAfter(t: ProcessTrack, b: BlockWithLeg | undefined, outcome: ProcessOutcome) {
  const lots = t.lots ?? 0;
  if (!b) return lots;
  const asset = assetSide(b);
  if (asset && outcome === 'filled') {
    const shares = t.open?.asset?.shares ?? 0;
    return asset === 'buy'
      ? lots + Math.max(1, Math.round(shares / MULTIPLIER))
      : Math.max(0, lots - Math.round(shares / MULTIPLIER));
  }
  const a = blockAction(b.leg);
  if (outcome === 'assigned' && a?.side === 'sell')
    return a.right === 'put' ? lots + 1 : Math.max(0, lots - 1);
  return lots;
}

function moveUnit(
  t: ProcessTrack,
  b: BlockWithLeg | undefined,
  kind: ProcessOutcome,
  /** The run's moment, and its Block 1 (N734: where a waiting unit starts again). */
  { at, first }: { at: string; first: string | undefined },
  moves: ProcessMove[],
  /** A sold set's: the lots its unit keeps (Hold the shares). */
  setLots?: number | undefined,
): ProcessTrack {
  const target = b?.block.on[kind] ?? { kind: 'repeat' as const };
  const cause = { outcome: kind, fromBlockId: t.blockId };
  const lots = setLots !== undefined ? (t.lots ?? 0) + setLots : lotsAfter(t, b, kind);
  if (target.kind === 'end') {
    moves.push({
      unit: t.unit,
      fromBlockId: t.blockId,
      toBlockId: undefined,
      outcome: kind,
      repeat: false,
    });
    return { ...t, open: undefined, ended: true, since: at, cause, lots };
  }
  if (target.kind === 'awaitEntry') {
    // N734: the cycle closes; the unit waits at Block 1 for the Entry conditions.
    const to = first ?? t.blockId;
    moves.push({
      unit: t.unit,
      fromBlockId: t.blockId,
      toBlockId: to,
      outcome: kind,
      repeat: false,
      awaitEntry: true,
    });
    return { unit: t.unit, blockId: to, since: at, cause, lots, waiting: true };
  }
  const to = target.kind === 'block' ? target.blockId : t.blockId;
  moves.push({
    unit: t.unit,
    fromBlockId: t.blockId,
    toBlockId: to,
    outcome: kind,
    repeat: target.kind === 'repeat',
  });
  return { unit: t.unit, blockId: to, since: at, cause, lots };
}

/**
 * B3: a unit at an Asset Sell block holding no lots of its own completes at
 * once, Filled, with nothing to sell; its transition follows on the same
 * pass. Only at the decision, behind the gate that holds every decision while
 * an assignment waits for the broker's record (F7, D2), so shares on their way
 * are never taken for none.
 */
export function completeEmptySells(input: {
  def: StrategyDefinition;
  tracks: readonly ProcessTrack[];
  at: string;
}): { tracks: ProcessTrack[]; moves: ProcessMove[]; why: string[] } {
  const blocks = processBlocks(input.def);
  const moves: ProcessMove[] = [];
  const why: string[] = [];
  const units = input.def.process?.units ?? 1;
  const tracks = input.tracks.map((t) => {
    const b = blocks.find((x) => x.block.id === t.blockId);
    if (t.ended || t.open || t.waiting || !b || assetSide(b) !== 'sell' || (t.lots ?? 0) > 0)
      return { ...t };
    why.push(
      `Block ${b.index + 1} (${blockTitle(b)}): ${units > 1 ? `unit ${t.unit} ` : ''}held no shares; nothing to sell`,
    );
    const next = moveUnit(
      { ...t, open: { attempt: 0, slot: 0, asset: { shares: 0, done: 0 } } },
      b,
      'filled',
      { at: input.at, first: input.def.process?.blocks[0]?.id },
      moves,
    );
    const last = moves[moves.length - 1];
    if (last) last.note = 'held no shares; nothing to sell';
    return next;
  });
  return { tracks, moves, why };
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
   * A Sell Call block: how many of those units hold a lot of their own (D1);
   * a unit with none waits. Absent reads as every unit.
   */
  covered?: number | undefined;
  /**
   * Per share: the strike a sold put pledges, or the price a bought contract
   * costs. Undefined when no contract could be picked.
   */
  price?: Decimal.Value | undefined;
  /**
   * A sold set (SS2, N435): `price` is the set's reserve per share, its
   * buying power as Alpaca holds it (the full width, plus any debit), or the
   * short puts' strikes when the block holds assigned shares.
   */
  reserve?: boolean | undefined;
}

export interface ProcessSizing {
  sizes: Map<string, number>;
  /** The book's numbers, as the Wheel's record has them. */
  lotsHeld: number;
  calls: number;
  puts: number;
  buys: number;
  /** Sold sets opened (SS2). */
  sets: number;
  why: string[];
  /** The cash the sizes leave (G3), for the Asset Buys after them. */
  cashLeft: Decimal;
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
  let sets = 0;
  const rank = (w: BlockWant) =>
    w.reserve ? 2 : w.action.side === 'sell' ? (w.action.right === 'call' ? 0 : 1) : 2;
  const ordered = [...input.wants].sort((a, b) => rank(a) - rank(b) || a.index - b.index);
  for (const w of ordered) {
    const name = `Block ${w.index + 1} (${w.title})`;
    if (w.wanting <= 0) continue;
    let n = 0;
    if (w.reserve) {
      // A sold set's shares and cover are its own legs: only the cash bounds it (§4).
      if (w.price !== undefined) {
        const each = new Decimal(w.price).times(m);
        const fits = each.gt(0) ? cash.div(each).floor().toNumber() : w.wanting;
        n = Math.min(w.wanting, fits);
        if (n < w.wanting)
          why.push(
            `${name}: ${n === 0 ? 'no set sized' : `sized ${n} set${n === 1 ? '' : 's'} of ${w.wanting}`}: cash available of ${money(cash)} covers ${n} at the set's reserve of ${money(each)} each`,
          );
        cash = cash.minus(each.times(n));
      }
      sets += n;
    } else if (w.action.side === 'sell' && w.action.right === 'call') {
      const free = Math.max(0, lotsHeld - input.callsOpen - calls);
      const own = Math.min(w.wanting, w.covered ?? w.wanting);
      n = Math.min(own, free);
      const without = w.wanting - own;
      if (n < w.wanting && lotsHeld === 0)
        why.push(`${name} waits: no shares are held to cover a call`);
      else if (without > 0)
        why.push(
          `${name}: ${unitsWord(without)} wait${without === 1 ? 's' : ''}: ${without === 1 ? 'it holds' : 'they hold'} no shares of ${without === 1 ? 'its' : 'their'} own to cover a call`,
        );
      if (lotsHeld > 0 && n < own)
        why.push(
          `${name}: ${unitsWord(own - n)} wait${own - n === 1 ? 's' : ''}: the ${lotsHeld * m} shares held already cover the calls open`,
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
        why.push(`${name}: no put sized: no put contract could be picked this time`);
      else if (room > 0 && w.price !== undefined) {
        const each = new Decimal(w.price).times(m);
        const fits = each.gt(0) ? cash.div(each).floor().toNumber() : 0;
        n = Math.min(room, fits);
        if (n < room)
          why.push(
            n === 0
              ? `${name}: no put sized: cash available of ${money(cash)} doesn't cover a put at strike ${new Decimal(w.price).toString()} (${money(each)} each)`
              : `${name}: sized ${n} put${n === 1 ? '' : 's'} of the ${room} units free: cash available of ${money(cash)} covers ${n} at strike ${new Decimal(w.price).toString()} (${money(each)} each)`,
          );
        cash = cash.minus(each.times(n));
      }
      puts += n;
    } else {
      if (w.price === undefined)
        why.push(
          `${name}: nothing sized to buy: no ${w.action.right} contract could be picked this time`,
        );
      else {
        const each = new Decimal(w.price).times(m);
        const fits = each.gt(0) ? cash.div(each).floor().toNumber() : 0;
        n = Math.min(w.wanting, fits);
        if (n < w.wanting)
          why.push(
            `${name}: ${n === 0 ? 'nothing sized to buy' : `sized ${n} of ${w.wanting} to buy`}: cash available of ${money(cash)} covers ${n} at ${money(each)} each`,
          );
        cash = cash.minus(each.times(n));
      }
      buys += n;
    }
    if (n > 0) sizes.set(w.blockId, n);
  }
  return { sizes, lotsHeld, calls, puts, buys, sets, why, cashLeft: cash };
}

// ---------------------------------------------------------------------------
// Asset blocks: what each unit's share order moves today (B2, D1; N427)
// ---------------------------------------------------------------------------

export interface AssetWant {
  blockId: string;
  index: number;
  title: string;
  side: AssetSide;
  /** Each unit at the block with nothing working: its shares to move (a Sell: its lots × 100). */
  units: readonly { unit: number; shares: number }[];
}

/** The app's slippage on a market order (5 bps), so a Buy the cash covers is covered at the fill. */
export const ASSET_BUY_SLIPPAGE_BPS = 5;

/**
 * Which units' share orders go today. Sells first, in block order: a unit
 * sells its own lots, and only while the unencumbered shares (shares held −
 * 100 × short calls open, less what this pass already sells) cover them, so a
 * sale never leaves a call uncovered (the earmark rule, F6). Under the lot
 * ledger that can't bind; it stays as the safety check (D1). Then buys: one
 * lot each, only when the cash covers the whole lot at the price plus
 * slippage; never a part lot (B2).
 */
export function sizeAssets(input: {
  sharesHeld: Decimal.Value;
  callsOpen: number;
  cashAvailable: Decimal.Value;
  /** The underlying's price now. */
  price: Decimal.Value;
  wants: readonly AssetWant[];
  units: number;
  multiplier?: number | undefined;
}): {
  orders: { blockId: string; unit: number; shares: number }[];
  why: string[];
  cashLeft: Decimal;
} {
  const m = input.multiplier ?? MULTIPLIER;
  let free = new Decimal(input.sharesHeld).minus(input.callsOpen * m);
  let cash = Decimal.max(new Decimal(input.cashAvailable), ZERO);
  const each = new Decimal(input.price).times(1 + ASSET_BUY_SLIPPAGE_BPS / 10_000);
  const orders: { blockId: string; unit: number; shares: number }[] = [];
  const why: string[] = [];
  const who = (unit: number) => (input.units > 1 ? `unit ${unit}` : 'the run');
  const ordered = [...input.wants].sort(
    (a, b) => Number(a.side === 'buy') - Number(b.side === 'buy') || a.index - b.index,
  );
  for (const w of ordered) {
    const name = `Block ${w.index + 1} (${w.title})`;
    for (const u of w.units) {
      if (u.shares <= 0) continue;
      if (w.side === 'sell') {
        if (free.lt(u.shares)) {
          why.push(
            `${name}: ${who(u.unit)} waits: of the ${new Decimal(input.sharesHeld).toString()} shares held, ${input.callsOpen * m} cover open calls, so selling ${u.shares} would leave a call uncovered`,
          );
          continue;
        }
        free = free.minus(u.shares);
        orders.push({ blockId: w.blockId, unit: u.unit, shares: u.shares });
        continue;
      }
      const cost = each.times(u.shares);
      if (cash.lt(cost)) {
        why.push(
          `${name}: ${who(u.unit)} waits: cash available of ${money(cash)} doesn't cover ${u.shares} shares at ${money(input.price)} (${money(cost)} with slippage)`,
        );
        continue;
      }
      cash = cash.minus(cost);
      orders.push({ blockId: w.blockId, unit: u.unit, shares: u.shares });
    }
  }
  return { orders, why, cashLeft: cash };
}

// ---------------------------------------------------------------------------
// Block exits (§2): a profit target and a close N days before expiry
// ---------------------------------------------------------------------------

export type BlockExitHit =
  | { kind: 'optionTarget'; pct: string }
  | { kind: 'optionDte'; days: number }
  | {
      kind: 'optionStop';
      multiple: string;
      /** Per share: the credit taken at entry, and the buy-back cost that fired. */
      credit: string;
      cost: string;
    };

/**
 * A leg set's combined position for its exits (A2): what its legs cost to
 * open and are worth now, per share, summed; undefined now while any leg has
 * no quote. A set with sold legs (SS2, O296) nets them: one that took a credit
 * reads as sold, its credit against what closing every leg costs now; one
 * that paid a debit reads as bought, as before.
 */
export function setPosition(
  legs: readonly {
    openPrice: Decimal.Value;
    priceNow: Decimal.Value | undefined;
    /** −1 for a sold leg; absent reads as bought. */
    sign?: 1 | -1 | undefined;
  }[],
): { openPrice: Decimal; priceNow: Decimal | undefined; side: 'buy' | 'sell' } {
  let open = ZERO;
  let now: Decimal | undefined = ZERO;
  for (const l of legs) {
    const sign = l.sign ?? 1;
    open = open.plus(new Decimal(l.openPrice).times(sign));
    now =
      now && l.priceNow !== undefined ? now.plus(new Decimal(l.priceNow).times(sign)) : undefined;
  }
  // Net paid (+) or taken in (−): a credit reads as a sale of the set.
  if (open.lt(0)) return { openPrice: open.neg(), priceNow: now?.neg(), side: 'sell' };
  return { openPrice: open, priceNow: now, side: 'buy' };
}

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
  /**
   * N668: per share, what closing gets now at the touch (a short bought back
   * at the ask, a long sold at the bid). The profit target reads it when
   * given; back tests, which have one price, leave it out.
   */
  targetPriceNow?: Decimal.Value | undefined;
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
    const targetNow = input.targetPriceNow ?? input.priceNow;
    if (e.kind === 'optionTarget' && targetNow !== undefined) {
      const open = new Decimal(input.openPrice);
      if (!open.gt(0)) continue;
      const now = new Decimal(targetNow);
      const gain = input.side === 'sell' ? open.minus(now) : now.minus(open);
      if (gain.div(open).times(100).gte(e.pct)) return { kind: 'optionTarget', pct: e.pct };
    }
    // The credit-multiple stop (N565): a sold position whose buy-back cost has
    // reached M x the credit, inclusive. The net loss there is (M - 1) x credit.
    if (e.kind === 'optionStop' && input.side === 'sell' && input.priceNow !== undefined) {
      const credit = new Decimal(input.openPrice);
      if (!credit.gt(0)) continue;
      const cost = new Decimal(input.priceNow);
      if (cost.gte(credit.times(e.multiple)))
        return {
          kind: 'optionStop',
          multiple: e.multiple,
          credit: credit.toString(),
          cost: cost.toString(),
        };
    }
  }
  return undefined;
}

/** The buy-back cost at which a credit-multiple stop fires, and the net loss there (N565). */
export function optionStopLevels(
  credit: Decimal.Value,
  multiple: Decimal.Value,
): { trigger: Decimal; loss: Decimal } {
  const c = new Decimal(credit);
  const trigger = c.times(multiple);
  return { trigger, loss: trigger.minus(c) };
}

/** "the buy-back cost reached 2 × the credit ($12.40 against a credit of $6.20 a share; net loss $6.20 a share)". */
export function optionStopWords(hit: Extract<BlockExitHit, { kind: 'optionStop' }>): string {
  const credit = new Decimal(hit.credit);
  const cost = new Decimal(hit.cost);
  const d = (v: Decimal) => `$${v.toFixed(2)}`;
  return `the buy-back cost reached ${new Decimal(hit.multiple).toString()} × the credit (${d(cost)} against a credit of ${d(credit)} a share; net loss ${d(cost.minus(credit))} a share)`;
}

/** "Closed early: the block's profit target of 100% was reached." */
export function blockExitReason(hit: BlockExitHit, blockName: string, set = false): string {
  const what = set ? 'every leg of the set' : 'the contract';
  if (hit.kind === 'optionStop')
    return `Closed early: ${blockName}'s stop fired: ${optionStopWords(hit)}, so the app closes ${what} and the block's Closed early transition follows.`;
  return hit.kind === 'optionTarget'
    ? `Closed early: ${blockName}'s profit target of ${shownPct(hit.pct)}% was reached${set ? ' on the set' : ''}, so the app closes ${what} and the block's Closed early transition follows.`
    : `Closed early: ${blockName} closes ${set ? what : 'its contract'} ${hit.days} day${hit.days === 1 ? '' : 's'} before expiry, and the block's Closed early transition follows.`;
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
  const what = (from ? outcomeWordsOf(from, move.outcome) : `When the ${move.outcome}`).replace(
    /^When /,
    '',
  );
  const who = units > 1 ? `unit ${move.unit}` : 'the run';
  const lead = move.note
    ? `${fromName.charAt(0).toUpperCase()}${fromName.slice(1)} ${move.note}`
    : `${what.charAt(0).toUpperCase()}${what.slice(1)} at ${fromName}`;
  if (!move.toBlockId) return `${lead}, so ${who} ends the process there.`;
  if (move.awaitEntry)
    return `${lead}, so ${who} waits for the Entry conditions, then starts again at ${to ? `Block ${to.index + 1} (${blockTitle(to)})` : 'Block 1'}.`;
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

// ---------------------------------------------------------------------------
// The run view's words (P3, N429)
// ---------------------------------------------------------------------------

/** "the put was assigned", "the legs reached expiry", "the shares were sold": an outcome, past tense. */
export function outcomePastWords(
  b: Pick<BlockWithLeg, 'block' | 'leg' | 'legs'>,
  outcome: ProcessOutcome,
): string {
  if (isAssetBlock(b))
    return assetSide(b) === 'sell' ? 'the shares were sold' : 'the shares were bought';
  if (isLegSet(b)) {
    if (outcome === 'expired') return 'the legs reached expiry';
    if (outcome === 'assigned') return 'a leg of the set was assigned';
    return isSoldSet(b) ? 'the legs were closed early' : 'the legs were sold early';
  }
  const action = blockAction(b.leg);
  const what = action?.right ?? 'option';
  const sold = action?.side !== 'buy';
  switch (outcome) {
    case 'expired':
      return sold ? `the ${what} expired worthless` : `the ${what} reached expiry`;
    case 'assigned':
      return what === 'call' ? 'the call was called away' : `the ${what} was assigned`;
    case 'closedEarly':
      return sold ? `the ${what} was bought back early` : `the ${what} was sold early`;
    case 'filled':
      return 'the shares were bought';
  }
}

/** "the put was assigned at Block 1 (Sell put)": what brought a unit to its block (§6). */
export function causeWords(
  def: StrategyDefinition,
  cause: { outcome: ProcessOutcome; fromBlockId: string },
): string {
  const from = processBlocks(def).find((b) => b.block.id === cause.fromBlockId);
  if (!from) return `the position ended at a removed block`;
  return `${outcomePastWords(from, cause.outcome)} at ${blockName(def, cause.fromBlockId)}`;
}

/** "Block 2 — Sell call", the run view's "Now on" (§6). */
export function nowOnWords(def: StrategyDefinition, blockId: string): string {
  const b = processBlocks(def).find((x) => x.block.id === blockId);
  return b ? `Block ${b.index + 1} — ${blockTitle(b)}` : 'a removed block';
}

/** A block's exit in words, as the editor sets it. */
export function processExitWords(exit: ProcessExit, set = false): string {
  const what = set ? 'the legs' : 'it';
  switch (exit.kind) {
    case 'optionTarget':
      return `Close ${what} at a profit of ${shownPct(exit.pct)}% of the premium`;
    case 'optionDte':
      return `Close ${what} ${exit.days} ${exit.days === 1 ? 'day' : 'days'} before expiry`;
    case 'optionRoll':
      return `Roll ${what} ${exit.days} ${exit.days === 1 ? 'day' : 'days'} before expiry`;
    case 'optionStop':
      return `Close ${what} when buying ${set ? 'them' : 'it'} back costs ${exit.multiple} × the credit (a net loss of ${new Decimal(exit.multiple).minus(1).toString()} × the credit)`;
    case 'optionDelta':
    case 'optionPin':
      return legExitWords(exit, set);
  }
}

/** What a unit's open position still waits for (D4, D5), or nothing. */
export function trackWaitWords(def: StrategyDefinition, track: ProcessTrack): string | undefined {
  const b = processBlocks(def).find((x) => x.block.id === track.blockId);
  const open = track.open;
  if (track.waiting && !track.ended)
    return 'waiting for the Entry conditions; it starts this block when they qualify at a check';
  if (!b || !open) return undefined;
  if (open.broken) {
    const left = unsettledShares(open);
    const shares =
      left > 0
        ? `, and the ${left} shares it delivered are sold`
        : left < 0
          ? `, and the ${-left} shares it took are bought back`
          : open.broken.lots > 0
            ? `; the shares it delivered are kept as the unit's lot`
            : '';
    return `A leg of the set was assigned: the rest of the set closes, short legs first${shares}`;
  }
  if (open.closing) return `Closing the set as one order: ${open.closing.reason}`;
  if (open.asset && open.asset.done < open.asset.shares) {
    const verb = assetSide(b) === 'sell' ? 'sold' : 'bought';
    return `${open.asset.done} of ${open.asset.shares} shares ${verb}; the rest goes at the next decision`;
  }
  if (open.topUp && open.topUp.length > 0) {
    const legs = open.topUp.map((id) => {
      const leg = b.legs.find((l) => l.id === id);
      return `the ${leg?.option?.right ?? 'option'} leg`;
    });
    return `${legs.join(' and ')} didn't fill; placed again at the next decision`;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// P2 (N566): the IV-percentile entry gate
// ---------------------------------------------------------------------------

/** What a block's IV gate read on a decision, and whether the block may open. */
export interface IvGateReading {
  pass: boolean;
  /** Unknown: no stored reading in the last 5 trading days, or one still warming up. */
  unknown: boolean;
  percentile: number | null;
  asOf: string | null;
  /** Prior days of IV30 the percentile was computed over (it needs 120). */
  historyDays: number | null;
  /** A known reading outside the range (N716): under its lower bound or over its upper. */
  outside?: 'below' | 'above';
  /** "IV percentile 57.49 on 2026-12-03 (247 days of history) is at or above 50". */
  words: string;
}

type IvGate = NonNullable<ProcessBlock['ivGate']>;

const pctWords = (v: number) => twoDecimalsPlain(v);

/** The range's bounds (N716); `minPercentile` alone is the gate saved before the range. */
export function ivGateBounds(gate: IvGate): { lower?: number; upper?: number } {
  return {
    ...(gate.minPercentile !== undefined ? { lower: gate.minPercentile } : {}),
    ...(gate.maxPercentile !== undefined ? { upper: gate.maxPercentile } : {}),
  };
}

/** "at least 50", "at most 30", "20 to 40": what the gate needs. */
export function ivGateNeeds(gate: IvGate): string {
  const { lower, upper } = ivGateBounds(gate);
  if (lower !== undefined && upper !== undefined) return `${pctWords(lower)} to ${pctWords(upper)}`;
  if (upper !== undefined) return `at most ${pctWords(upper)}`;
  return `at least ${pctWords(lower ?? 0)}`;
}

/** "the range up to 30", "the range from 50", "the range 20 to 40". */
export function ivGateRange(gate: IvGate): string {
  return rangeWords(gate);
}

function rangeWords(gate: IvGate): string {
  const { lower, upper } = ivGateBounds(gate);
  if (lower !== undefined && upper !== undefined)
    return `the range ${pctWords(lower)} to ${pctWords(upper)}`;
  if (upper !== undefined) return `the range up to ${pctWords(upper)}`;
  return `the range from ${pctWords(lower ?? 0)}`;
}

/**
 * The gate on the signal visible now (`signalAt`, the existing stock-strategy
 * rule): the latest stored day whose close has passed, at most 5 trading days
 * old. Unknown never opens (D4). Both bounds are inclusive (N716): a reading
 * equal to a bound opens. A floor-only gate reads exactly as before the range.
 */
export function ivGateCheck(
  gate: IvGate,
  signal: OptionSignal | undefined,
  symbol: string,
): IvGateReading {
  const { lower, upper } = ivGateBounds(gate);
  if (!signal)
    return {
      pass: false,
      unknown: true,
      percentile: null,
      asOf: null,
      historyDays: null,
      words: `sat out: ${symbol}'s IV percentile is unknown: no stored reading in the last 5 trading days (the gate needs ${ivGateNeeds(gate)})`,
    };
  const v = signal.values.iv_percentile_252d;
  const base = { asOf: signal.asOfDate, historyDays: signal.ivHistoryDays };
  if (v === null || v === undefined)
    return {
      ...base,
      pass: false,
      unknown: true,
      percentile: null,
      words:
        signal.ivHistoryDays < IV_RANK_MIN_HISTORY
          ? `sat out: ${symbol}'s IV percentile is unknown on ${signal.asOfDate}: ${signal.ivHistoryDays} of the ${IV_RANK_MIN_HISTORY} days of IV history it needs`
          : `sat out: ${symbol}'s IV percentile is unknown on ${signal.asOfDate}`,
    };
  const outside: IvGateReading['outside'] =
    lower !== undefined && v < lower
      ? 'below'
      : upper !== undefined && v > upper
        ? 'above'
        : undefined;
  const reading = `${symbol}'s IV percentile ${pctWords(v)} on ${signal.asOfDate}`;
  const floorOnly = upper === undefined;
  if (!outside) {
    const within =
      lower !== undefined && upper !== undefined
        ? `is between ${pctWords(lower)} and ${pctWords(upper)}`
        : floorOnly
          ? `is at or above ${pctWords(lower ?? 0)}`
          : `is at or below ${pctWords(upper)}`;
    return {
      ...base,
      pass: true,
      unknown: false,
      percentile: v,
      words: `${reading} (${signal.ivHistoryDays} days of history) ${within}`,
    };
  }
  // A floor-only gate keeps its words from before the range (R1).
  const why =
    outside === 'below'
      ? floorOnly
        ? `is below ${pctWords(lower ?? 0)}`
        : `is below ${pctWords(lower ?? 0)}, outside ${rangeWords(gate)}`
      : `is above ${pctWords(upper ?? 100)}, outside ${rangeWords(gate)}`;
  return {
    ...base,
    pass: false,
    unknown: false,
    percentile: v,
    outside,
    words: `sat out: ${reading} ${why}`,
  };
}

/** "Enter only when the IV percentile (1 year) is 50 or more; an unknown reading sits out". */
export function ivGateWords(gate: IvGate): string {
  const { lower, upper } = ivGateBounds(gate);
  const range =
    lower !== undefined && upper !== undefined
      ? `between ${pctWords(lower)} and ${pctWords(upper)}`
      : upper !== undefined
        ? `${pctWords(upper)} or less`
        : `${pctWords(lower ?? 0)} or more`;
  return `Enter only when the underlying's IV percentile (1 year) is ${range}; an unknown reading sits the day out`;
}

/** The process's underlying when any of its blocks has an IV gate. */
export function ivGateUnderlying(def: StrategyDefinition): string | undefined {
  const gated = processBlocks(def).find((b) => b.block.ivGate && b.leg);
  return gated?.leg?.instrumentId;
}
