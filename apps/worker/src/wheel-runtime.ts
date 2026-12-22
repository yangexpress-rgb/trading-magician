import {
  evaluateRules,
  idempotencyKey,
  insertCycle,
  loadOptionSignals,
  processAssetTrades,
  decisionRowsSince,
  recordOrderIntent,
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
  recordTriggerEvent,
} from '@tm/db';
import {
  assetSide,
  initialTriggerState,
  rearmEntryTrigger,
  releaseWaiting,
  stepTrigger,
  waitingTracks,
  type SeriesResolver,
  closeAt,
  soldSetReserve,
  optionReserve,
  isSingleSoldOption,
  isSoldSet,
  legSign,
  nextTradingDay,
  SAFETY_CLOSE_LABELS,
  shortNearTheMoney,
  unsettledShares,
  type PlannedOrder,
  blockAction,
  blockLegIds,
  blockOfLeg,
  checkPreTradeRisk,
  completeEmptySells,
  isAssetBlock,
  isLegSet,
  setPosition,
  readExitQuotes,
  contractInWords as exitContractWords,
  type BlockExitHit,
  type ProcessExit,
  sizeAssets,
  withLots,
  type AssetWant,
  type ProcessTrack,
  blockExitDue,
  blockExitReason,
  appDelta,
  deltaCheckLine,
  deltaExitOf,
  deltaExitReason,
  deltaSkipLines,
  deltaTouch,
  pinExitOf,
  pinExitReason,
  pinLegDue,
  pinLegWords,
  pinTimeReached,
  positionExits,
  BrokerRejectedError,
  BrokerUnavailableError,
  type DeltaExit,
  type LegDeltaReading,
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
  ivGateCheck,
  netCreditCheck,
  addDays,
  signalAt,
  processBlocks,
  quoteMid,
  regularSessionOpenAt,
  resolveTracks,
  safetyCloseReason,
  sizeProcess,
  wheelCash,
  wheelDecisionDue,
  nyClock,
  quoteRetryAt,
  budgetRetryAt,
  BUDGET_RETRY_MAX,
  optionQuoteProblem,
  optionsSettings,
  QUOTE_QUALITY_CODES,
  STRUCTURAL_READ_GAP_MIN,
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
  shownPct,
} from '@tm/domain';
import { conditionChecks, entryCheckWords } from '@tm/backtest';
import Decimal from 'decimal.js';
import type { Logger } from 'pino';
import type { EquityLimits } from './equity-limits';
import { closeProcessSet, placeComboLeg } from './options-trading/combos';
import {
  BUDGET_DEFERRED,
  optionsState,
  placeOptionFlatten,
  placeOptionLeg,
  recordDecisionOutcome,
  resolveSpec,
  type OptionLegInput,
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
  /**
   * N734: the Entry conditions' values as of this pass (the newest finished
   * bars: a daily value is the last completed close), for a process whose
   * units wait for them. Absent on other processes.
   */
  entryView?: (() => Promise<SeriesResolver>) | undefined;
}

/**
 * What the book holds of the Wheel's underlying and its contracts. The short
 * legs of sold sets (SS2, N435) are covered by their own long legs and
 * reserved as their set's width, so `inSets` leaves them out of the calls
 * and puts the lots, the cover rule and the put cash count.
 */
export function wheelBook(
  work: RuntimeWork,
  underlyingId: string,
  inSets: ReadonlyMap<string, number> = new Map(),
) {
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
    const alone = Decimal.max(ZERO, q.abs().minus(inSets.get(id) ?? 0));
    if (alone.isZero()) continue;
    if (ref.option.right === 'call') shortCalls += alone.toNumber();
    else {
      shortPuts += alone.toNumber();
      pledged.push({
        strike: ref.option.strike,
        contracts: alone,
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
    // The one coverage rule (N470): a sold put holds strike × 100 a contract.
    if (o.intent.side === 'sell_short' && ref?.option?.right === 'put')
      cash = cash.plus(
        optionReserve([{ right: 'put', strike: ref.option.strike, quantity: -1 }], {
          sets: left,
          multiplier: m,
        }) ?? ZERO,
      );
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
    legId: r.legId,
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

/** Open short contracts held by sold sets, by contract (SS2, N435). */
function soldSetShorts(
  records: readonly WheelSaleRecord[],
  blocks: readonly BlockWithLeg[],
): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of records) {
    const b = blocks.find((x) => x.block.id === r.blockId);
    if (!b || !isSoldSet(b) || r.side !== 'short' || Number(r.open) <= 0) continue;
    out.set(r.instrumentId, (out.get(r.instrumentId) ?? 0) + Number(r.open));
  }
  return out;
}

/** Whether a contract is a sold set's (SS2): its exits, rolls and expiry close are the set's. */
const inSoldSet = (
  records: readonly WheelSaleRecord[],
  blocks: readonly BlockWithLeg[],
  instrumentId: string,
) => {
  const own = blockOfContract(records, blocks, instrumentId);
  return !!own && isSoldSet(own.b);
};

interface SetLegView {
  leg: PlannedOrder;
  rec: WheelSaleRecord | undefined;
  /** The unit's place in this leg is still open. */
  held: boolean;
  /** +1 bought, −1 sold. */
  sign: 1 | -1;
}

/** One unit's legs of its set: each leg's sale and whether the unit's place in it is open. */
function setLegsOf(
  b: BlockWithLeg,
  t: ProcessTrack,
  records: readonly WheelSaleRecord[],
): SetLegView[] {
  const open = t.open;
  if (!open) return [];
  return b.legs.map((leg) => {
    const place = open.legs?.[leg.id] ?? { attempt: open.attempt, slot: open.slot };
    const rec = records.find((r) => r.legId === leg.id && r.attempt === place.attempt);
    const held = !!rec && Number(rec.contracts) > place.slot && !closeAt(rec, place.slot);
    return { leg, rec, held, sign: legSign(leg) };
  });
}

/** "Closed: a leg of the set was assigned …" (SS2, N434). */
const BROKEN_REASON =
  'Closed: a leg of the set was assigned, so the app closes the rest of the set, short legs first, and settles the shares the assignment moved.';

const dayEarlyReason = (words: string) =>
  `${SAFETY_CLOSE_LABELS.closed_before_expiry}: the set's short ${words} is within 2% of the price the session before it expires, so the app closes the set today rather than risk an assignment at expiry.`;

const OUTCOME_ROW = {
  expired: 'expired',
  assigned: 'assigned',
  closedEarly: 'closed_early',
  filled: 'filled',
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

/** N668: an options exit check is stored at least this often while its result holds. */
const EXIT_CHECK_STORE_MS = 15 * 60_000;

/** N714: the delta exit reads the broker's Greeks for a set at most this often (Yong, D1). */
export const DELTA_READ_MS = 60_000;

/**
 * N714 (D1): each sold leg's delta for the delta exit, from the same sources
 * the Entry's delta rule reads: the broker's snapshot delta where it has one,
 * else the app's own, implied from the contract's quote mid and the
 * underlying's price. Read at most once a minute per set; a leg with neither
 * has no delta and says why (A2), never a guess.
 */
async function readLegDeltas(
  input: ProcessPassInput,
  octx: OptionPassContext,
  key: string,
  legs: readonly { instrumentId: string }[],
): Promise<LegDeltaReading[]> {
  const { work, now } = input;
  const state = optionsState(work);
  const refs = legs.flatMap((l) => {
    const ref = work.instruments.get(l.instrumentId);
    return ref?.option ? [{ ref, option: ref.option }] : [];
  });
  const symbols = refs.map((r) => r.ref.symbol);
  const last = state.legDeltas?.[key];
  if (
    last &&
    now.getTime() - last.at < DELTA_READ_MS &&
    last.read.map((l) => l.symbol).join() === symbols.join()
  )
    return last.read;
  let broker = new Map<string, number>();
  if (octx.broker.optionDeltas && symbols.length > 0) {
    try {
      broker = await octx.broker.optionDeltas(work.accountId, symbols);
    } catch (e) {
      if (!(
        e instanceof BrokerRejectedError ||
        e instanceof BrokerUnavailableError ||
        (e instanceof Error && e.name === 'AlpacaOptionsBudgetError')
      ))
        throw e;
      input.logger.warn(
        { err: e },
        'options Greeks not read for the delta exit; the app computes delta',
      );
    }
  }
  const read: LegDeltaReading[] = [];
  for (const { ref, option } of refs) {
    const words = exitContractWords({
      underlying: work.instruments.get(option.underlyingId)?.symbol ?? '',
      strike: option.strike,
      right: option.right,
      expiry: option.expiry,
    });
    const b = broker.get(ref.symbol);
    if (b !== undefined) {
      read.push({ symbol: ref.symbol, words, delta: b, source: 'broker' });
      continue;
    }
    const q = await octx.quotes.optionQuote(ref.symbol);
    const mid = q ? quoteMid(q) : undefined;
    const u = (await input.quoteFor(option.underlyingId))?.last;
    if (!mid || !u) {
      read.push({
        symbol: ref.symbol,
        words,
        delta: undefined,
        missing: !mid ? 'no two-sided quote' : 'no price for the underlying',
      });
      continue;
    }
    const d = appDelta({
      right: option.right,
      strike: option.strike,
      expiry: option.expiry,
      decisionDate: nyDate(now),
      price: mid,
      underlyingPrice: u,
    });
    read.push(
      d === undefined
        ? {
            symbol: ref.symbol,
            words,
            delta: undefined,
            missing: 'implied volatility could not be solved',
          }
        : { symbol: ref.symbol, words, delta: d, source: 'app' },
    );
  }
  state.legDeltas = { ...state.legDeltas, [key]: { at: now.getTime(), read } };
  return read;
}

/**
 * N714: the delta exit judged on a set's (or contract's) held sold legs, and
 * its check stored on the cycle as N668 stores the other exits' (paced: fired,
 * a new result, or 15 minutes on). Undefined when nothing touched.
 */
async function judgeDeltaExit(
  input: ProcessPassInput,
  octx: OptionPassContext,
  c: ActiveCycle,
  args: {
    key: string;
    blockLabel: string;
    exit: DeltaExit;
    legs: readonly { instrumentId: string }[];
  },
): Promise<LegDeltaReading[] | undefined> {
  const read = await readLegDeltas(input, octx, args.key, args.legs);
  const t = deltaTouch(args.exit, read);
  if (!t) return undefined;
  const fired = t.touched.length > 0;
  const result = fired ? 'true' : t.skipped.length === read.length ? 'unknown' : 'false';
  await storeLegCheck(input, c, `${args.key}|delta`, result, fired, [
    deltaCheckLine(args.blockLabel, args.exit, t),
    ...deltaSkipLines(t),
  ]);
  return fired ? t.touched : undefined;
}

/** N714, N715: one leg exit's check stored on the cycle, paced as N668's. */
async function storeLegCheck(
  input: ProcessPassInput,
  c: ActiveCycle,
  key: string,
  result: 'true' | 'false' | 'unknown',
  fired: boolean,
  lines: readonly string[],
) {
  const { work, now, tx } = input;
  const state = optionsState(work);
  const last = state.exitChecks?.[key];
  const t = now.getTime();
  if (!fired && last && last.result === result && t - last.at < EXIT_CHECK_STORE_MS) return;
  await recordTriggerEvent(tx, {
    userId: work.userId,
    runtimeId: work.id,
    cycleId: c.id,
    phase: 'exit',
    dataTime: now,
    evaluatedAt: now,
    result: result === 'unknown' ? undefined : fired,
    qualified: fired,
    values: Object.fromEntries([
      ['kind', 'option_exit'],
      ...lines.map((l, i) => [`line:${i + 1}`, l.slice(0, 300)]),
    ]),
  });
  state.exitChecks = { ...state.exitChecks, [key]: { at: t, result } };
}

/**
 * N668 (ADR 0184): one options exit check of a block's contract or leg set,
 * judged and stored on the cycle. Each leg's quote must be current and
 * two-sided (the 8.2 age limit, any spread), or nothing is judged; the profit
 * target reads the cost to close at the touch, the credit-multiple stop the
 * mids (`readExitQuotes`). The check, with every price it read, is stored as
 * the cycle's exit check when it fires, when its result changes, or every 15
 * minutes, so the cycle's Exit checks list shows what each judgment saw.
 */
async function judgeOptionExits(
  input: ProcessPassInput,
  octx: OptionPassContext,
  c: ActiveCycle,
  args: {
    /** Block and unit, for the store's pacing. */
    key: string;
    blockLabel: string;
    exits: readonly ProcessExit[];
    legs: readonly { instrumentId: string; sign: 1 | -1; openPrice: string }[];
    expiry: string;
    today: string;
  },
): Promise<BlockExitHit | undefined> {
  const { work, now, tx } = input;
  const priced = args.exits.some((e) => e.kind === 'optionTarget' || e.kind === 'optionStop');
  const quoted = [];
  for (const l of args.legs) {
    const ref = work.instruments.get(l.instrumentId);
    const underlying = ref?.option
      ? (work.instruments.get(ref.option.underlyingId)?.symbol ?? '')
      : '';
    quoted.push({
      sign: l.sign,
      openPrice: l.openPrice,
      quote: priced && ref ? await octx.quotes.optionQuote(ref.symbol) : undefined,
      words: ref?.option
        ? exitContractWords({
            underlying,
            strike: ref.option.strike,
            right: ref.option.right,
            expiry: ref.option.expiry,
          })
        : (ref?.symbol ?? l.instrumentId),
    });
  }
  const reading = priced ? readExitQuotes(quoted, now) : undefined;
  const mid = setPosition(
    args.legs.map((l, i) => ({ openPrice: l.openPrice, priceNow: reading?.mids[i], sign: l.sign })),
  );
  const touch = setPosition(
    args.legs.map((l, i) => ({
      openPrice: l.openPrice,
      priceNow: reading?.touches[i],
      sign: l.sign,
    })),
  );
  const hit = blockExitDue({
    exits: args.exits,
    side: mid.side,
    openPrice: mid.openPrice,
    priceNow: mid.priceNow,
    targetPriceNow: touch.priceNow,
    expiry: args.expiry,
    today: args.today,
  });
  if (!reading) return hit;

  // Store the check (N668), paced: fired, a new result, or 15 minutes on.
  const result = reading.gate ? 'unknown' : hit ? 'true' : 'false';
  const state = optionsState(work);
  const last = state.exitChecks?.[args.key];
  const t = now.getTime();
  if (hit || !last || last.result !== result || t - last.at >= EXIT_CHECK_STORE_MS) {
    const d = (v: Decimal | undefined) => (v === undefined ? 'none' : `$${v.toFixed(2)}`);
    const sold = mid.side === 'sell';
    const lines: string[] = [];
    for (const e of args.exits) {
      if (e.kind === 'optionTarget') {
        const captured =
          touch.priceNow !== undefined && mid.openPrice.gt(0)
            ? (sold ? mid.openPrice.minus(touch.priceNow) : touch.priceNow.minus(mid.openPrice))
                .div(mid.openPrice)
                .times(100)
                .toFixed(2)
            : undefined;
        lines.push(
          `${args.blockLabel} profit target ${shownPct(e.pct)}%: ${sold ? 'credit' : 'paid'} ${d(mid.openPrice)} · ${
            sold ? 'cost to close at the touch' : 'worth at the touch'
          } ${d(touch.priceNow)}${captured === undefined ? '' : ` · ${shownPct(captured)}% captured`} (at the mids ${d(mid.priceNow)})`,
        );
      } else if (e.kind === 'optionStop' && sold) {
        lines.push(
          `${args.blockLabel} stop at ${e.multiple} × the credit (${d(mid.openPrice.times(e.multiple))}): buy-back at the mids ${d(mid.priceNow)}`,
        );
      }
    }
    if (reading.gate) lines.push(`Not judged: ${reading.gate}`);
    lines.push(...reading.lines);
    await recordTriggerEvent(tx, {
      userId: work.userId,
      runtimeId: work.id,
      cycleId: c.id,
      phase: 'exit',
      dataTime: now,
      evaluatedAt: now,
      result: reading.gate ? undefined : hit !== undefined,
      qualified: hit !== undefined,
      values: Object.fromEntries([
        ['kind', 'option_exit'],
        ...lines.map((l, i) => [`line:${i + 1}`, l.slice(0, 300)]),
      ]),
    });
    state.exitChecks = { ...state.exitChecks, [args.key]: { at: t, result } };
  }
  return hit;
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
    // A sold set closes whole, at expiry too (SS2, O293): `soldSetPass`.
    if (inSoldSet(records, blocks, id)) continue;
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
    const own = blockOfContract(records, blocks, id);
    // N715 (B): a single sold contract in the money (or within the buffer) on
    // its expiry day, from the set time, is bought back instead of assigned.
    const pin =
      own && quantity.lt(0) && !isLegSet(own.b) ? pinExitOf(own.b.block.exits) : undefined;
    if (pin && own && pinTimeReached(pin, ref.option.expiry, now, today)) {
      const u = (await input.quoteFor(ref.option.underlyingId))?.last;
      if (u && pinLegDue(ref.option, u, pin.bufferPct)) {
        const name = blockName(work.definition, own.b.block.id);
        const words = exitContractWords({
          underlying: work.instruments.get(ref.option.underlyingId)?.symbol ?? '',
          strike: ref.option.strike,
          right: ref.option.right,
          expiry: ref.option.expiry,
        });
        const reason = pinExitReason(name, pin, words, pinLegWords(ref.option, u), u);
        await storeLegCheck(input, c, `${own.b.block.id}|${id}|pin`, 'true', true, [reason]);
        await placeOptionFlatten(octx, {
          cycle: c,
          instrumentId: id,
          quantity,
          closeReason: reason,
        });
      }
      continue;
    }
    if (stage !== 'none') continue;
    // A leg set's exits read the set as a whole (A2): `setExits`.
    if (own && isLegSet(own.b)) continue;
    if (!own) continue;
    const exits = positionExits(own.b.block.exits);
    const name = blockName(work.definition, own.b.block.id);
    const hit = exits.length
      ? await judgeOptionExits(input, octx, c, {
          key: `${own.b.block.id}|${id}`,
          blockLabel: name,
          exits,
          legs: [{ instrumentId: id, sign: quantity.gt(0) ? 1 : -1, openPrice: own.rec.openPrice }],
          expiry: ref.option.expiry,
          today,
        })
      : undefined;
    if (hit) {
      await placeOptionFlatten(octx, {
        cycle: c,
        instrumentId: id,
        quantity,
        closeReason: blockExitReason(hit, name),
      });
      continue;
    }
    // N714 (A): a single sold contract's delta, once no exit above fired.
    const dx = quantity.lt(0) ? deltaExitOf(own.b.block.exits) : undefined;
    if (!dx) continue;
    const touched = await judgeDeltaExit(input, octx, c, {
      key: `${own.b.block.id}|${id}`,
      blockLabel: name,
      exit: dx,
      legs: [{ instrumentId: id }],
    });
    if (!touched) continue;
    await placeOptionFlatten(octx, {
      cycle: c,
      instrumentId: id,
      quantity,
      closeReason: deltaExitReason(name, dx, touched, 'contract'),
    });
  }
}

/**
 * A leg set's exits (A2, N425): the profit target reads the set's combined
 * value (what its legs cost against their mids now), close-before-expiry its
 * shared expiry; either closes every leg of the unit's set. A set not yet
 * whole (D4) waits for its top-up; the expiry-day close still applies.
 */
async function setExits(
  input: ProcessPassInput,
  octx: OptionPassContext,
  c: ActiveCycle,
  records: readonly WheelSaleRecord[],
  tracks: readonly ProcessTrack[],
) {
  const { work, now } = input;
  const def = work.definition;
  const blocks = processBlocks(def);
  const today = nyDate(now);
  const closed = new Set<string>();
  for (const t of tracks) {
    const b = blocks.find((x) => x.block.id === t.blockId);
    if (!b || !isLegSet(b) || isSoldSet(b) || !t.open || t.open.topUp?.length) continue;
    const exits = b.block.exits?.filter((e) => e.kind !== 'optionRoll');
    if (!exits?.length) continue;
    const open = t.open;
    const recs = blockLegIds(b.block).map((legId) => {
      const place = open.legs?.[legId] ?? { attempt: open.attempt, slot: open.slot };
      return records.find(
        (r) => r.legId === legId && r.attempt === place.attempt && Number(r.open) > 0,
      );
    });
    if (recs.some((r) => !r)) continue;
    const held = recs as WheelSaleRecord[];
    if (held.some((r) => closed.has(r.openIntentId))) continue;
    if (held.some((r) => work.working.some((o) => o.intent.instrumentId === r.instrumentId)))
      continue;
    const hit = await judgeOptionExits(input, octx, c, {
      key: `${b.block.id}|${t.unit}`,
      blockLabel: blockName(def, b.block.id),
      exits,
      legs: held.map((r) => ({ instrumentId: r.instrumentId, sign: 1, openPrice: r.openPrice })),
      expiry: held[0]?.expiry ?? today,
      today,
    });
    if (!hit) continue;
    const reason = blockExitReason(hit, blockName(def, b.block.id), true);
    for (const r of held) {
      closed.add(r.openIntentId);
      await placeOptionFlatten(octx, {
        cycle: c,
        instrumentId: r.instrumentId,
        quantity: new Decimal(r.open),
        closeReason: reason,
      });
    }
  }
}

/**
 * An Asset block's share order (B1, N426): at market, on the process's
 * underlying, through the share-order path every stock leg takes (its intent,
 * risk check and the runtime's submit), keyed by the block and the pass's
 * sale counter, so its fills are the run's ordinary share fills.
 */
async function placeShareOrder(
  input: ProcessPassInput,
  octx: OptionPassContext,
  c: ActiveCycle,
  order: {
    leg: NonNullable<BlockWithLeg['leg']>;
    side: 'buy' | 'sell';
    shares: number;
    attempt: number;
    activeOrders: number;
    gross: Decimal;
    /** A broken sold set's shares (SS2): settled whatever the side, so a buy-back is a close. */
    closing?: boolean | undefined;
  },
): Promise<boolean> {
  const { work, now, tx } = input;
  const def = work.definition;
  const quote = await input.quoteFor(order.leg.instrumentId);
  if (!quote) return false;
  const quantity = new Decimal(order.shares);
  const closing = order.closing ?? order.side === 'sell';
  const risk = checkPreTradeRisk({
    risk: def.risk,
    closing,
    quantity,
    referencePrice: quote.last,
    limitPrice: undefined,
    multiplier: undefined,
    activeOrders: order.activeOrders,
    grossExposure: order.gross,
    equity: input.limits.equity,
    dailyLossHit: input.limits.dailyLossHit,
    drawdownHit: input.limits.drawdownHit,
    openPositions: [...work.book.positions.values()].filter((q) => !q.isZero()).length,
    instrumentHeld: !(work.book.positions.get(order.leg.instrumentId) ?? ZERO).isZero(),
    account: closing ? undefined : await input.account(),
  });
  const key = idempotencyKey({
    runtimeId: work.id,
    cycleId: c.id,
    phase: 'entry',
    legId: order.leg.id,
    attempt: order.attempt,
  });
  const recorded = await recordOrderIntent(tx, work.userId, {
    runtimeId: work.id,
    strategyId: work.strategyId,
    versionId: work.versionId,
    cycleId: c.id,
    phase: 'entry',
    plannedOrderId: order.leg.id,
    attempt: order.attempt,
    legLabel: order.leg.legLabel,
    triggerEventId: undefined,
    scheduledActionId: undefined,
    eligibleAt: now.toISOString(),
    accountId: work.accountId,
    instrumentId: order.leg.instrumentId,
    side: order.side,
    direction: order.side,
    quantity: quantity.toString(),
    orderType: 'market',
    limitPrice: undefined,
    stopPrice: undefined,
    timeInForce: 'day',
    extendedHours: false,
    referencePrice: quote.last.toString(),
    pricedByFeedId: quote.feedId,
    risk,
    idempotencyKey: key,
    source: 'strategy',
  });
  if (!recorded.created || recorded.state !== 'ready') return false;
  return octx.submit(recorded.intentId, {
    clientOrderId: key,
    accountId: work.accountId,
    instrumentId: order.leg.instrumentId,
    symbol: quote.symbol,
    direction: order.side,
    short: false,
    quantity: quantity.toString(),
    orderType: 'market',
    timeInForce: 'day',
    extendedHours: false,
  });
}

/**
 * Sold sets, every pass in the regular session (SS2; N433 to N435):
 *
 * - a broken set (a leg assigned) sells the put's delivered shares, or buys
 *   back a call's, at market, and closes the rest of its legs one by one,
 *   short legs first (O295);
 * - a set whose one-order close was refused or not filled closes the same
 *   way, leg by leg, short legs first;
 * - a whole set closes as one multi-leg order (O292) on expiry day from
 *   15:00, the session before expiry from 15:00 while a short leg is within
 *   2% of the price (O293), or on its block's exits, its profit target read
 *   on the credit captured (O296).
 *
 * Returns whether anything was placed, so the day's decision waits for it.
 */
async function soldSetPass(
  input: ProcessPassInput,
  octx: OptionPassContext,
  c: ActiveCycle,
  records: readonly WheelSaleRecord[],
  tracks: readonly ProcessTrack[],
  sales: { n: number },
): Promise<boolean> {
  const { work, now } = input;
  const def = work.definition;
  const blocks = processBlocks(def);
  const today = nyDate(now);
  const combos = optionsState(work).combos ?? {};
  const busy = (id: string) => work.working.some((o) => o.intent.instrumentId === id);
  let acted = false;
  /**
   * Short legs first: no long leg is sold while one of the set's shorts is open.
   * N508 (ADR 0145): after a failed one-order close (`keepWings`), the close path
   * buys back only the short legs. A long wing left alone is sold only once a
   * market exists for it (its quote passes the §8.2 gate), or on its expiry day
   * while it has a bid, so it is never exercised; otherwise it is left to expire.
   */
  const closeLegs = async (held: readonly SetLegView[], reason: string, keepWings = false) => {
    const shorts = held.filter((l) => l.sign < 0);
    for (const l of shorts.length > 0 ? shorts : held) {
      if (!l.rec || busy(l.rec.instrumentId)) continue;
      if (keepWings && l.sign > 0 && !(await wingMarket(l.rec))) continue;
      const placed = await placeOptionFlatten(octx, {
        cycle: c,
        instrumentId: l.rec.instrumentId,
        quantity: new Decimal(l.sign),
        closeReason: reason,
        path: 'legs_short_first',
      });
      if (placed) acted = true;
    }
  };
  /** N508: whether a wing left alone may be sold now, and so isn't sold at any price. */
  const wingMarket = async (rec: WheelSaleRecord): Promise<boolean> => {
    const ref = work.instruments.get(rec.instrumentId);
    if (!ref?.option) return false;
    const quote = await octx.quotes.optionQuote(ref.symbol);
    const stage = expiryStage(ref.option.expiry, now);
    if (stage === 'close' || stage === 'touch')
      return quote !== undefined && new Decimal(quote.bid).gt(0);
    return (
      optionQuoteProblem({
        quote,
        now,
        marketOpen: true,
        maxSpreadPct: optionsSettings().maxSpreadPct,
        contract: ref.symbol,
      }) === null
    );
  };
  for (const t of tracks) {
    const b = blocks.find((x) => x.block.id === t.blockId);
    let open = t.open;
    if (!b || !isSoldSet(b) || !open || t.ended) continue;
    const legs = setLegsOf(b, t, records);
    const held = legs.filter((l) => l.held);
    if (open.broken) {
      // The shares first: a put's sold (or kept, on Hold), a call's bought back.
      const left = unsettledShares(open);
      const placedShares = (open.broken.settle?.attempt ?? 0) > 0;
      if (left !== 0 && !placedShares && b.leg && !busy(b.leg.instrumentId)) {
        sales.n += 1;
        await placeShareOrder(input, octx, c, {
          leg: b.leg,
          side: left > 0 ? 'sell' : 'buy',
          shares: Math.abs(left),
          attempt: sales.n,
          activeOrders: work.working.length,
          gross: input.limits.gross,
          closing: true,
        });
        t.open = {
          ...open,
          broken: {
            ...open.broken,
            settle: { attempt: sales.n, done: open.broken.settle?.done ?? 0 },
          },
        };
        acted = true;
      }
      await closeLegs(held, BROKEN_REASON);
      continue;
    }
    if (legs.some((l) => !l.rec) || held.some((l) => l.rec && busy(l.rec.instrumentId))) continue;
    // N669: which one-order close of the set the next one is (each try has its own key).
    const nextTry = () => (open?.closeTries ?? (open?.closing ? 1 : 0)) + 1;
    if (open.closing) {
      if (combos[open.closing.key] || held.length === 0) continue;
      if (held.length !== legs.length) {
        // Part of the set is already gone (an older close went leg by leg): the
        // rest closes leg by leg, short legs first, each order marked as such.
        await closeLegs(held, open.closing.reason, true);
        continue;
      }
      // N669: the one-order close ended unfilled with every leg still held. It
      // is tried again as one order covering every leg, never the short legs
      // alone; `closeProcessSet` stops it after 3 unfilled tries a session. A
      // new session judges the exit again instead (expiry-day closes go on).
      const exp = held[0]?.rec?.expiry;
      const on = open.closing.on ?? today;
      const late = exp ? expiryStage(exp, now) : 'none';
      if (late === 'none' && on !== today) {
        open = { ...open, closing: undefined };
        t.open = open;
      } else {
        if (!open.closing.on) {
          open = { ...open, closing: { ...open.closing, on } };
          t.open = open;
        }
        const closeTry = nextTry();
        const key = await closeProcessSet(octx, {
          cycle: c,
          key: { blockId: b.block.id, unit: t.unit, attempt: open.attempt },
          legs: held.flatMap((l) =>
            l.rec ? [{ instrumentId: l.rec.instrumentId, quantity: new Decimal(l.sign) }] : [],
          ),
          closeReason: open.closing?.reason ?? '',
          closeTry,
        });
        if (key && open.closing) {
          t.open = { ...open, closeTries: closeTry, closing: { ...open.closing, key } };
          acted = true;
        }
        continue;
      }
    }
    // N714, N715: a set a leg exit left partly held is judged on what is left.
    const partial = held.length !== legs.length;
    if (partial && !open.legExit) continue;
    const first = held[0]?.rec;
    if (!first) continue;
    const name = blockName(def, b.block.id);
    let reason: string | undefined;
    const stage = expiryStage(first.expiry, now);
    const pin = pinExitOf(b.block.exits);
    if (pin && today === first.expiry) {
      // N715 (B, D2 (b)): the expiry-day close replaces the built-in 15:00
      // whole-set close. From its time, each sold leg in the money (or within
      // the buffer) closes, and an in-the-money bought leg with it so it is
      // never exercised; the other legs ride to expiry. Judged every pass from
      // then on, so a leg that moves into the money later closes too.
      if (pinTimeReached(pin, first.expiry, now, today)) {
        const u = (await input.quoteFor(b.leg?.instrumentId ?? ''))?.last;
        const due = u
          ? held.filter(
              (l) =>
                l.rec &&
                pinLegDue(
                  { right: l.rec.right, strike: l.rec.strike },
                  u,
                  l.sign < 0 ? pin.bufferPct : '0',
                ),
            )
          : [];
        if (u && due.length > 0) {
          const lines: string[] = [];
          for (const l of due) {
            const ref = l.rec ? work.instruments.get(l.rec.instrumentId) : undefined;
            if (!l.rec || !ref?.option) continue;
            const words = exitContractWords({
              underlying: work.instruments.get(ref.option.underlyingId)?.symbol ?? '',
              strike: ref.option.strike,
              right: ref.option.right,
              expiry: ref.option.expiry,
            });
            const why = pinExitReason(name, pin, words, pinLegWords(ref.option, u), u, l.sign < 0);
            lines.push(why);
            await closeLegs([l], why);
          }
          await storeLegCheck(input, c, `${b.block.id}|${t.unit}|pin`, 'true', true, lines);
          t.open = { ...open, legExit: true };
        }
        continue;
      }
      // Before its time, the position's own exits are judged as on any day.
    } else if (stage === 'close' || stage === 'touch')
      reason = safetyCloseReason({ kind: 'closed_before_expiry' });
    else if (stage === 'none' && nextTradingDay(today) === first.expiry) {
      const late = expiryStage(today, now);
      const u =
        late === 'close' || late === 'touch'
          ? await input.quoteFor(b.leg?.instrumentId ?? '')
          : undefined;
      const near = held.find(
        (l) => l.sign < 0 && l.rec && u && shortNearTheMoney(l.rec.strike, u.last),
      );
      const ref = near?.rec ? work.instruments.get(near.rec.instrumentId) : undefined;
      if (near && ref?.option)
        reason = dayEarlyReason(`${ref.option.right} at ${ref.option.strike}`);
    }
    const exits = positionExits(b.block.exits);
    if (!reason && stage === 'none' && exits.length) {
      const hit = await judgeOptionExits(input, octx, c, {
        key: `${b.block.id}|${t.unit}`,
        blockLabel: name,
        exits,
        legs: held.flatMap((l) =>
          l.rec
            ? [{ instrumentId: l.rec.instrumentId, sign: l.sign, openPrice: l.rec.openPrice }]
            : [],
        ),
        expiry: first.expiry,
        today,
      });
      if (hit) reason = blockExitReason(hit, name, true);
    }
    // N714 (A): each held sold leg's delta, once no exit above fired (first
    // fired wins). The whole set closes, or only the touched legs.
    const dx = deltaExitOf(b.block.exits);
    if (!reason && stage === 'none' && dx) {
      const shorts = held.filter((l) => l.sign < 0 && l.rec);
      const touched = await judgeDeltaExit(input, octx, c, {
        key: `${b.block.id}|${t.unit}`,
        blockLabel: name,
        exit: dx,
        legs: shorts.flatMap((l) => (l.rec ? [{ instrumentId: l.rec.instrumentId }] : [])),
      });
      if (touched && dx.scope === 'leg') {
        const syms = new Set(touched.map((x) => x.symbol));
        const legsOut = shorts.filter((l) => {
          const ref = l.rec ? work.instruments.get(l.rec.instrumentId) : undefined;
          return ref !== undefined && syms.has(ref.symbol);
        });
        await closeLegs(legsOut, deltaExitReason(name, dx, touched, 'leg'));
        t.open = { ...open, legExit: true };
        continue;
      }
      if (touched) reason = deltaExitReason(name, dx, touched, 'set');
    }
    if (!reason) continue;
    if (partial) {
      // What a leg exit left closes leg by leg, short legs first; later passes
      // finish it through the closing path above.
      await closeLegs(held, reason);
      t.open = { ...open, closing: { key: `legs:${open.attempt}`, reason, on: today } };
      continue;
    }
    const closeTry = nextTry();
    const key = await closeProcessSet(octx, {
      cycle: c,
      key: { blockId: b.block.id, unit: t.unit, attempt: open.attempt },
      legs: held.flatMap((l) =>
        l.rec ? [{ instrumentId: l.rec.instrumentId, quantity: new Decimal(l.sign) }] : [],
      ),
      closeReason: reason,
      closeTry,
    });
    if (key) {
      t.open = { ...open, closeTries: closeTry, closing: { key, reason, on: today } };
      acted = true;
    }
  }
  return acted;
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
    blockOf: (legId) => blockOfLeg(def, legId),
    // §4.4 (cycle records): the unit whose track holds the sale's order, when only one does.
    unitOf: (sale) => {
      if ((proc.units ?? 1) <= 1) return 1;
      const holders = (state.process?.tracks ?? []).filter((tr) => {
        const o = tr.open;
        if (!o || tr.blockId !== sale.blockId || sale.attempt === null) return false;
        const own = sale.legId ? o.legs?.[sale.legId] : undefined;
        return (own?.attempt ?? o.attempt) === sale.attempt;
      });
      return holders.length === 1 ? (holders[0]?.unit ?? null) : null;
    },
  });
  // An Asset block's fills are the run's Entry share fills (N428), and so are a
  // broken sold set's share orders (SS2).
  const hasAssets = blocks.some((b) => isAssetBlock(b) || isSoldSet(b));
  const assets = hasAssets ? await processAssetTrades(tx, work.id) : { trades: [], pl: '0.00' };
  const underlyingId = firstLeg.instrumentId;
  const underlying = work.instruments.get(underlyingId);
  const book = wheelBook(work, underlyingId, soldSetShorts(records, blocks));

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
  const lotsHeld = Math.max(0, book.shares.div(100).floor().toNumber());
  const prior = withLots(
    def,
    state.process?.tracks ?? bootstrapTracks({ def, sales, lotsHeld, at }),
    lotsHeld,
  );
  const working = (legId: string, attempt: number) =>
    work.working.some(
      (o) =>
        o.intent.phase === 'entry' &&
        o.intent.plannedOrderId === legId &&
        o.intent.attempt === attempt,
    );
  const assetFilled = (blockId: string, attempt: number) =>
    assets.trades
      .filter((x) => x.blockId === blockId && x.attempt === attempt)
      .reduce((n, x) => n + Number(x.shares), 0);
  const resolved = resolveTracks({ def, tracks: prior, sales, working, assetFilled, at });
  let tracks = resolved.tracks;
  const moves = resolved.moves;
  const allEnded = tracks.length > 0 && tracks.every((tr) => tr.ended);
  await recordMoves(input, moves, allEnded);
  const before = state.process;
  const pstate: ProcessRunState = {
    tracks,
    ...(before?.entryTrigger ? { entryTrigger: before.entryTrigger } : {}),
    ...(before?.entryCheck ? { entryCheck: before.entryCheck } : {}),
    ...(before?.entryTickedOn ? { entryTickedOn: before.entryTickedOn } : {}),
  };
  // N734: a cycle closed into a wait: "once per cycle" may fire again.
  if (pstate.entryTrigger && moves.some((m) => m.awaitEntry))
    rearmEntryTrigger(pstate.entryTrigger);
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
  const counter = { n: state.wheel?.sales ?? 0 };
  let setsActed = false;
  if (!input.halted && regularSessionOpenAt(t)) {
    await blockExits(input, octx, c, records, book.contracts);
    await setExits(input, octx, c, records, tracks);
    setsActed = await soldSetPass(input, octx, c, records, tracks, counter);
    if (counter.n !== (state.wheel?.sales ?? 0)) state.wheel = { ...state.wheel, sales: counter.n };
  }
  // Shares a broken sold set still settles are not the units' lots (SS2).
  const unsettled = tracks.reduce((n, tr) => n + unsettledShares(tr.open), 0);
  const freeShares = book.shares.minus(unsettled);
  const freeLots = Math.max(0, freeShares.div(100).floor().toNumber());

  const wstate = { ...state.wheel };
  const day = wheelDecisionDue(def.entry.schedule, t, wstate.decidedOn, wstate.retry);
  if (!day || !underlying || !regularSessionOpenAt(t)) return;
  // No decision while anything is mid-transition (§5), the strategy can't take
  // new positions, or an assignment waits for the broker's record (F7).
  if (input.halted || input.limits.dailyLossHit || input.limits.drawdownHit) return;
  if (!input.limits.complete) return;
  if (work.working.length > 0) return;
  if (awaitingConfirmation(work)) return;
  // A sold set's close or its shares were placed this pass: the decision waits for them.
  if (setsActed) return;

  // 1. Rolls (N405, C3): only when the contract's block sets one; a sold one
  //    only out of the money. The roll keeps the unit in its block.
  const price = (await input.quoteFor(underlyingId))?.last;
  if (!price) return;
  let rolling = false;
  const rolledBlocks = new Set<string>();
  for (const { id, quantity } of book.contracts) {
    const ref = work.instruments.get(id);
    if (!ref?.option || quantity.isZero()) continue;
    // A sold set rolls whole, below.
    if (inSoldSet(records, blocks, id)) continue;
    const owner = blockOfContract(records, blocks, id)?.b.block;
    const days = blockRollDays(owner);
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
    if (owner) rolledBlocks.add(owner.id);
  }
  // D3 (SS2): a whole sold set rolls as one order on its block's roll days,
  // only while every short leg is out of the money; a broken one never rolls.
  for (const tr of tracks) {
    const b = blocks.find((x) => x.block.id === tr.blockId);
    const open = tr.open;
    if (!b || !isSoldSet(b) || !open || open.broken || open.closing) continue;
    const days = blockRollDays(b.block);
    const legs = setLegsOf(b, tr, records);
    if (days === undefined || legs.length === 0 || legs.some((l) => !l.held || !l.rec)) continue;
    const due = legs.every((l) => {
      const r = l.rec;
      if (!r) return false;
      if (l.sign > 0) return daysBetween(day, r.expiry) <= days;
      return wheelRollDue({
        days,
        contract: { right: r.right, strike: r.strike, expiry: r.expiry },
        underlyingPrice: price,
        today: day,
      });
    });
    if (!due) continue;
    const reason = safetyCloseReason({ kind: 'rolled', days });
    const key = await closeProcessSet(octx, {
      cycle: c,
      key: { blockId: b.block.id, unit: tr.unit, attempt: open.attempt },
      legs: legs.flatMap((l) =>
        l.rec ? [{ instrumentId: l.rec.instrumentId, quantity: new Decimal(l.sign) }] : [],
      ),
      closeReason: reason,
      closeTry: (open.closeTries ?? 0) + 1,
    });
    if (key) {
      tr.open = {
        ...open,
        closeTries: (open.closeTries ?? 0) + 1,
        closing: { key, reason, on: day },
      };
      rolling = true;
      rolledBlocks.add(b.block.id);
    }
  }
  // The block opens again once the buy-back has filled, later today.
  if (rolling) {
    // N717 (R-a): remember which blocks rolled today for the replacement's gate.
    const earlier = state.wheel?.rolled?.day === day ? state.wheel.rolled.blocks : [];
    state.wheel = {
      ...state.wheel,
      rolled: { day, blocks: [...new Set([...earlier, ...rolledBlocks])] },
    };
    return;
  }

  // B3: a unit at an Asset Sell holding nothing completes now, behind the
  // gates above (F7, D2); its transition fires and its next block acts today.
  const why: string[] = [];
  const empty = completeEmptySells({ def, tracks, at });
  if (empty.moves.length > 0) {
    tracks = empty.tracks;
    why.push(...empty.why);
    const ended = tracks.every((tr) => tr.ended);
    await recordMoves(input, empty.moves, ended);
    pstate.tracks = tracks;
    if (ended) {
      const last = [...empty.moves].reverse().find((m) => !m.toBlockId);
      pstate.endedReason = await endRun(input, last?.fromBlockId ?? '', book.shares);
      return;
    }
  }

  // N734: units waiting for the Entry conditions start again at Block 1 when
  // they fire (the Entry's own Fire when), checked once per decision day.
  if (waitingTracks(tracks).length === 0 && pstate.entryTrigger && pstate.entryTickedOn !== day) {
    // A decision with no unit waiting still counts toward the Entry cooldown (bars since it fired).
    pstate.entryTrigger.evaluations = (pstate.entryTrigger.evaluations ?? 0) + 1;
    pstate.entryTickedOn = day;
  }
  if (waitingTracks(tracks).length > 0) {
    const who = proc.units > 1 ? 'the waiting units' : 'the run';
    const prior = pstate.entryCheck;
    if (prior?.day === day && !prior.fired) {
      why.push(...prior.lines);
    } else if (!input.entryView) {
      why.push(`Entry conditions could not be read, so ${who} keeps waiting`);
    } else {
      const { truth, checks } = conditionChecks(def.entry.condition, await input.entryView(), at);
      const trig = pstate.entryTrigger ?? initialTriggerState();
      const fired = stepTrigger(trig, truth === null ? undefined : truth, t, def.entry.trigger);
      pstate.entryTrigger = trig;
      const lines = [
        ...entryCheckWords(
          def.entry.condition,
          checks,
          (id) => work.instruments.get(id)?.symbol,
        ).map((l) => `Entry check: ${l}`),
        fired
          ? `Entry conditions qualified, so ${who} starts ${blockName(def, blocks[0]?.block.id ?? '')}`
          : truth === true
            ? `Entry conditions held but did not fire (its Fire when waits), so ${who} keeps waiting`
            : truth === false
              ? `Entry conditions not met, so ${who} keeps waiting`
              : `Entry conditions could not be read (a value was missing), so ${who} keeps waiting`,
      ];
      pstate.entryCheck = { day, at, truth, fired, lines };
      why.push(...lines);
      if (fired) {
        tracks = releaseWaiting(tracks);
        pstate.tracks = tracks;
      }
    }
  }

  // 2–3. The book, each block's contract, the sizes.
  // G3 (SS2, N435): each open sold set keeps its reserve until it closes.
  let setsReserved = ZERO;
  for (const tr of tracks) {
    const b = blocks.find((x) => x.block.id === tr.blockId);
    if (!b || !isSoldSet(b) || !tr.open || tr.open.broken) continue;
    const legs = setLegsOf(b, tr, records);
    if (!legs.some((l) => l.held)) continue;
    const priced = legs.flatMap((l) =>
      l.rec
        ? [{ right: l.rec.right, strike: l.rec.strike, sign: l.sign, price: l.rec.openPrice }]
        : [],
    );
    setsReserved = setsReserved.plus(soldSetReserve(b, priced) ?? ZERO);
  }
  const cash = wheelCash({
    startingCapital: work.startingCapital,
    bookCash: work.book.cash,
    openShortPuts: book.pledged,
    workingCash: workingCash(work).plus(setsReserved),
  });
  const ref = { id: underlyingId, symbol: underlying.symbol };
  const wanting = (blockId: string) =>
    tracks.filter((tr) => !tr.ended && !tr.open && !tr.waiting && tr.blockId === blockId);
  const wants: BlockWant[] = [];
  type Pick = NonNullable<Awaited<ReturnType<typeof resolveSpec>>>;
  const picks = new Map<string, Pick>();
  /** A leg set's other legs, picked on its first leg's expiry. */
  const setPicks = new Map<string, Pick>();
  const floor = wheelStrikeFloor({
    costFloor: true,
    sharesHeld: freeShares,
    shareCost: book.shareCost,
  });
  let saleNo = wstate.sales ?? 0;
  let placed = 0;
  let pendingGross = input.pendingGross;
  let topUpCash = ZERO;
  const planned = {
    cycle: c.cycle,
    submit: [],
    scheduled: [],
    cancel: [],
    flatten: false,
    notes: [],
    events: {},
  } satisfies CyclePlan;
  const placeLeg = async (
    leg0: NonNullable<BlockWithLeg['leg']>,
    count: number,
    attempt: number,
    pick: Pick,
    walk?: OptionLegInput['walk'],
  ) => {
    const leg: PlannedLeg = {
      key: legKey('entry', leg0.id, attempt),
      legId: leg0.id,
      phase: 'entry',
      attempt,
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
      ...(walk ? { walk } : {}),
    });
    placed += 1;
  };

  // D4: a set's legs that didn't fill go again, on the expiry its held legs
  // have, before anything new; the cash they take comes off what's left.
  for (const b of blocks.filter(isLegSet)) {
    const short = tracks.filter((tr) => tr.blockId === b.block.id && tr.open?.topUp?.length);
    for (const leg0 of b.legs) {
      const units = short.filter((tr) => tr.open?.topUp?.includes(leg0.id));
      const open = units[0]?.open;
      if (!open || !leg0.option) continue;
      const heldLeg = blockLegIds(b.block)
        .map((id) => {
          const place = open.legs?.[id] ?? { attempt: open.attempt, slot: open.slot };
          return records.find((r) => r.legId === id && r.attempt === place.attempt);
        })
        .find((r) => r && Number(r.open) > 0);
      const pick = await resolveSpec(octx, leg0.option, ref, price, heldLeg?.expiry);
      if (!pick.ok) {
        why.push(`${blockName(def, b.block.id)}: a leg to top up: ${pick.message}`);
        continue;
      }
      const q = await octx.quotes.optionQuote(pick.contract.symbol);
      const cost = q ? new Decimal(q.ask).times(100).times(units.length) : undefined;
      if (!cost) {
        why.push(`${blockName(def, b.block.id)}: no quote for ${pick.words} to top up the set`);
        continue;
      }
      topUpCash = topUpCash.plus(cost);
      saleNo += 1;
      await placeLeg(leg0, units.length, saleNo, pick);
      units.forEach((tr, slot) => {
        const o = tr.open;
        if (!o) return;
        tr.open = {
          ...o,
          legs: { ...o.legs, [leg0.id]: { attempt: saleNo, slot } },
          topUp: o.topUp?.filter((id) => id !== leg0.id),
        };
      });
      why.push(
        `${blockName(def, b.block.id)}: ${pick.words} placed again: the set filled partly, so its other legs are held and this one is topped up (D4)`,
      );
    }
  }

  // N506 to N510 (ADR 0145): what the decision met that left no order of its
  // own is written as a refused row once its orders are placed, so no
  // decision ends without a record. A failure on a pass where the app's own
  // options budget refused a request is a deferral, never a no-pick.
  const prev = wstate.retry?.day === day ? wstate.retry : undefined;
  // N509: the earlier read was wide across the whole band: a later expiry may stand in.
  const stepExpiry =
    prev?.wide !== undefined && t - Date.parse(prev.wide) >= STRUCTURAL_READ_GAP_MIN * 60_000;
  const outcomes: { leg: NonNullable<BlockWithLeg['leg']>; deferred: boolean; message: string }[] =
    [];
  const failed = (leg: NonNullable<BlockWithLeg['leg']> | undefined, message: string) => {
    if (!leg) return;
    const deferred = octx.quotes.budget?.any ?? false;
    outcomes.push({ leg, deferred, message: deferred ? BUDGET_DEFERRED : message });
  };
  /** The block whose pick was wide across its whole band this pass (N510). */
  let wideLeg: { leg: NonNullable<BlockWithLeg['leg']>; words: string } | undefined;

  // P2 (N566): a block's IV gate reads the latest stored signal visible now
  // (the stock-strategy rule, D5): yesterday's close during the session.
  const gateSignal = blocks.some((b) => b.block.ivGate)
    ? signalAt(
        (await loadOptionSignals(tx, [underlyingId], addDays(day, -14))).get(underlyingId),
        t,
        (ms) => nyDate(new Date(ms)),
      )
    : undefined;
  /** Blocks the gate sat out this decision, with the reading's words. */
  const gated: { leg: NonNullable<BlockWithLeg['leg']>; message: string }[] = [];
  /** N805: sold sets whose net at the mids was under the block's minimum credit. */
  const guarded: { leg: NonNullable<BlockWithLeg['leg']>; message: string }[] = [];

  for (const b of blocks) {
    const action = blockAction(b.leg);
    const spec = b.leg?.option;
    const n = wanting(b.block.id).length;
    if (!action || !spec || n === 0 || isAssetBlock(b)) continue;
    if (b.block.ivGate && b.leg) {
      const reading = ivGateCheck(b.block.ivGate, gateSignal, underlying.symbol);
      if (!reading.pass) {
        // N717 (R-a): a refused replacement says it followed today's roll.
        const rolled = wstate.rolled?.day === day && wstate.rolled.blocks.includes(b.block.id);
        const message = rolled
          ? `${blockName(def, b.block.id)}: rolled out; the replacement ${reading.words}`
          : `${blockName(def, b.block.id)}: ${reading.words}`;
        why.push(message);
        gated.push({ leg: b.leg, message: `Sat out today: ${message}` });
        continue;
      }
      why.push(`${blockName(def, b.block.id)}: ${reading.words}`);
    }
    const title = blockName(def, b.block.id).replace(/^Block \d+ \((.*)\)$/, '$1');
    // Nothing is looked up for a block that can't open anything (C4).
    const sold = isSoldSet(b);
    const room =
      action.side === 'buy' || sold
        ? n
        : action.right === 'call'
          ? freeLots - book.shortCalls
          : proc.units - freeLots - book.shortPuts;
    let pick: Awaited<ReturnType<typeof resolveSpec>> | undefined;
    if (room > 0) {
      const costFloor = action.side === 'sell' && action.right === 'call' && b.block.costFloor;
      pick = await resolveSpec(
        octx,
        spec,
        ref,
        price,
        undefined,
        costFloor ? floor : undefined,
        undefined,
        { stepExpiry },
      );
      picks.set(b.block.id, pick);
      if (pick.ok && pick.bandWide && b.leg) wideLeg ??= { leg: b.leg, words: pick.words };
      if (pick.ok && pick.expiryStep)
        why.push(`${blockName(def, b.block.id)}: ${pick.expiryStep.why}`);
      // A set's other legs share its first leg's expiry (A1).
      if (pick.ok && isLegSet(b)) {
        // N478: a leg's stand-in strike is never a contract another leg of the set uses.
        const used = new Set([pick.contract.symbol]);
        for (const other of b.legs.slice(1)) {
          if (!other.option) continue;
          const p2 = await resolveSpec(
            octx,
            other.option,
            ref,
            price,
            pick.contract.expiry,
            undefined,
            used,
            // N507: a sold set's wing is judged on the set's net, never swapped for its own spread.
            { keepPick: sold && legSign(other) > 0 },
          );
          if (p2.ok) used.add(p2.contract.symbol);
          setPicks.set(other.id, p2);
          if (!p2.ok) {
            why.push(`${blockName(def, b.block.id)}: ${p2.message}`);
            failed(other, `${blockName(def, b.block.id)}: ${p2.message}`);
          } else if (p2.bandWide) wideLeg ??= { leg: other, words: p2.words };
        }
      }
      if (!pick.ok) {
        why.push(`${blockName(def, b.block.id)}: ${pick.message}`);
        failed(b.leg, `${blockName(def, b.block.id)}: ${pick.message}`);
      } else if (pick.ruleStrike)
        why.push(
          `Call strike raised from ${pick.ruleStrike} to ${pick.contract.strike}: the cost floor keeps it at or above the shares' average cost of ${floor?.toFixed(2)}`,
        );
    }
    let at: Decimal.Value | undefined;
    /** N805: the block's minimum net credit refused this set today. */
    let guardedOut = false;
    if (pick?.ok && sold) {
      // A sold set reserves its width, read on its legs as picked (§4, SS2).
      const legPicks = b.legs.map((l, i) => ({
        leg: l,
        p: i === 0 ? pick : setPicks.get(l.id),
      }));
      const priced: Parameters<typeof soldSetReserve>[1][number][] = [];
      for (const { leg, p } of legPicks) {
        if (!p?.ok) break;
        const q = await octx.quotes.optionQuote(p.contract.symbol);
        const mid = q ? quoteMid(q) : undefined;
        if (!mid) {
          why.push(`${blockName(def, b.block.id)}: no quote for ${p.words}`);
          failed(leg, `${blockName(def, b.block.id)}: no two-sided quote for ${p.words}`);
          break;
        }
        priced.push({
          right: p.contract.right,
          strike: p.contract.strike,
          sign: legSign(leg),
          price: mid,
        });
      }
      const symbols = legPicks.map(({ p }) => (p?.ok ? p.contract.symbol : ''));
      if (new Set(symbols).size < symbols.length)
        why.push(
          `${blockName(def, b.block.id)}: no set was sold: the legs resolved to the same strike`,
        );
      else if (priced.length === b.legs.length) {
        const reserve = soldSetReserve(b, priced);
        // N805 (ADR 0219): the block's minimum net credit, judged on the same mids.
        const guard =
          b.block.minCredit !== undefined
            ? netCreditCheck({
                minCredit: b.block.minCredit,
                netPerShare: priced.reduce(
                  (sum, x) => sum.minus(new Decimal(x.price).times(x.sign)),
                  ZERO,
                ),
                basis: 'at the mids',
              })
            : undefined;
        if (guard) why.push(`${blockName(def, b.block.id)}: ${guard.words}`);
        if (guard && !guard.pass && b.leg) {
          guardedOut = true;
          guarded.push({
            leg: b.leg,
            message: `${blockName(def, b.block.id)}: nothing was opened: ${guard.words}`,
          });
        } else if (reserve) at = reserve.div(100).toString();
        else
          why.push(
            `${blockName(def, b.block.id)}: no set was sold: its legs as picked have no limit to their loss`,
          );
      }
    } else if (pick?.ok) {
      if (action.side === 'sell') at = action.right === 'put' ? pick.contract.strike : '0';
      else {
        // A set costs what its legs ask, together (A1).
        const legPicks = [pick, ...b.legs.slice(1).map((l) => setPicks.get(l.id))];
        let total: Decimal | undefined = ZERO;
        for (const lp of legPicks) {
          if (!lp?.ok) {
            total = undefined;
            break;
          }
          const q = await octx.quotes.optionQuote(lp.contract.symbol);
          if (!q) {
            why.push(`${blockName(def, b.block.id)}: no quote for ${lp.words}`);
            failed(b.leg, `${blockName(def, b.block.id)}: no two-sided quote for ${lp.words}`);
          }
          total = q && total ? total.plus(q.ask) : undefined;
        }
        at = total?.toString();
      }
    }
    if (guardedOut) continue;
    // D1: a call is sold for a unit that holds a lot of its own.
    const covered =
      action.side === 'sell' && action.right === 'call'
        ? wanting(b.block.id).filter((tr) => (tr.lots ?? 0) > 0).length
        : undefined;
    wants.push({
      blockId: b.block.id,
      index: b.index,
      title,
      action,
      wanting: n,
      price: at,
      covered,
      ...(sold ? { reserve: true } : {}),
    });
  }
  const sizing = sizeProcess({
    units: proc.units,
    sharesHeld: freeShares,
    callsOpen: book.shortCalls,
    putsOpen: book.shortPuts,
    cashAvailable: Decimal.max(ZERO, cash.minus(topUpCash)),
    wants,
  });
  why.push(...sizing.why);

  // B2: each Asset block's units, sells then buys, bounded by the book.
  const assetWants: AssetWant[] = [];
  for (const b of blocks) {
    const side = assetSide(b);
    if (!side) continue;
    // The units take the cash in the order they reached the block.
    const units = tracks
      .filter((tr) => !tr.ended && !tr.waiting && tr.blockId === b.block.id)
      .sort((x, y) => Date.parse(x.since) - Date.parse(y.since) || x.unit - y.unit)
      .flatMap((tr) => {
        const o = tr.open;
        if (o?.asset && o.attempt === 0)
          return [{ unit: tr.unit, shares: o.asset.shares - o.asset.done }];
        if (o) return [];
        return [{ unit: tr.unit, shares: side === 'sell' ? (tr.lots ?? 0) * 100 : 100 }];
      });
    if (units.length === 0) continue;
    assetWants.push({
      blockId: b.block.id,
      index: b.index,
      title: blockName(def, b.block.id).replace(/^Block \d+ \((.*)\)$/, '$1'),
      side,
      units,
    });
  }
  const assetSizing =
    assetWants.length > 0
      ? sizeAssets({
          sharesHeld: freeShares,
          callsOpen: book.shortCalls,
          cashAvailable: sizing.cashLeft,
          price,
          wants: assetWants,
          units: proc.units,
        })
      : undefined;
  why.push(...(assetSizing?.why ?? []));
  for (const tr of tracks)
    if (tr.ended)
      why.push(
        `${proc.units > 1 ? `Unit ${tr.unit}` : 'The run'} ended at ${blockName(def, tr.blockId)}`,
      );

  // 4. The orders: one per block (each leg of a set), for its units in order (C1-A).
  const order = [...wants].sort((a, b) => {
    const rank = (w: BlockWant) =>
      w.action.side === 'sell' ? (w.action.right === 'call' ? 0 : 1) : 2;
    return rank(a) - rank(b) || a.index - b.index;
  });
  for (const w of order) {
    const count = sizing.sizes.get(w.blockId) ?? 0;
    const pick = picks.get(w.blockId);
    const b = blocks.find((x) => x.block.id === w.blockId);
    if (count <= 0 || !pick?.ok || !b?.leg) continue;
    saleNo += 1;
    if (isSoldSet(b)) {
      // A sold set goes as one multi-leg order, all or none (O292).
      const units = { type: 'units' as const, value: String(count), rounding: 'down' as const };
      const resolvedLegs = new Map(
        b.legs.map((l) => [l.id, l.id === b.block.id ? pick : setPicks.get(l.id)] as const),
      );
      if ([...resolvedLegs.values()].some((p) => !p?.ok)) continue;
      await placeComboLeg(
        octx,
        {
          cycle: c,
          plan: planned,
          leg: {
            key: legKey('entry', b.block.id, saleNo),
            legId: b.block.id,
            phase: 'entry',
            attempt: saleNo,
            dueAt: t,
            reference: { kind: 'trigger', phase: 'entry' },
          },
          order: { ...b.leg, quantity: units },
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
          resolvedLegs: new Map(
            [...resolvedLegs].flatMap(([id, p]) => (p ? [[id, p] as const] : [])),
          ),
        },
        {
          underlyingId,
          accountId: b.leg.accountId,
          legs: b.legs.map((l) => ({ ...l, quantity: units })),
        },
      );
      placed += 1;
    } else
      // Every leg of a set at one attempt, each its own order (D4, O288).
      for (const leg0 of b.legs) {
        const p = leg0.id === b.block.id ? pick : setPicks.get(leg0.id);
        // N648: a single sold block's entry walks from the mid to its floor.
        const walk = isSingleSoldOption(b) ? { minCredit: b.block.minCredit } : undefined;
        if (p?.ok) await placeLeg(leg0, count, saleNo, p, walk);
      }
    // The block's units, in order, each take a place in the order.
    wanting(w.blockId)
      .slice(0, count)
      .forEach((tr, slot) => {
        tr.open = { attempt: saleNo, slot };
      });
  }
  for (const o of assetSizing?.orders ?? []) {
    const b = blocks.find((x) => x.block.id === o.blockId);
    const side = b ? assetSide(b) : undefined;
    const tr = tracks.find((x) => x.unit === o.unit);
    if (!b?.leg || !side || !tr) continue;
    saleNo += 1;
    await placeShareOrder(input, octx, c, {
      leg: b.leg,
      side,
      shares: o.shares,
      attempt: saleNo,
      activeOrders: work.working.length + placed,
      gross: input.limits.gross.plus(pendingGross),
    });
    placed += 1;
    const prior = tr.open?.asset;
    tr.open = {
      attempt: saleNo,
      slot: 0,
      asset: prior ? { ...prior } : { shares: o.shares, done: 0 },
    };
  }
  pstate.tracks = tracks;

  const facts = wheelFactsLine({
    symbol: underlying.symbol,
    sharesHeld: book.shares,
    shortCallsOpen: book.shortCalls,
    shortPutsOpen: book.shortPuts,
    cashAvailable: cash,
  });
  // P2 (N566): each gated block's sit-out is a recorded row; the run tallies
  // the days and tells the person at the third, as with other sit-outs.
  let ivSitOuts = wstate.ivSitOuts;
  for (const g of gated) {
    saleNo += 1;
    await recordDecisionOutcome(octx, {
      cycle: c,
      order: g.leg,
      attempt: saleNo,
      code: 'option_sit_out',
      message: g.message,
      underlyingSymbol: underlying.symbol,
    });
  }
  if (gated.length > 0) {
    ivSitOuts = [...(ivSitOuts ?? []).filter((d) => d !== day), day];
  }
  // N805 (D4): the guard's refusal is recorded and retried like the net floor, never counted.
  for (const g of guarded) {
    saleNo += 1;
    await recordDecisionOutcome(octx, {
      cycle: c,
      order: g.leg,
      attempt: saleNo,
      code: 'option_min_credit',
      message: g.message,
      underlyingSymbol: underlying.symbol,
    });
  }
  for (const o of outcomes) {
    saleNo += 1;
    await recordDecisionOutcome(octx, {
      cycle: c,
      order: o.leg,
      attempt: saleNo,
      code: o.deferred ? 'option_deferred' : 'option_no_pick',
      message: o.message,
      underlyingSymbol: underlying.symbol,
    });
  }
  // N480, N506, N510 (ADR 0145): what the decision ended in is read from the
  // rows it wrote, never from the plan.
  const rows =
    saleNo > (wstate.sales ?? 0) ? await decisionRowsSince(tx, work.id, new Date(t)) : [];
  const codeOf = (r: (typeof rows)[number]) =>
    r.state === 'rejected' ? r.reason?.replace(/^Risk check failed: /, '') : undefined;
  const deferred = rows.filter((r) => codeOf(r) === 'option_deferred').length;
  const refused = rows.filter((r) =>
    (QUOTE_QUALITY_CODES as readonly string[]).includes(codeOf(r) ?? ''),
  ).length;
  const deferrals = prev?.deferrals ?? 0;
  let retry: NonNullable<typeof wstate.retry> | undefined;
  let sitOut = false;
  const budgetAt = deferred > 0 && deferrals < BUDGET_RETRY_MAX ? budgetRetryAt(t) : undefined;
  if (budgetAt !== undefined) {
    // N506: the budget had no room: the decision goes again a minute later.
    retry = {
      day,
      at: new Date(budgetAt).toISOString(),
      ...(prev?.wide ? { wide: prev.wide } : {}),
      deferrals: deferrals + 1,
    };
    why.push(
      `Trying again at ${nyClock(budgetAt)} ET: the app's options request budget had no room for ${deferred === 1 ? 'one request' : `${deferred} requests`} this minute (${deferrals + 1} of ${BUDGET_RETRY_MAX} a day)`,
    );
  } else if (refused > 0) {
    // N510: wide across the whole band now and on a read 25+ minutes ago is structural.
    const wideAt = wideLeg ? (prev?.wide ?? now.toISOString()) : undefined;
    if (wideLeg && prev?.wide && t - Date.parse(prev.wide) >= STRUCTURAL_READ_GAP_MIN * 60_000)
      sitOut = true;
    else {
      const retryAt = quoteRetryAt(t);
      if (retryAt !== undefined) {
        retry = {
          day,
          at: new Date(retryAt).toISOString(),
          ...(wideAt ? { wide: wideAt } : {}),
          ...(deferrals > 0 ? { deferrals } : {}),
        };
        why.push(
          `Trying again at ${nyClock(retryAt)} ET: ${refused} order${refused === 1 ? ' was' : 's were'} refused on the quote or the pick (spread too wide, no fresh two-sided quote, or no contract)`,
        );
      }
    }
  }
  let sitOuts = wstate.sitOuts;
  if (sitOut && wideLeg) {
    saleNo += 1;
    const message = `Sat out today: every strike near the ${wideLeg.words} was too wide or its quote too old on two reads 30 minutes apart, and no later expiry within 21 days of the target was tradeable`;
    await recordDecisionOutcome(octx, {
      cycle: c,
      order: wideLeg.leg,
      attempt: saleNo,
      code: 'option_sit_out',
      message,
      underlyingSymbol: underlying.symbol,
    });
    why.push(message);
    sitOuts = [...(sitOuts ?? []).filter((d) => d !== day), day];
  }
  // N512: the Sales line counts the contracts actually sent, and each row says how it ended.
  const sent = rows.filter((r) => r.state !== 'rejected');
  const count = (pred: (r: (typeof rows)[number]) => boolean) =>
    sent.filter(pred).reduce((n, r) => n + Number(r.quantity), 0);
  const calls = count((r) => r.side === 'sell_short' && r.right === 'call');
  const puts = count((r) => r.side === 'sell_short' && r.right === 'put');
  const buys = count((r) => r.side === 'buy' && r.right !== null);
  const outcome = rows.map((r) => {
    const code = codeOf(r);
    const what = r.words ?? 'An order';
    if (code === 'option_deferred') return `Deferred: ${r.message ?? BUDGET_DEFERRED}`;
    if (code === 'option_no_pick') return `No contract: ${r.message ?? what}`;
    if (code === 'option_sit_out') return r.message ?? 'Sat out today';
    if (code === 'option_min_credit')
      return `Not opened: ${r.message ?? 'under the minimum credit'}`;
    if (r.state === 'rejected') return `${what}: refused: ${r.message ?? r.reason ?? 'no reason'}`;
    const verb = r.side === 'buy' ? 'Buy' : 'Sell';
    return `${verb} ${r.quantity} ${what}${r.orderGroupId ? ' (one leg of a set)' : ''}: sent${r.limitPrice ? ` at $${new Decimal(r.limitPrice).toFixed(2)}` : ''}`;
  });
  // The sit-out row is written after the rows were read: its line closes the list.
  if (sitOut && sitOuts?.at(-1) === day) {
    const line = why.find((x) => x.startsWith('Sat out today'));
    if (line) outcome.push(line);
  }
  const { retry: _retry, sitOuts: _sitOuts, ...kept } = wstate;
  void _retry;
  void _sitOuts;
  // The day it last sold, so the sit-out readings count days since (N613).
  const soldOn = calls + puts > 0 ? day : wstate.soldOn;
  state.wheel = {
    ...kept,
    ...(retry !== undefined ? { retry } : { decidedOn: day }),
    ...(sitOuts ? { sitOuts } : {}),
    ...(ivSitOuts ? { ivSitOuts } : {}),
    ...(soldOn ? { soldOn } : {}),
    sales: saleNo,
    last: {
      day,
      at: now.toISOString(),
      facts,
      calls,
      puts,
      ...(buys > 0 ? { buys } : {}),
      why,
      ...(outcome.length > 0 ? { outcome } : {}),
    },
  };
  // Sitting out is watched by configured run rules (inventory 1.7, 1.8; N613).
  const sinceSold = (days: readonly string[] | undefined) =>
    String((days ?? []).filter((d) => !soldOn || d > soldOn).length);
  await evaluateRules(
    tx,
    {
      userId: work.userId,
      scope: 'run',
      subjectId: work.id,
      runtimeId: work.id,
      accountId: work.accountId,
      label: work.strategyName,
      link: `/strategy-lab/${work.strategyId}`,
      readings: {
        sit_out_spread_days: sinceSold(sitOuts),
        sit_out_iv_days: sinceSold(ivSitOuts),
      },
      detail: `${underlying.symbol} options; the strategy keeps running.`,
    },
    'run_options',
    now,
  );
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
      planned: { calls: sizing.calls, puts: sizing.puts, buys: sizing.buys },
      calls,
      puts,
      buys,
      outcome,
      retry: retry ?? null,
      tracks: tracks.map((tr) => ({ unit: tr.unit, block: tr.blockId, open: tr.open ?? null })),
      cashAvailable: cash.toFixed(2),
      why,
    },
  });
  input.logger.info(
    {
      runtimeId: work.id,
      day,
      calls,
      puts,
      buys,
      retry: retry?.at,
      sitOut,
      facts,
      at: nyDate(now),
    },
    'process decided',
  );
}
