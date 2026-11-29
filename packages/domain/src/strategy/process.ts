import { randomId, type IdFactory } from './ids';
import {
  PROCESS_MAX_BLOCKS,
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
 */

export type ProcessOutcome = 'expired' | 'assigned' | 'closedEarly';
export type BlockAction = { side: 'sell' | 'buy'; right: 'put' | 'call' };

export const isProcess = (def: Pick<StrategyDefinition, 'process'>): boolean =>
  def.process !== undefined;

/** A block with its Entry leg. */
export interface BlockWithLeg {
  block: ProcessBlock;
  index: number;
  leg: PlannedOrder | undefined;
}

export function processBlocks(def: StrategyDefinition): BlockWithLeg[] {
  return (def.process?.blocks ?? []).map((block, index) => ({
    block,
    index,
    leg: def.entry.orders.find((o) => o.id === block.id),
  }));
}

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

/** The block's name, or its action in words (§2). */
export function blockTitle(b: BlockWithLeg): string {
  return b.block.name?.trim() || actionWords(blockAction(b.leg));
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
  }
}

/** "go to Block 2 (Sell call)", "repeat this block", "end the process". */
export function targetWords(def: StrategyDefinition, target: ProcessTarget | undefined): string {
  if (!target) return 'choose where to go';
  if (target.kind === 'repeat') return 'repeat this block';
  if (target.kind === 'end') return 'end the process';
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
 * expiries, cost floor, roll days) are free. Until the process runtime lands
 * (P2) only this shape runs, on the Wheel's planner.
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
 * Removes a block and its leg. Transitions that led to it are left pointing
 * at it on purpose: validation names each one, so the person chooses where
 * they lead instead of the editor guessing (§6).
 */
export function removeProcessBlock(def: StrategyDefinition, blockId: string): StrategyDefinition {
  if (!def.process || def.process.blocks.length <= 1) return def;
  return {
    ...def,
    entry: { ...def.entry, orders: def.entry.orders.filter((o) => o.id !== blockId) },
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
 * shares (options legs only in this build, so shares come only from a sold
 * put assigned and leave only on a sold call called away). Returns each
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
    for (const outcome of blockOutcomes(action)) {
      // A sold put assigned delivers shares; a sold call called away takes them.
      const after =
        outcome === 'assigned' && action?.side === 'sell' ? action.right === 'put' : holding;
      // A Sell Call with no shares opens nothing, so it can't be assigned.
      if (outcome === 'assigned' && action?.right === 'call' && !holding) continue;
      const target = b.block.on[outcome];
      if (!target) continue;
      if (target.kind === 'end') {
        if (after) endHolding.push({ fromBlockId: id, outcome });
      } else queue.push({ id: target.kind === 'repeat' ? id : target.blockId, holding: after });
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
  for (const b of blocks) {
    const at = ['process', 'blocks', b.index];
    const action = blockAction(b.leg);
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
    for (const outcome of blockOutcomes(action)) {
      const t = b.block.on[outcome];
      if (!t)
        add(
          'error',
          'process_transition_missing',
          `Block ${b.index + 1}: choose where to go ${processOutcomeWords(action, outcome).toLowerCase()}`,
          [...at, 'on', outcome],
          b.block.id,
        );
      else if (t.kind === 'block' && !ids.has(t.blockId))
        add(
          'error',
          'process_transition_target',
          `Block ${b.index + 1}: ${processOutcomeWords(action, outcome).toLowerCase()} leads to a block that was removed; choose another`,
          [...at, 'on', outcome],
          b.block.id,
        );
    }
    if (b.block.costFloor && !(action?.side === 'sell' && action.right === 'call'))
      add(
        'error',
        'process_cost_floor',
        `Block ${b.index + 1}: the cost floor is for a block that sells calls`,
        [...at, 'costFloor'],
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
  }
  const others = def.entry.orders.filter((o) => !ids.has(o.id));
  if (others.length > 0)
    add(
      'error',
      'process_extra_legs',
      'Every leg of a process belongs to a block: remove the others',
      ['entry', 'orders'],
    );
  const underlyings = new Set(def.entry.orders.map((o) => o.instrumentId));
  if (underlyings.size > 1)
    add('error', 'process_two_underlyings', 'Every block trades options on the same stock or ETF', [
      'entry',
      'orders',
    ]);
  const accounts = new Set(def.entry.orders.map((o) => o.accountId));
  if (accounts.size > 1)
    add('error', 'process_two_accounts', 'Every block trades on the same account', [
      'entry',
      'orders',
    ]);

  // P1's Start guard (Yong 2026-11-29): until the process runtime lands, only
  // the Wheel's shape runs, on the Wheel's planner.
  if (blocks.length > 0 && !isWheelShaped(def))
    add(
      'error',
      'process_not_runnable_yet',
      'Only a process in the Wheel’s shape can start for now (Block 1 sells puts, Block 2 calls, rolls as the only exit): other processes can be saved and start once the process runtime lands',
      ['process'],
    );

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
