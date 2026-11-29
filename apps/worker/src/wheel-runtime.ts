import {
  insertCycle,
  insertTransition,
  nextTransitionSeq,
  notify,
  recordAudit,
  schema,
  stopStrategy,
  syncWheelSales,
  eq,
  type ProcessRunState,
  type WheelConfirmation,
  type ActiveCycle,
  type RuntimeState,
  type RuntimeWork,
  type Transaction,
} from '@tm/db';
import {
  blockAction,
  blockExitDue,
  blockExitReason,
  blockName,
  blockNumber,
  blockRollDays,
  bootstrapTracks,
  daysBetween,
  expiryStage,
  isWheelShaped,
  legKey,
  moveWords,
  newCycleState,
  nyDate,
  processBlocks,
  quoteMid,
  regularSessionOpenAt,
  resolveTracks,
  safetyCloseReason,
  sizeProcess,
  wheelCash,
  wheelDecisionDue,
  wheelFactsLine,
  wheelRollDue,
  wheelStrikeFloor,
  type BlockWant,
  type BlockWithLeg,
  type ProcessMove,
  type ProcessSale,
  type WheelSaleRecord,
  type CyclePlan,
  type PlannedLeg,
  type Quote,
  type RiskCheckInput,
} from '@tm/domain';
import Decimal from 'decimal.js';
import type { Logger } from 'pino';
import type { EquityLimits } from './equity-limits';
import {
  optionsState,
  placeOptionFlatten,
  placeOptionLeg,
  resolveSpec,
  type OptionPassContext,
} from './options-trading/orders';

/**
 * An options process on paper (process brief v0.1, ADR 0127 P2; N420 to
 * N423), the Wheel its preset. Each unit has a track through the blocks
 * (C1-A): every pass reads each unit's position from the run's sales and moves
 * the units whose position ended (expired, assigned or closed early) where
 * their block says, writing each move to `strategy_transition`. A roll is not
 * an outcome (C3). A unit that reaches End retires; once every unit has, the
 * run stops itself without closing anything (C2). Every pass in the regular
 * session also takes each block's exits (a profit target, a close N days
 * before expiry) and, for a bought contract, the standard 15:00 expiry-day
 * close; sold contracts are held through expiry as before. Once a day each
 * block opens a contract for each of its units with nothing open, bounded by
 * the book as below.
 *
 * A Wheel run on paper (Wheel brief v0.5 §§5–6, ADR 0126; N404 to N406). The
 * run has one cycle for its whole life (G1), opened on its first pass, so
 * every fill of the run, assignments included, is that cycle's and its
 * positions are the run's book. Once a scheduled trading day (G2), with no
 * order of the run still working and no assignment awaiting the broker's
 * record (F7), it:
 *
 * 1. rolls a short contract only if the person set a roll and it is out of the
 *    money with that many days left (C2, O270): bought back now, sold again by
 *    the planner once it has closed;
 * 2. reads the book: shares, calls and puts open, cash net of open puts' and
 *    working orders' collateral (G3, O272);
 * 3. picks the put the put spec selects, and sizes puts and calls with the
 *    planner (§5); the call's strike never goes below the shares' average cost
 *    while the cost floor is on (§9.1, G8);
 * 4. sells them, each through the options path any options leg uses (quote
 *    gate, limit at the mid, one re-price, risk and account checks).
 *
 * What the rules runtime does around expiry doesn't apply: a Wheel's short
 * legs are held through expiry (C1, O271), it has no dividend watch (G6,
 * O277), and an assigned put's shares stay held (§6). Out-of-the-money shorts
 * that expire are settled at 0 by `settleExpiredOptions`; assignments are
 * inferred by `settleAssignedOptions` before this pass.
 */

const ZERO = new Decimal(0);

export interface ProcessPassInput {
  tx: Transaction;
  work: RuntimeWork;
  /** This pass's copy of the run's state; saved by the caller. */
  state: RuntimeState;
  /** The options path; undefined while options trading is off (nothing is sold then). */
  octx: OptionPassContext | undefined;
  quoteFor: (instrumentId: string) => Promise<Quote | undefined>;
  now: Date;
  logger: Pick<Logger, 'info' | 'warn'>;
  limits: EquityLimits;
  /** Paused, halted or stopped: no new sale. */
  halted: boolean;
  account: () => Promise<RiskCheckInput['account']>;
  pendingGross: Decimal;
}

/** What the book holds of the Wheel's underlying and its contracts. */
export function wheelBook(work: RuntimeWork, underlyingId: string) {
  const shares = work.book.positions.get(underlyingId) ?? ZERO;
  const shareCost = work.book.costs?.get(underlyingId) ?? ZERO;
  let shortCalls = 0;
  let shortPuts = 0;
  const pledged: { strike: string; contracts: Decimal; multiplier: string }[] = [];
  const contracts: { id: string; quantity: Decimal }[] = [];
  for (const [id, q] of work.book.positions) {
    const ref = work.instruments.get(id);
    if (q.isZero() || ref?.option?.underlyingId !== underlyingId) continue;
    contracts.push({ id, quantity: q });
    if (q.gte(0)) continue;
    if (ref.option.right === 'call') shortCalls += q.abs().toNumber();
    else {
      shortPuts += q.abs().toNumber();
      pledged.push({
        strike: ref.option.strike,
        contracts: q.abs(),
        multiplier: ref.multiplier ?? '100',
      });
    }
  }
  return { shares, shareCost, shortCalls, shortPuts, pledged, contracts };
}

/** Cash the run's working orders hold: a sold put its strike, a buy its price (G3). */
function workingCash(work: RuntimeWork): Decimal {
  let cash = ZERO;
  for (const o of work.working) {
    const left = new Decimal(o.intent.quantity).minus(o.filledQuantity);
    if (left.lte(0)) continue;
    const ref = work.instruments.get(o.intent.instrumentId);
    const m = new Decimal(ref?.multiplier ?? 1);
    if (o.intent.side === 'sell_short' && ref?.option?.right === 'put')
      cash = cash.plus(left.times(ref.option.strike).times(m));
    else if (o.intent.direction === 'buy')
      cash = cash.plus(left.times(o.intent.limitPrice ?? o.intent.referencePrice).times(m));
  }
  return cash;
}

/** The run's one cycle (G1): the open one, or a new one on the first pass. */
async function wheelCycle(input: ProcessPassInput): Promise<ActiveCycle | undefined> {
  const { tx, work, now } = input;
  const open = work.cycles.find((c) => c.cycle.status !== 'closed' && c.cycle.status !== 'aborted');
  if (open) return open;
  if (input.halted) return undefined;
  const cycle = { ...newCycleState(now.getTime()), status: 'open' as const };
  const id = await insertCycle(tx, {
    userId: work.userId,
    runtimeId: work.id,
    seq: work.nextSeq,
    cycle,
    at: now,
  });
  const c: ActiveCycle = {
    id,
    seq: work.nextSeq,
    cycle,
    legs: [],
    positions: new Map(),
    cash: ZERO,
    entries: new Map(),
    entryTriggerEventId: null,
    exitTriggerEventId: null,
  };
  work.nextSeq += 1;
  work.cycles.push(c);
  return c;
}

/**
 * Whether an assignment the app inferred still waits for the broker's record
 * (F7). One marked superseded (O275) paused the run; once a person resumes it,
 * it no longer holds the wheel.
 */
const awaitingConfirmation = (work: RuntimeWork) =>
  Object.values(work.state.options?.assigned ?? {}).some((a) => !a.confirmedAt && !a.superseded);

/** What the broker's record says of each of the cycle's assignments, by contract (O275). */
function confirmations(work: RuntimeWork, cycleId: string): Map<string, WheelConfirmation> {
  const out = new Map<string, WheelConfirmation>();
  for (const [key, a] of Object.entries(work.state.options?.assigned ?? {})) {
    if (!key.startsWith(`${cycleId}|`)) continue;
    out.set(a.symbol, a.superseded ? 'superseded' : a.confirmedAt ? 'confirmed' : 'awaiting');
  }
  return out;
}

/** The sales as the tracks read them. */
const processSales = (records: readonly WheelSaleRecord[]): ProcessSale[] =>
  records.map((r) => ({
    blockId: r.blockId,
    attempt: r.attempt,
    contracts: r.contracts,
    closes: r.closes,
  }));

/** The block whose sale holds a contract now: the oldest sale of it still open. */
function blockOfContract(
  records: readonly WheelSaleRecord[],
  blocks: readonly BlockWithLeg[],
  instrumentId: string,
): { b: BlockWithLeg; rec: WheelSaleRecord } | undefined {
  for (const rec of records) {
    if (rec.instrumentId !== instrumentId || Number(rec.open) <= 0) continue;
    const b = blocks.find((x) => x.block.id === rec.blockId);
    if (b) return { b, rec };
  }
  return undefined;
}

const OUTCOME_ROW = {
  expired: 'expired',
  assigned: 'assigned',
  closedEarly: 'closed_early',
} as const;

/**
 * Writes each move to `strategy_transition` (N422) and tells a move to another
 * block or to End once (`process_moved`). A Wheel's moves follow its
 * assignments and call-aways, which are told already (G9), so only its
 * transition rows are written.
 */
async function recordMoves(
  input: ProcessPassInput,
  moves: readonly ProcessMove[],
  finalEnd: boolean,
): Promise<void> {
  const { tx, work, now } = input;
  const def = work.definition;
  const units = def.process?.units ?? 1;
  const wheel = isWheelShaped(def);
  let seq = moves.length > 0 ? await nextTransitionSeq(tx, work.id) : 0;
  for (const m of moves) {
    const words = moveWords(def, m, units);
    const id = await insertTransition(tx, {
      userId: work.userId,
      runtimeId: work.id,
      seq: seq++,
      kind: 'process',
      decidedOn: nyDate(now),
      fromStateId: m.fromBlockId,
      toStateId: m.toBlockId ?? 'end',
      rowId: `unit-${m.unit}`,
      why: [{ unit: m.unit, outcome: m.outcome, words }],
      outcome: OUTCOME_ROW[m.outcome],
      completedOn: nyDate(now),
    });
    input.logger.info({ runtimeId: work.id, unit: m.unit, words }, 'process moved');
    // The run's own stop notice tells the last End (C2).
    if (wheel || m.repeat || (finalEnd && !m.toBlockId)) continue;
    const who = units > 1 ? `unit ${m.unit} ` : '';
    await notify(tx, {
      userId: work.userId,
      kind: 'process_moved',
      title: m.toBlockId
        ? `${work.strategyName}: ${who}moved to ${blockName(def, m.toBlockId)}`
        : `${work.strategyName}: ${who}ended at Block ${blockNumber(def, m.fromBlockId)}`,
      body: words,
      link: `/strategy-lab/${work.strategyId}`,
      resourceType: 'strategy_transition',
      resourceId: id,
      dedupeKey: `process_move:${id}`,
    });
  }
}

/** C2: End is a Stop without Close; the reason names what is still held. */
async function endRun(input: ProcessPassInput, blockId: string, sharesHeld: Decimal) {
  const { tx, work } = input;
  const def = work.definition;
  const symbol = work.instruments.get(processBlocks(def)[0]?.leg?.instrumentId ?? '')?.symbol;
  const held = sharesHeld.gt(0) ? `${sharesHeld.toString()} ${symbol ?? 'shares'} still held` : '';
  const options = wheelBook(work, processBlocks(def)[0]?.leg?.instrumentId ?? '').contracts.length;
  const also = [
    held,
    options > 0 ? `${options} contract${options === 1 ? '' : 's'} still open` : '',
  ]
    .filter(Boolean)
    .join(' and ');
  const reason = `The process ended at Block ${blockNumber(def, blockId)}${also ? `; ${also}` : ', holding nothing'}`;
  const [row] = await tx
    .select({ rowVersion: schema.strategies.rowVersion })
    .from(schema.strategies)
    .where(eq(schema.strategies.id, work.strategyId));
  if (!row) return reason;
  await stopStrategy(tx, work.userId, work.strategyId, {
    rowVersion: row.rowVersion,
    reason,
    runtimeId: work.id,
    actor: 'system',
  });
  input.logger.info({ runtimeId: work.id, reason }, 'process ended: run stopped');
  return reason;
}

/**
 * Block exits and a bought contract's expiry-day close, every pass in the
 * regular session: a contract with an order still working is left to it.
 */
async function blockExits(
  input: ProcessPassInput,
  octx: OptionPassContext,
  c: ActiveCycle,
  records: readonly WheelSaleRecord[],
  contracts: readonly { id: string; quantity: Decimal }[],
) {
  const { work, now } = input;
  const blocks = processBlocks(work.definition);
  const today = nyDate(now);
  for (const { id, quantity } of contracts) {
    const ref = work.instruments.get(id);
    if (!ref?.option || quantity.isZero()) continue;
    if (work.working.some((o) => o.intent.instrumentId === id)) continue;
    const stage = expiryStage(ref.option.expiry, now);
    // Bought contracts take the standard expiry-day close (O1); sold ones are held (C1).
    if (quantity.gt(0) && (stage === 'close' || stage === 'touch')) {
      await placeOptionFlatten(octx, {
        cycle: c,
        instrumentId: id,
        quantity,
        closeReason: safetyCloseReason({ kind: 'closed_before_expiry' }),
      });
      continue;
    }
    if (stage !== 'none') continue;
    const own = blockOfContract(records, blocks, id);
    const exits = own?.b.block.exits?.filter((e) => e.kind !== 'optionRoll');
    if (!own || !exits?.length) continue;
    const quote = exits.some((e) => e.kind === 'optionTarget')
      ? await octx.quotes.optionQuote(ref.symbol)
      : undefined;
    const hit = blockExitDue({
      exits,
      side: quantity.gt(0) ? 'buy' : 'sell',
      openPrice: own.rec.openPrice,
      priceNow: quote ? quoteMid(quote) : undefined,
      expiry: ref.option.expiry,
      today,
    });
    if (!hit) continue;
    await placeOptionFlatten(octx, {
      cycle: c,
      instrumentId: id,
      quantity,
      closeReason: blockExitReason(hit, blockName(work.definition, own.b.block.id)),
    });
  }
}

export async function planProcessPass(input: ProcessPassInput): Promise<void> {
  const { work, now, state, octx, tx } = input;
  const def = work.definition;
  const proc = def.process;
  const blocks = processBlocks(def);
  const firstLeg = blocks[0]?.leg;
  if (!proc || !firstLeg || !octx) return;
  if (state.process?.endedReason) return;
  const c = await wheelCycle(input);
  if (!c) return;
  // The sales and their attribution follow the fills, every pass (N407, N408).
  const records = await syncWheelSales(tx, {
    userId: work.userId,
    runtimeId: work.id,
    cycleId: c.id,
    confirmations: confirmations(work, c.id),
    link: `/strategy-lab/${work.strategyId}`,
    strategyLabel: work.strategyName,
  });
  const underlyingId = firstLeg.instrumentId;
  const underlying = work.instruments.get(underlyingId);
  const book = wheelBook(work, underlyingId);

  // The underlying's price late on expiry day says whether a short left to
  // expire was out of the money, so it settles at 0 (§8.3, N405).
  for (const { id } of book.contracts) {
    const ref = work.instruments.get(id);
    if (!ref?.option) continue;
    const stage = expiryStage(ref.option.expiry, now);
    if (stage !== 'close' && stage !== 'touch') continue;
    const u = await input.quoteFor(underlyingId);
    const st = optionsState(work);
    if (u) st.expiryMarks = { ...st.expiryMarks, [id]: u.last.toString() };
  }

  // Each unit's track (C1-A): what its position ended in moves it (§3).
  const at = now.toISOString();
  const sales = processSales(records);
  const prior =
    state.process?.tracks ??
    bootstrapTracks({
      def,
      sales,
      lotsHeld: Math.max(0, book.shares.div(100).floor().toNumber()),
      at,
    });
  const working = (blockId: string, attempt: number) =>
    work.working.some(
      (o) =>
        o.intent.phase === 'entry' &&
        o.intent.plannedOrderId === blockId &&
        o.intent.attempt === attempt,
    );
  const { tracks, moves } = resolveTracks({ def, tracks: prior, sales, working, at });
  const allEnded = tracks.length > 0 && tracks.every((tr) => tr.ended);
  await recordMoves(input, moves, allEnded);
  const pstate: ProcessRunState = { tracks };
  state.process = pstate;
  if (allEnded) {
    const last = [...moves].reverse().find((m) => !m.toBlockId);
    pstate.endedReason = await endRun(
      input,
      last?.fromBlockId ?? tracks[0]?.blockId ?? '',
      book.shares,
    );
    return;
  }

  const t = now.getTime();
  if (!input.halted && regularSessionOpenAt(t))
    await blockExits(input, octx, c, records, book.contracts);

  const wstate = { ...state.wheel };
  const day = wheelDecisionDue(def.entry.schedule, t, wstate.decidedOn);
  if (!day || !underlying || !regularSessionOpenAt(t)) return;
  // No decision while anything is mid-transition (§5), the strategy can't take
  // new positions, or an assignment waits for the broker's record (F7).
  if (input.halted || input.limits.dailyLossHit || input.limits.drawdownHit) return;
  if (!input.limits.complete) return;
  if (work.working.length > 0) return;
  if (awaitingConfirmation(work)) return;

  // 1. Rolls (N405, C3): only when the contract's block sets one; a sold one
  //    only out of the money. The roll keeps the unit in its block.
  const price = (await input.quoteFor(underlyingId))?.last;
  if (!price) return;
  let rolling = false;
  for (const { id, quantity } of book.contracts) {
    const ref = work.instruments.get(id);
    if (!ref?.option || quantity.isZero()) continue;
    const days = blockRollDays(blockOfContract(records, blocks, id)?.b.block);
    if (days === undefined) continue;
    const due = quantity.lt(0)
      ? wheelRollDue({ days, contract: ref.option, underlyingPrice: price, today: day })
      : // A bought contract rolls on its days alone.
        daysBetween(day, ref.option.expiry) <= days;
    if (!due) continue;
    await placeOptionFlatten(octx, {
      cycle: c,
      instrumentId: id,
      quantity,
      closeReason: safetyCloseReason({ kind: 'rolled', days }),
    });
    rolling = true;
  }
  // The block opens again once the buy-back has filled, later today.
  if (rolling) return;

  // 2–3. The book, each block's contract, the sizes.
  const cash = wheelCash({
    startingCapital: work.startingCapital,
    bookCash: work.book.cash,
    openShortPuts: book.pledged,
    workingCash: workingCash(work),
  });
  const ref = { id: underlyingId, symbol: underlying.symbol };
  const lotsHeld = Math.max(0, book.shares.div(100).floor().toNumber());
  const why: string[] = [];
  const wanting = (blockId: string) =>
    tracks.filter((tr) => !tr.ended && !tr.open && tr.blockId === blockId);
  const wants: BlockWant[] = [];
  const picks = new Map<string, NonNullable<Awaited<ReturnType<typeof resolveSpec>>>>();
  const floor = wheelStrikeFloor({
    costFloor: true,
    sharesHeld: book.shares,
    shareCost: book.shareCost,
  });
  for (const b of blocks) {
    const action = blockAction(b.leg);
    const spec = b.leg?.option;
    const n = wanting(b.block.id).length;
    if (!action || !spec || n === 0) continue;
    const title = blockName(def, b.block.id).replace(/^Block \d+ \((.*)\)$/, '$1');
    // Nothing is looked up for a block that can't open anything (C4).
    const room =
      action.side === 'buy'
        ? n
        : action.right === 'call'
          ? lotsHeld - book.shortCalls
          : proc.units - lotsHeld - book.shortPuts;
    let pick: Awaited<ReturnType<typeof resolveSpec>> | undefined;
    if (room > 0) {
      const costFloor = action.side === 'sell' && action.right === 'call' && b.block.costFloor;
      pick = await resolveSpec(octx, spec, ref, price, undefined, costFloor ? floor : undefined);
      picks.set(b.block.id, pick);
      if (!pick.ok) why.push(`${blockName(def, b.block.id)}: ${pick.message}`);
      else if (pick.ruleStrike)
        why.push(
          `Call strike raised from ${pick.ruleStrike} to ${pick.contract.strike}: the cost floor keeps it at or above the shares' average cost of ${floor?.toFixed(2)}`,
        );
    }
    let at: Decimal.Value | undefined;
    if (pick?.ok) {
      if (action.side === 'sell') at = action.right === 'put' ? pick.contract.strike : '0';
      else {
        const q = await octx.quotes.optionQuote(pick.contract.symbol);
        at = q ? new Decimal(q.ask).toString() : undefined;
        if (!q) why.push(`${blockName(def, b.block.id)}: no quote for ${pick.words}`);
      }
    }
    wants.push({ blockId: b.block.id, index: b.index, title, action, wanting: n, price: at });
  }
  const sizing = sizeProcess({
    units: proc.units,
    sharesHeld: book.shares,
    callsOpen: book.shortCalls,
    putsOpen: book.shortPuts,
    cashAvailable: cash,
    wants,
  });
  why.push(...sizing.why);
  for (const tr of tracks)
    if (tr.ended)
      why.push(
        `${proc.units > 1 ? `Unit ${tr.unit}` : 'The run'} ended at ${blockName(def, tr.blockId)}`,
      );

  // 4. The orders: one per block, for its units in order (C1-A).
  const planned = {
    cycle: c.cycle,
    submit: [],
    scheduled: [],
    cancel: [],
    flatten: false,
    notes: [],
    events: {},
  } satisfies CyclePlan;
  let saleNo = wstate.sales ?? 0;
  let placed = 0;
  let pendingGross = input.pendingGross;
  const order = [...wants].sort((a, b) => {
    const rank = (w: BlockWant) =>
      w.action.side === 'sell' ? (w.action.right === 'call' ? 0 : 1) : 2;
    return rank(a) - rank(b) || a.index - b.index;
  });
  for (const w of order) {
    const count = sizing.sizes.get(w.blockId) ?? 0;
    const pick = picks.get(w.blockId);
    const leg0 = blocks.find((b) => b.block.id === w.blockId)?.leg;
    if (count <= 0 || !pick?.ok || !leg0) continue;
    saleNo += 1;
    const leg: PlannedLeg = {
      key: legKey('entry', leg0.id, saleNo),
      legId: leg0.id,
      phase: 'entry',
      attempt: saleNo,
      dueAt: t,
      reference: { kind: 'trigger', phase: 'entry' },
    };
    await placeOptionLeg(octx, {
      cycle: c,
      plan: planned,
      leg,
      order: { ...leg0, quantity: { type: 'units', value: String(count), rounding: 'down' } },
      definition: def,
      underlying: await input.quoteFor(underlyingId),
      equity: input.limits.equity,
      gross: input.limits.gross.plus(pendingGross),
      dailyLossHit: input.limits.dailyLossHit,
      drawdownHit: input.limits.drawdownHit,
      activeOrders: work.working.length + placed,
      account: input.account,
      onOpeningRecorded: (notional) => {
        pendingGross = pendingGross.plus(notional);
      },
      triggerEventId: undefined,
      resolved: pick,
    });
    placed += 1;
    // The block's units, in order, each take a place in the order.
    wanting(w.blockId)
      .slice(0, count)
      .forEach((tr, slot) => {
        tr.open = { attempt: saleNo, slot };
      });
  }

  const facts = wheelFactsLine({
    symbol: underlying.symbol,
    sharesHeld: book.shares,
    shortCallsOpen: book.shortCalls,
    shortPutsOpen: book.shortPuts,
    cashAvailable: cash,
  });
  state.wheel = {
    ...wstate,
    decidedOn: day,
    sales: saleNo,
    last: {
      day,
      at: now.toISOString(),
      facts,
      calls: sizing.calls,
      puts: sizing.puts,
      ...(sizing.buys > 0 ? { buys: sizing.buys } : {}),
      why,
    },
  };
  await recordAudit(tx, {
    userId: work.userId,
    actorType: 'system',
    action: 'runtime.wheel_decision',
    resourceType: 'strategy_runtime',
    resourceId: work.id,
    context: {
      day,
      facts,
      lotsHeld: sizing.lotsHeld,
      calls: sizing.calls,
      puts: sizing.puts,
      buys: sizing.buys,
      tracks: tracks.map((tr) => ({ unit: tr.unit, block: tr.blockId, open: tr.open ?? null })),
      cashAvailable: cash.toFixed(2),
      why,
    },
  });
  input.logger.info(
    {
      runtimeId: work.id,
      day,
      calls: sizing.calls,
      puts: sizing.puts,
      buys: sizing.buys,
      facts,
      at: nyDate(now),
    },
    'process decided',
  );
}
