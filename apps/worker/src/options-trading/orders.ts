import { closeMayTry } from './close-tries';
import {
  applyBrokerUpdates,
  ensureOptionInstrument,
  idempotencyKey,
  latestIvPercentile,
  markOrderSubmitted,
  saveCycle,
  loadContractList,
  recordOrderIntent,
  recordReprice,
  requestCancel,
  saveContractList,
  type ActiveCycle,
  type CachedContractList,
  type RuntimeWork,
  type Transaction,
} from '@tm/db';
import {
  addDays,
  appDelta,
  BrokerRejectedError,
  chooseExpiry,
  bandAllWide,
  chooseLiquidStrike,
  nearbyStrikes,
  steppedExpiries,
  quoteRecord,
  quoteMid,
  usableContracts,
  type ContractListEntry,
  BrokerUnavailableError,
  checkPreTradeRisk,
  contractInWords,
  effectivePrice,
  expiryStage,
  midLimit,
  soldLegFloor,
  walkCredit,
  safetyCloseReason,
  nyDate,
  optionQuoteProblem,
  optionsSettings,
  OPTIONS_DEFAULTS,
  positionIntentFor,
  regularSessionOpenAt,
  repriceClientOrderId,
  repriceLimit,
  resolveContract,
  sizeOrder,
  soldOptionRisk,
  walkClientOrderId,
  type BrokerAdapter,
  type BrokerOrderRequest,
  type MultiLegOrderRequest,
  type BrokerPosition,
  type CyclePlan,
  type OptionOrderDetail,
  type OptionQuote,
  type PhaseName,
  type PlannedLeg,
  type PlannedOrder,
  type Quote,
  type RiskCheckInput,
  type RiskCheckResult,
  type StrategyDefinition,
  isTerminalOrderState,
  shownPct,
} from '@tm/domain';
import Decimal from 'decimal.js';
import type { Logger } from 'pino';
import { isBudgetRefusal, type OptionQuoteSource } from './quotes';

/** N506: why a budget-deferred decision has no order yet, in words. */
export const BUDGET_DEFERRED =
  "The app's options request budget had no room this minute, so the decision goes again on the next pass";

/** Roll attempts start here (Phase O3; rolls.ts), far above any Entry batch. */
export const ROLL_ATTEMPT = 1000;

/**
 * Options orders on paper (options brief v0.2 §§6–8, ADR 0123). Phase O1:
 * single-leg long options. An Entry leg resolves its contract from the list
 * cached in Core, fetches one quote, and goes as a limit at the mid once the
 * quote passes the gate; an Exit leg closes the contract its Entry holds. A
 * leg decided while the market is closed waits, and is resolved and priced
 * again at release. Nothing here runs for a stock or ETF leg.
 */

const ZERO = new Decimal(0);

export interface OptionPassContext {
  tx: Transaction;
  work: RuntimeWork;
  broker: BrokerAdapter;
  quotes: OptionQuoteSource;
  now: Date;
  logger: Pick<Logger, 'info' | 'warn'>;
  /** The runtime's own submit: the account check, the broker call and the audit. */
  submit: (intentId: string, request: BrokerOrderRequest) => Promise<boolean>;
  /** The same for an options combo, every leg intent with the one order (Phase O2). */
  submitCombo?:
    | ((
        intentIds: readonly string[],
        request: MultiLegOrderRequest,
      ) => Promise<'sent' | 'refused' | 'unavailable'>)
    | undefined;
  /** The pass's own stock quote for an underlying, for an order's record at order time (§4.3). */
  underlyingQuote?: ((underlyingId: string) => Promise<Quote | undefined>) | undefined;
}

/**
 * Cycle-records brief v0.2 §4.3: what an options order's record keeps of the
 * moment it was priced. The underlying's price (the quote the pass already
 * holds, or the pass's own read of it) on every Entry, Exit and close, and
 * its stored IV percentile on an Entry. Nothing here can stop an order: a
 * value the app can't read is left out, and the record says Not recorded.
 */
export async function orderTimeSnapshot(
  ctx: Pick<OptionPassContext, 'tx' | 'now' | 'logger' | 'underlyingQuote'>,
  underlyingId: string,
  opts: { entry: boolean; quote?: Quote | undefined },
): Promise<Pick<OptionOrderDetail, 'underlyingPrice' | 'ivPercentile'>> {
  const out: Pick<OptionOrderDetail, 'underlyingPrice' | 'ivPercentile'> = {};
  try {
    const q = opts.quote ?? (await ctx.underlyingQuote?.(underlyingId));
    if (q && q.last.gt(0))
      out.underlyingPrice = { price: q.last.toString(), at: q.at, source: q.source };
    if (opts.entry) {
      // A savepoint, so a failed read can't end the pass's transaction.
      const iv = await ctx.tx.transaction((sp) =>
        latestIvPercentile(sp, underlyingId, nyDate(ctx.now)),
      );
      if (iv) out.ivPercentile = iv;
    }
  } catch (err) {
    ctx.logger.warn({ underlyingId, err }, 'order-time snapshot not read');
  }
  return out;
}

export interface OptionLegInput {
  cycle: ActiveCycle;
  plan: CyclePlan;
  leg: PlannedLeg;
  order: PlannedOrder;
  definition: StrategyDefinition;
  underlying: Quote | undefined;
  equity: Decimal;
  gross: Decimal;
  dailyLossHit: boolean;
  drawdownHit: boolean;
  activeOrders: number;
  account?: (() => Promise<RiskCheckInput['account']>) | undefined;
  onOpeningRecorded?: ((notional: Decimal) => void) | undefined;
  triggerEventId: string | undefined;
  /**
   * The Wheel (N404, ADR 0126): the contract its planner already picked for
   * this sale, so the leg sells the strike the planner sized on.
   */
  resolved?: Awaited<ReturnType<typeof resolveSpec>> | undefined;
  /**
   * N648: a process's single sold option block at entry: the order walks from
   * the mid to its floor, the block's minimum credit (dollars a contract) or
   * else the bid at placement.
   */
  walk?: { minCredit?: string | undefined } | undefined;
  /** A process's sold set (SS2): each leg's contract, by leg id, as the planner sized it. */
  resolvedLegs?: ReadonlyMap<string, Awaited<ReturnType<typeof resolveSpec>>> | undefined;
}

const skip = (plan: CyclePlan, leg: PlannedLeg): undefined => {
  if (!plan.cycle.skipped.includes(leg.key)) plan.cycle.skipped.push(leg.key);
  return undefined;
};

/** The options state kept on the runtime (sent and re-priced times, closed-market picks). */
export function optionsState(work: RuntimeWork) {
  work.state.options ??= {};
  return work.state.options;
}

// ---------------------------------------------------------------------------
// §6.3 The contract list
// ---------------------------------------------------------------------------

/** N506: the narrowest strike band a contract list is read with, in % of the price. */
const LIST_MIN_BAND_PCT = 50;

/** The expiry window and strike band an Entry leg needs read (§6.3). */
export function listWindow(
  spec: NonNullable<PlannedOrder['option']>,
  price: Decimal,
  today: string,
) {
  const target = spec.expiryRule.targetDte;
  const days = Math.min(730, Math.max(target * 2, target + 30));
  // A delta rule may land well out of the money: read a wider band (Phase O2).
  // N506: every rule reads at least the delta rule's band, so a set's legs and a
  // process's blocks on one underlying share one fetch instead of widening it leg by leg.
  const rule = spec.strikeRule;
  const pct = Decimal.max(
    new Decimal(rule.type === 'moneynessPct' ? Math.abs(rule.pct) : 0).plus(25),
    LIST_MIN_BAND_PCT,
  );
  return {
    expiryTo: addDays(today, days),
    strikeFrom: Decimal.max(price.times(new Decimal(100).minus(pct)).div(100), 0)
      .toDecimalPlaces(2)
      .toString(),
    strikeTo: price.times(new Decimal(100).plus(pct)).div(100).toDecimalPlaces(2).toString(),
  };
}

const covers = (l: CachedContractList, w: ReturnType<typeof listWindow>) =>
  l.expiryTo >= w.expiryTo &&
  new Decimal(l.strikeFrom).lte(w.strikeFrom) &&
  new Decimal(l.strikeTo).gte(w.strikeTo);

/**
 * Today's list for an underlying, read from the broker once a day and when a
 * run needs a wider window than the cached one; otherwise from Core. Undefined
 * when no list of today could be had.
 */
export async function contractListFor(
  ctx: Pick<OptionPassContext, 'tx' | 'broker' | 'now' | 'logger' | 'work'> & {
    quotes?: Pick<OptionQuoteSource, 'budget'> | undefined;
  },
  underlying: { id: string; symbol: string },
  window: ReturnType<typeof listWindow>,
): Promise<CachedContractList | undefined> {
  const today = nyDate(ctx.now);
  const cached = await loadContractList(ctx.tx, underlying.id);
  if (cached && cached.fetchedOn === today && covers(cached, window)) return cached;
  const wide =
    cached && cached.fetchedOn === today
      ? {
          expiryTo: cached.expiryTo > window.expiryTo ? cached.expiryTo : window.expiryTo,
          strikeFrom: Decimal.min(cached.strikeFrom, window.strikeFrom).toString(),
          strikeTo: Decimal.max(cached.strikeTo, window.strikeTo).toString(),
        }
      : window;
  if (!ctx.broker.optionContracts) return undefined;
  try {
    const contracts = await ctx.broker.optionContracts(ctx.work.accountId, {
      underlying: underlying.symbol,
      expirationGte: addDays(today, 1),
      expirationLte: wide.expiryTo,
      strikeGte: wide.strikeFrom,
      strikeLte: wide.strikeTo,
    });
    return await saveContractList(ctx.tx, {
      underlyingId: underlying.id,
      fetchedOn: today,
      fetchedAt: ctx.now,
      ...wide,
      contracts,
    });
  } catch (e) {
    if (!(e instanceof BrokerRejectedError) && !(e instanceof BrokerUnavailableError)) {
      if (!(e instanceof Error) || e.name !== 'AlpacaOptionsBudgetError') throw e;
    }
    ctx.logger.warn({ underlying: underlying.symbol, err: e }, 'options contract list not read');
    // N506: a list the app's own budget refused defers the decision; it doesn't end it.
    if (isBudgetRefusal(e) && !(cached && cached.fetchedOn === today && covers(cached, window)))
      ctx.quotes?.budget?.note(`list:${underlying.symbol}`);
    // A list from today, even if narrower, is still today's; an older one is not used (§6.1.5).
    return cached && cached.fetchedOn === today ? cached : undefined;
  }
}

// ---------------------------------------------------------------------------
// Placing an options leg
// ---------------------------------------------------------------------------

/** The contract a cycle holds for an Exit leg: same underlying and right as its Entry leg. */
export function heldContract(
  work: RuntimeWork,
  c: ActiveCycle,
  order: PlannedOrder,
): { id: string; quantity: Decimal } | undefined {
  for (const [id, q] of c.positions) {
    if (q.isZero()) continue;
    const o = work.instruments.get(id)?.option;
    if (o && o.underlyingId === order.instrumentId && o.right === order.option?.right)
      return { id, quantity: q };
  }
  return undefined;
}

const refusal = (
  code: RiskCheckResult['code'] & string,
  value?: string,
  limit?: string,
): RiskCheckResult => ({
  ok: false,
  code,
  checks: [
    {
      code,
      passed: false,
      ...(value !== undefined ? { value } : {}),
      ...(limit !== undefined ? { limit } : {}),
    },
  ],
});

/** "Mon Jan 11" for an expiry date. */
const expiryWords = (e: string) =>
  new Date(`${e}T12:00:00Z`).toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });

export async function placeOptionLeg(
  ctx: OptionPassContext,
  input: OptionLegInput,
): Promise<boolean | undefined> {
  const { work, now, tx } = ctx;
  const { cycle: c, plan, leg, order, definition: def } = input;
  const spec = order.option;
  if (!spec) return skip(plan, leg);
  const entry = leg.phase === 'entry';
  const state = optionsState(work);
  const underlyingRef = work.instruments.get(order.instrumentId);
  if (!underlyingRef) return skip(plan, leg);
  const key = idempotencyKey({
    runtimeId: work.id,
    cycleId: c.id,
    phase: leg.phase,
    legId: leg.legId,
    attempt: leg.attempt,
  });

  // §6.2: nothing goes while the market is closed. An Entry's pick is noted
  // and made again at release, from the fresh list and quote.
  if (!regularSessionOpenAt(now.getTime())) {
    if (def.execution.marketHoursPolicy === 'cancel') return skip(plan, leg);
    if (entry && input.underlying && !state.picks?.[leg.key]) {
      const pick = await resolveFor(ctx, input, underlyingRef.symbol);
      if (pick.ok) {
        state.picks = {
          ...state.picks,
          [leg.key]: {
            contract: pick.contract.symbol,
            words: pick.words,
            at: now.toISOString(),
            listVersion: pick.listVersion,
          },
        };
      }
    }
    return false;
  }

  let contractId: string;
  let symbol: string;
  let detail: OptionOrderDetail;
  let held = ZERO;
  if (entry) {
    if (!input.underlying) return skip(plan, leg);
    // Phase O3: a covered call is sold once its shares are held. Until the
    // Entry's share leg fills, nothing is asked or recorded, and the leg is
    // tried again on the next pass (a share leg that fails ends it, §6.7).
    if (order.side === 'sell_short' && spec.right === 'call' && order.quantity.type === 'units') {
      const needed = new Decimal(order.quantity.value).times(OPTIONS_DEFAULTS.standardMultiplier);
      if ((c.positions.get(order.instrumentId) ?? ZERO).lt(needed)) return false;
    }
    const pick = input.resolved ?? (await resolveFor(ctx, input, underlyingRef.symbol));
    if (!pick.ok) {
      return refuse(
        ctx,
        input,
        key,
        order.instrumentId,
        input.underlying.last,
        refusal('option_contract', pick.message),
      );
    }
    contractId = await ensureOptionInstrument(tx, {
      underlyingId: order.instrumentId,
      symbol: pick.contract.symbol,
      expiry: pick.contract.expiry,
      strike: pick.contract.strike,
      right: pick.contract.right,
      multiplier: pick.contract.multiplier,
      provider: 'alpaca',
      providerId: pick.contract.symbol,
    });
    symbol = pick.contract.symbol;
    work.instruments.set(contractId, {
      symbol,
      assetClass: 'option',
      lotSize: '1',
      multiplier: pick.contract.multiplier,
      option: {
        underlyingId: order.instrumentId,
        right: pick.contract.right,
        strike: pick.contract.strike,
        expiry: pick.contract.expiry,
      },
    });
    const decided = state.picks?.[leg.key];
    detail = {
      underlying: underlyingRef.symbol,
      contract: symbol,
      words: pick.words,
      listVersion: pick.listVersion,
      ...(pick.greeks ? { greeks: pick.greeks } : {}),
      ...(pick.swap ? { swap: pick.swap } : {}),
      ...(pick.expiryStep ? { expiryStep: pick.expiryStep } : {}),
      ...(decided && decided.contract !== symbol ? { decided } : {}),
      // Phase O3: an Entry leg a roll placed again.
      ...(leg.attempt > ROLL_ATTEMPT ? { roll: leg.attempt - ROLL_ATTEMPT } : {}),
    };
    if (decided && state.picks) {
      const { [leg.key]: _done, ...rest } = state.picks;
      void _done;
      state.picks = rest;
    }
  } else {
    // §5.2: an Exit never re-resolves; it closes what its Entry holds.
    const h = heldContract(work, c, order);
    if (!h) return skip(plan, leg);
    contractId = h.id;
    held = h.quantity;
    const ref = work.instruments.get(contractId);
    if (!ref?.option) return skip(plan, leg);
    symbol = ref.symbol;
    detail = {
      underlying: underlyingRef.symbol,
      contract: symbol,
      words: contractInWords({
        underlying: underlyingRef.symbol,
        strike: ref.option.strike,
        right: ref.option.right,
        expiry: ref.option.expiry,
      }),
    };
  }

  // §8.2: one quote, asked now; the gate before anything is sent.
  const quote = await ctx.quotes.optionQuote(symbol);
  const settings = optionsSettings();
  const problem = optionQuoteProblem({
    quote,
    now,
    marketOpen: true,
    maxSpreadPct: settings.maxSpreadPct,
    contract: detail.words,
  });
  const limit = quote ? midLimit(quote) : undefined;
  // N479: the quote is stored whether the order goes or is refused on it.
  if (quote) detail.quote = quoteRecord(quote, now);
  if (problem || !quote || !limit || limit.lte(0)) {
    // N506: a quote the app's own budget refused is a deferral, not a missing quote.
    const deferred =
      problem?.code !== 'option_spread_wide' && ctx.quotes.budget?.quoteRefused(symbol);
    const r = deferred
      ? refusal('option_deferred', BUDGET_DEFERRED)
      : problem
        ? refusal(
            problem.code,
            problem.detail.ageSec ?? problem.detail.spreadPct ?? problem.message,
            problem.detail.limitSec ?? problem.detail.limitPct,
          )
        : refusal('option_quote_missing', 'no two-sided quote');
    return refuse(ctx, input, key, contractId, limit ?? ZERO, r, detail);
  }

  // §5.1: contracts, or a premium budget in dollars; always rounded down.
  const multiplier =
    work.instruments.get(contractId)?.multiplier ?? String(OPTIONS_DEFAULTS.standardMultiplier);
  // N648: a single sold block's entry walks from the mid to its floor; a
  // minimum credit above the mid is never sent under, so the order isn't sent.
  if (entry && input.walk && order.side === 'sell_short') {
    const w = OPTIONS_DEFAULTS.setWalk;
    const f = soldLegFloor({ minCredit: input.walk.minCredit, bid: quote.bid, multiplier });
    detail.walk = {
      from: limit.toString(),
      floor: f.floor.toString(),
      basis: f.basis,
      ...(input.walk.minCredit !== undefined ? { minCredit: input.walk.minCredit } : {}),
      steps: w.steps,
      stepSec: w.stepSec,
      floorSec: w.floorSec,
    };
    if (f.basis === 'min_credit' && limit.lt(f.floor))
      return refuse(
        ctx,
        input,
        key,
        contractId,
        limit,
        // N805 (D4): the block's own minimum credit, recorded and retried, never counted.
        refusal(
          'option_min_credit',
          `${detail.words} wasn't sold because its mid was $${limit.toFixed(2)}; the block's minimum credit is $${new Decimal(input.walk.minCredit ?? '0').toFixed(2)} a contract ($${f.floor.toFixed(2)} a share)`,
        ),
        detail,
      );
  }
  const sized = sizeOrder({
    order: { side: order.side, quantity: { ...order.quantity, rounding: 'down' } },
    referencePrice: limit,
    equity: input.equity,
    position: entry ? (c.positions.get(contractId) ?? ZERO) : held,
    lotSize: new Decimal(1),
    multiplier,
  });
  if (!sized.ok) return skip(plan, leg);
  // Phase O3: a call or put sold alone. A covered call adds nothing to what its
  // shares count; a cash-secured put counts the strike less the premium, and
  // the cash an assignment needs (strike × 100) is checked as buying power.
  let sold: { atRisk: Decimal; buyingPower: Decimal } | undefined;
  const contract = work.instruments.get(contractId)?.option;
  if (entry && order.side === 'sell_short' && contract) {
    const r = soldOptionRisk({
      right: contract.right,
      strike: contract.strike,
      contracts: sized.quantity,
      limit,
      sharesHeld: c.positions.get(order.instrumentId) ?? ZERO,
      multiplier,
    });
    if (!r.ok)
      return refuse(
        ctx,
        input,
        key,
        contractId,
        limit,
        refusal(
          'option_contract',
          `${detail.words} was not sold: the cycle holds ${r.held} shares and ${r.needed} are needed to cover it`,
        ),
        detail,
      );
    sold = { atRisk: r.atRisk, buyingPower: r.buyingPower };
    detail.sold = {
      kind: contract.right === 'call' ? 'covered_call' : 'cash_secured_put',
      maxLoss: r.atRisk.toFixed(2),
      buyingPower: r.buyingPower.toFixed(2),
    };
  }
  // §8.1: a long option's exposure is the premium paid: limit × 100 × contracts.
  const risk = checkPreTradeRisk({
    risk: def.risk,
    closing: sized.closing,
    quantity: sized.quantity,
    referencePrice: limit,
    limitPrice: limit,
    multiplier,
    activeOrders: input.activeOrders,
    grossExposure: input.gross,
    equity: input.equity,
    dailyLossHit: input.dailyLossHit,
    drawdownHit: input.drawdownHit,
    openPositions: [...work.book.positions.values()].filter((q) => !q.isZero()).length,
    instrumentHeld: !(work.book.positions.get(contractId) ?? ZERO).isZero(),
    account: sized.closing ? undefined : await input.account?.(),
    ...(sold ? { combo: sold } : {}),
  });
  Object.assign(
    detail,
    await orderTimeSnapshot(ctx, order.instrumentId, { entry, quote: input.underlying }),
  );
  const recorded = await recordOrderIntent(tx, work.userId, {
    runtimeId: work.id,
    strategyId: work.strategyId,
    versionId: work.versionId,
    cycleId: c.id,
    phase: leg.phase,
    plannedOrderId: order.id,
    attempt: leg.attempt,
    legLabel: order.legLabel,
    triggerEventId: input.triggerEventId,
    scheduledActionId: undefined,
    eligibleAt: new Date(Math.max(leg.dueAt, 0) || now.getTime()).toISOString(),
    accountId: work.accountId,
    instrumentId: contractId,
    side: order.side,
    direction: sized.direction,
    quantity: sized.quantity.toString(),
    orderType: 'limit',
    limitPrice: limit.toString(),
    stopPrice: undefined,
    timeInForce: order.timeInForce,
    extendedHours: false,
    referencePrice: limit.toString(),
    risk,
    idempotencyKey: key,
    source: 'strategy',
    optionDetail: detail,
  });
  if (!recorded.created || recorded.state !== 'ready') return false;
  if (!sized.closing)
    input.onOpeningRecorded?.(
      sold ? sold.atRisk : sized.quantity.times(effectivePrice(limit, multiplier)),
    );
  const sent = await ctx.submit(recorded.intentId, {
    clientOrderId: key,
    accountId: work.accountId,
    instrumentId: contractId,
    symbol,
    direction: sized.direction,
    short: false,
    quantity: sized.quantity.toString(),
    orderType: 'limit',
    limitPrice: limit.toString(),
    timeInForce: order.timeInForce,
    extendedHours: false,
    assetClass: 'option',
    positionIntent: positionIntentFor(order.side),
  });
  if (sent) state.orders = { ...state.orders, [recorded.intentId]: { sentAt: now.getTime() } };
  return sent;
}

/**
 * N506 to N510 (ADR 0145): a decision outcome with no order of its own (a
 * budget deferral, a no-pick, a sit-out day) is written as a refused row on
 * the underlying, in the same list as order refusals, so no decision ends
 * without a record. Its words say what happened.
 */
export async function recordDecisionOutcome(
  ctx: OptionPassContext,
  input: {
    cycle: ActiveCycle;
    order: PlannedOrder;
    attempt: number;
    code: RiskCheckResult['code'] & string;
    message: string;
    underlyingSymbol: string;
  },
): Promise<void> {
  const { order, cycle: c, attempt } = input;
  const key = idempotencyKey({
    runtimeId: ctx.work.id,
    cycleId: c.id,
    phase: 'entry',
    legId: order.id,
    attempt,
  });
  await refuse(
    ctx,
    {
      cycle: c,
      plan: undefined as never,
      leg: {
        key: `entry:${order.id}:${attempt}`,
        legId: order.id,
        phase: 'entry',
        attempt,
        dueAt: ctx.now.getTime(),
        reference: { kind: 'trigger', phase: 'entry' },
      },
      order: { ...order, quantity: { type: 'units', value: '1', rounding: 'down' } },
      definition: ctx.work.definition,
      underlying: undefined,
      equity: ZERO,
      gross: ZERO,
      dailyLossHit: false,
      drawdownHit: false,
      activeOrders: 0,
      triggerEventId: undefined,
    },
    key,
    order.instrumentId,
    ZERO,
    refusal(input.code, input.message),
    { underlying: input.underlyingSymbol, contract: '', words: input.message },
  );
}

async function resolveFor(ctx: OptionPassContext, input: OptionLegInput, underlyingSymbol: string) {
  const spec = input.order.option;
  const price = input.underlying?.last;
  if (!spec || !price)
    return {
      ok: false as const,
      code: 'no_price' as const,
      message: `No contract was picked because ${underlyingSymbol} had no price`,
    };
  return resolveSpec(ctx, spec, { id: input.order.instrumentId, symbol: underlyingSymbol }, price);
}

/**
 * Resolves one options leg's contract from today's list (§6): on a combo's
 * shared expiry when `expiry` is given, and with the delta rule's Greeks
 * (the broker's, else the app's own from each candidate's quote) when the
 * strike rule asks for a delta (Phase O2).
 */
export async function resolveSpec(
  ctx: OptionPassContext,
  spec: NonNullable<PlannedOrder['option']>,
  underlying: { id: string; symbol: string },
  price: Decimal,
  expiry?: string,
  /** The Wheel's cost floor (N404): the call's strike is never below it. */
  strikeFloor?: Decimal,
  /** Contracts other legs of the same order already use (N478): never a stand-in. */
  exclude?: ReadonlySet<string>,
  /**
   * N509: the decision's earlier read was already wide across the whole band, so a
   * band-wide target expiry may step to a later one (never with `expiry` forced).
   */
  opts?: {
    stepExpiry?: boolean | undefined;
    /**
     * N507: a sold set's protective wing keeps the rule's strike: its own spread
     * no longer judges it (the set's net does), so no nearby strike stands in.
     */
    keepPick?: boolean | undefined;
  },
) {
  const today = nyDate(ctx.now);
  const list = await contractListFor(ctx, underlying, listWindow(spec, price, today));
  const contracts = list?.contracts ?? [];
  const greeks =
    spec.strikeRule.type === 'delta'
      ? await deltasFor(ctx, spec, contracts, today, price, expiry)
      : undefined;
  const r = resolveContract({
    spec,
    underlying: underlying.symbol,
    underlyingPrice: price,
    decisionDate: today,
    list: contracts,
    expiry,
    deltaOf: greeks ? (c) => greeks.get(c.symbol)?.delta : undefined,
    strikeFloor,
  });
  if (!r.ok || !list)
    return r.ok
      ? {
          ok: false as const,
          code: 'no_list' as const,
          message: `No contract list for ${underlying.symbol}`,
        }
      : r;
  // N478: a pick whose quote fails the gate gives way to a nearby strike that passes.
  const open = regularSessionOpenAt(ctx.now.getTime());
  const band =
    open && !opts?.keepPick
      ? await liquidStandIn(ctx, underlying.symbol, r.contract, contracts, {
          decisionDate: today,
          strikeFloor,
          exclude,
        })
      : undefined;
  let liquid = band?.chosen;
  let bandWide = band?.bandWide ?? false;
  let expiryStep: { fromExpiry: string; toExpiry: string; why: string } | undefined;
  // N509: a target expiry wide across its band on the second read steps to a later one.
  if (open && bandWide && opts?.stepExpiry && expiry === undefined) {
    const from = r.contract.expiry;
    for (const step of steppedExpiries(spec, contracts, today, from)) {
      const r2 = resolveContract({
        spec,
        underlying: underlying.symbol,
        underlyingPrice: price,
        decisionDate: today,
        list: contracts,
        expiry: step.expiry,
        deltaOf: greeks ? (c) => greeks.get(c.symbol)?.delta : undefined,
        strikeFloor,
      });
      if (!r2.ok) continue;
      const band2 = await liquidStandIn(ctx, underlying.symbol, r2.contract, contracts, {
        decisionDate: today,
        strikeFloor,
        exclude,
      });
      if (band2.bandWide || (!band2.passed && !band2.chosen)) continue;
      const words = expiryWords;
      expiryStep = {
        fromExpiry: from,
        toExpiry: step.expiry,
        why:
          `Every strike near the target on ${words(from)} was too wide or its quote too old on two reads 30 minutes apart, ` +
          `so the ${step.monthly ? 'monthly ' : ''}expiry ${words(step.expiry)} (${step.dte} days) was used`,
      };
      ctx.logger.info(
        { underlying: underlying.symbol, from, to: step.expiry },
        'options expiry stepped for a tradeable one',
      );
      r.contract = r2.contract;
      r.dte = r2.dte;
      liquid = band2.chosen;
      bandWide = false;
      break;
    }
  }
  // N931: a nearer expiry the rule passed over for having no open interest yet.
  const skippedExpiry = r.skipped?.[0];
  if (skippedExpiry !== undefined) {
    const skipWhy = `${expiryWords(skippedExpiry)} was skipped: no contract on it had open interest yet (a new listing)`;
    expiryStep = expiryStep
      ? { ...expiryStep, why: `${skipWhy}. ${expiryStep.why}` }
      : { fromExpiry: skippedExpiry, toExpiry: r.contract.expiry, why: skipWhy };
  }
  if (liquid) r.contract = liquid.contract;
  const g = greeks?.get(r.contract.symbol);
  return {
    ...r,
    ...(liquid ? { swap: liquid.swap } : {}),
    ...(bandWide ? { bandWide: true as const } : {}),
    ...(expiryStep ? { expiryStep } : {}),
    listVersion: list.version,
    words: contractInWords({
      underlying: underlying.symbol,
      strike: r.contract.strike,
      right: r.contract.right,
      expiry: r.contract.expiry,
    }),
    ...(g ? { greeks: { source: g.source, delta: g.delta.toFixed(4) } } : {}),
  };
}

/** Contracts' quotes asked now, in one request where the source can. */
async function quotesNow(
  ctx: Pick<OptionPassContext, 'quotes'>,
  symbols: readonly string[],
): Promise<Map<string, OptionQuote>> {
  if (ctx.quotes.optionQuotes) return ctx.quotes.optionQuotes(symbols);
  const out = new Map<string, OptionQuote>();
  for (const s of symbols) {
    const q = await ctx.quotes.optionQuote(s);
    if (q) out.set(s, q);
  }
  return out;
}

/**
 * N478: when the rule's pick fails the §8.2 quote gate, the nearest listed
 * strikes beside it (up to STRIKE_BAND each side) are quoted and the best one
 * that passes stands in; undefined keeps the pick (it passed, or nothing
 * nearby did, and the gate refuses it as before).
 */
async function liquidStandIn(
  ctx: OptionPassContext,
  underlying: string,
  picked: ContractListEntry,
  list: readonly ContractListEntry[],
  opts: {
    decisionDate: string;
    strikeFloor?: Decimal | undefined;
    exclude?: ReadonlySet<string> | undefined;
  },
): Promise<{ chosen?: ReturnType<typeof chooseLiquidStrike>; bandWide: boolean; passed: boolean }> {
  const maxSpreadPct = optionsSettings().maxSpreadPct;
  const own = await ctx.quotes.optionQuote(picked.symbol);
  const problem = optionQuoteProblem({
    quote: own,
    now: ctx.now,
    marketOpen: true,
    maxSpreadPct,
    contract: picked.symbol,
  });
  if (!problem) return { bandWide: false, passed: true };
  const candidates = nearbyStrikes(list, picked, opts);
  const quotes =
    candidates.length === 0
      ? new Map<string, OptionQuote>()
      : await quotesNow(
          ctx,
          candidates.map((c) => c.symbol),
        );
  // N510: the pick and every strike beside it two-sided but wide is a structural read.
  const bandWide = bandAllWide({ picked, candidates, quotes, own, now: ctx.now, maxSpreadPct });
  if (candidates.length === 0) return { bandWide, passed: false };
  const failure =
    problem.code === 'option_spread_wide'
      ? `its spread was ${shownPct(problem.detail.spreadPct)}% of the mid, the limit is ${shownPct(problem.detail.limitPct)}%`
      : problem.code === 'option_quote_stale'
        ? `its quote was ${problem.detail.ageSec} seconds old`
        : 'it had no two-sided quote';
  const chosen = chooseLiquidStrike({
    underlying,
    picked,
    candidates,
    quotes,
    now: ctx.now,
    maxSpreadPct,
    failure,
  });
  if (chosen)
    ctx.logger.info(
      { underlying, target: picked.symbol, chosen: chosen.contract.symbol, why: chosen.swap.why },
      'options strike swapped for a liquid one nearby',
    );
  return { chosen, bandWide: chosen ? false : bandWide, passed: false };
}

/**
 * The delta rule's Greeks for the candidates on the expiry the rule picks:
 * the broker's own delta where its snapshot has one; otherwise the app's,
 * from the contract's quote mid (implied volatility, then Black-Scholes).
 */
async function deltasFor(
  ctx: OptionPassContext,
  spec: NonNullable<PlannedOrder['option']>,
  list: readonly ContractListEntry[],
  today: string,
  price: Decimal,
  forced?: string,
): Promise<Map<string, { delta: number; source: 'broker' | 'app' }>> {
  const out = new Map<string, { delta: number; source: 'broker' | 'app' }>();
  const usable = usableContracts(list, spec.right, today);
  const chosen = chooseExpiry(spec, usable, today, forced);
  if (!chosen) return out;
  const candidates = usable.filter((c) => c.expiry === chosen.expiry);
  const symbols = candidates.map((c) => c.symbol);
  const unavailable = (e: unknown) =>
    e instanceof BrokerRejectedError ||
    e instanceof BrokerUnavailableError ||
    (e instanceof Error && e.name === 'AlpacaOptionsBudgetError');
  if (ctx.broker.optionDeltas && symbols.length > 0) {
    try {
      const d = await ctx.broker.optionDeltas(ctx.work.accountId, symbols);
      for (const [symbol, delta] of d) out.set(symbol, { delta, source: 'broker' });
    } catch (e) {
      if (!unavailable(e)) throw e;
      ctx.logger.warn({ err: e }, 'options Greeks not read; the app computes delta');
    }
  }
  const missing = candidates.filter((c) => !out.has(c.symbol));
  if (missing.length === 0 || !ctx.broker.optionQuotes) return out;
  let quotes: Map<string, OptionQuote>;
  try {
    quotes = await ctx.broker.optionQuotes(
      ctx.work.accountId,
      missing.map((c) => c.symbol),
    );
  } catch (e) {
    if (!unavailable(e)) throw e;
    // N506: with neither delta source, a budget refusal defers the decision.
    if (isBudgetRefusal(e) && out.size === 0) ctx.quotes.budget?.note(`greeks:${spec.right}`);
    return out;
  }
  for (const c of missing) {
    const q = quotes.get(c.symbol);
    const mid = q ? quoteMid(q) : undefined;
    if (!mid) continue;
    const delta = appDelta({
      right: c.right,
      strike: c.strike,
      expiry: c.expiry,
      decisionDate: today,
      price: mid,
      underlyingPrice: price,
    });
    if (delta !== undefined) out.set(c.symbol, { delta, source: 'app' });
  }
  return out;
}

/** Records an options order refused before it was sent, with its reason in words (§9). */
async function refuse(
  ctx: OptionPassContext,
  input: OptionLegInput,
  key: string,
  instrumentId: string,
  price: Decimal,
  risk: RiskCheckResult,
  detail?: OptionOrderDetail,
): Promise<false> {
  const { order, leg, cycle: c } = input;
  const quantity = order.quantity.type === 'units' ? order.quantity.value : '1';
  await recordOrderIntent(ctx.tx, ctx.work.userId, {
    runtimeId: ctx.work.id,
    strategyId: ctx.work.strategyId,
    versionId: ctx.work.versionId,
    cycleId: c.id,
    phase: leg.phase,
    plannedOrderId: order.id,
    attempt: leg.attempt,
    legLabel: order.legLabel,
    triggerEventId: input.triggerEventId,
    scheduledActionId: undefined,
    eligibleAt: ctx.now.toISOString(),
    accountId: ctx.work.accountId,
    instrumentId,
    side: order.side,
    direction: order.side === 'buy' ? 'buy' : 'sell',
    quantity,
    orderType: 'limit',
    limitPrice: price.gt(0) ? price.toString() : undefined,
    stopPrice: undefined,
    timeInForce: order.timeInForce,
    extendedHours: false,
    referencePrice: price.toString(),
    risk,
    idempotencyKey: key,
    source: 'strategy',
    ...(detail ? { optionDetail: detail } : {}),
  });
  return false;
}

// ---------------------------------------------------------------------------
// §§7.1, 7.4 One re-price, then cancel
// ---------------------------------------------------------------------------

/**
 * Each pass: a working options order not filled `legTimeoutSec` (120 s) after
 * it was sent is re-priced once, from a fresh quote, a third of the way to the
 * touch; still not filled 120 s after that, it is canceled. Lifecycle closes
 * (expiry day) move to the touch on their own schedule and are left alone.
 */
export async function manageOptionOrders(ctx: OptionPassContext): Promise<void> {
  const { work, now, tx } = ctx;
  const state = optionsState(work);
  const timeout = OPTIONS_DEFAULTS.legTimeoutSec * 1000;
  const t = now.getTime();
  const live = new Set<string>();
  for (const o of work.working) {
    const detail = o.intent.optionDetail as OptionOrderDetail | null;
    if (!detail) continue;
    live.add(o.intent.id);
    // A combo's legs are re-priced and canceled together (combos.ts).
    if (o.intent.orderGroupId) continue;
    if (o.cancelRequested || !o.brokerOrderId) continue;
    if (o.state !== 'submitted' && o.state !== 'acknowledged' && o.state !== 'partially_filled')
      continue;
    const rec = state.orders?.[o.intent.id] ?? { sentAt: t };
    state.orders = { ...state.orders, [o.intent.id]: rec };
    if (!regularSessionOpenAt(t)) continue;
    if (detail.lifecycle) {
      // §8.3: an expiry-day close is never canceled; from 15:20 it moves to the touch once.
      const ref = work.instruments.get(o.intent.instrumentId)?.option;
      if (rec.repricedAt !== undefined || !ref || expiryStage(ref.expiry, now) !== 'touch')
        continue;
      const fetched = await ctx.quotes.optionQuote(o.symbol);
      const quote = closeQuoteOk(fetched, now) ? fetched : undefined;
      const touch = quote ? touchLimit(quote, o.intent.direction as 'buy' | 'sell') : undefined;
      if (!quote || !touch || !ctx.broker.replaceOrder) continue;
      await replaceAt(ctx, o, touch, quote, rec);
      continue;
    }
    // N648: a single sold block's entry walks to its floor instead (as a sold set does, N574).
    if (detail.walk && o.intent.phase === 'entry') {
      await walkOrder(ctx, o, detail.walk, rec);
      continue;
    }
    if (rec.repricedAt === undefined) {
      if (t - rec.sentAt < timeout) continue;
      const quote = await ctx.quotes.optionQuote(o.symbol);
      const problem = optionQuoteProblem({
        quote,
        now,
        marketOpen: true,
        maxSpreadPct: optionsSettings().maxSpreadPct,
        contract: detail.words,
      });
      const limit = quote ? repriceLimit(quote, o.intent.direction as 'buy' | 'sell') : undefined;
      if (problem || !quote || !limit || !ctx.broker.replaceOrder) {
        // N670: the order was sent; it is the re-price that the gate refused.
        await requestCancel(
          tx,
          o.intent.id,
          'app',
          `not filled ${OPTIONS_DEFAULTS.legTimeoutSec} seconds after it was sent, and not re-priced because ${
            problem?.why ?? 'there was no quote to re-price from'
          }`,
        );
        continue;
      }
      await replaceAt(ctx, o, limit, quote, rec);
    } else if (t - rec.repricedAt >= timeout) {
      await requestCancel(
        tx,
        o.intent.id,
        'app',
        `Canceled: not filled ${OPTIONS_DEFAULTS.legTimeoutSec} seconds after its one re-price`,
      );
    }
  }
  // Orders that ended are forgotten.
  if (state.orders)
    state.orders = Object.fromEntries(Object.entries(state.orders).filter(([id]) => live.has(id)));
}

type WalkRec = { sentAt: number; repricedAt?: number | undefined; walked?: number | undefined };

/**
 * N648: a single sold option block's entry, each pass: 4 equal steps 90 s
 * apart from the mid it was sent at to its floor (the last step is the floor
 * itself, never under it), then canceled once the floor has worked 120 s
 * unfilled: 8 minutes in all, the sold set's walk (N574). A fill, whole or
 * part, stops the steps; the rest is canceled when the step's time is up.
 * Each step is one replace, recorded with its price, step and the contract's
 * quote when the pass's marks didn't just ask for it.
 */
async function walkOrder(
  ctx: OptionPassContext,
  o: RuntimeWork['working'][number],
  walk: NonNullable<OptionOrderDetail['walk']>,
  rec: WalkRec,
): Promise<void> {
  const state = optionsState(ctx.work);
  const t = ctx.now.getTime();
  const taken = rec.walked ?? 0;
  const since = rec.repricedAt ?? rec.sentAt;
  const filledAny = o.state === 'partially_filled';
  if (taken < walk.steps && !filledAny) {
    if (t - since < walk.stepSec * 1000) return;
    const step = taken + 1;
    const limit = walkCredit({ from: walk.from, floor: walk.floor, step, steps: walk.steps });
    const done = { ...rec, repricedAt: t, walked: step };
    const replace = ctx.broker.replaceOrder?.bind(ctx.broker);
    // An order sent at its floor has nowhere to go: the step is only waited out.
    const prev =
      taken === 0
        ? new Decimal(walk.from)
        : walkCredit({ from: walk.from, floor: walk.floor, step: taken, steps: walk.steps });
    if (!replace || !o.brokerOrderId || limit.eq(prev)) {
      state.orders = { ...state.orders, [o.intent.id]: done };
      return;
    }
    const quotes = ctx.quotes.optionQuotes
      ? await ctx.quotes.optionQuotes([o.symbol], { ifDue: true })
      : new Map<string, OptionQuote>();
    const q = quotes.get(o.symbol);
    try {
      const r = await replace(ctx.work.accountId, o.brokerOrderId, {
        limitPrice: limit.toString(),
        clientOrderId: walkClientOrderId(o.intent.idempotencyKey, step),
      });
      await recordReprice(ctx.tx, o.intent.id, {
        brokerOrderId: r.brokerOrderId,
        limitPrice: limit.toString(),
        step,
        steps: walk.steps,
        ...(q ? { quote: quoteRecord(q, ctx.now) } : {}),
      });
    } catch (e) {
      if (e instanceof BrokerUnavailableError) return;
      if (!(e instanceof BrokerRejectedError)) throw e;
      // Filled or ended at the broker meanwhile: the next sync says which.
      ctx.logger.info({ intentId: o.intent.id, step, err: e.message }, 'options walk step refused');
    }
    state.orders = { ...state.orders, [o.intent.id]: done };
    return;
  }
  if (t - since < (taken >= walk.steps ? walk.floorSec : walk.stepSec) * 1000) return;
  const minutes = (walk.steps * walk.stepSec + walk.floorSec) / 60;
  const floor = `$${new Decimal(walk.floor).toFixed(2)}`;
  const basis =
    walk.basis === 'min_credit'
      ? `the block's minimum credit of $${new Decimal(walk.minCredit ?? '0').toFixed(2)} a contract`
      : 'the bid when it was placed';
  await requestCancel(
    ctx.tx,
    o.intent.id,
    'app',
    filledAny
      ? `Canceled the rest: part filled while stepping to its floor, ${floor} (${basis})`
      : `Canceled: not filled at its floor, ${floor} (${basis}), after ${walk.steps} steps over ${minutes} minutes`,
  );
}

const quoteDetail = (q: OptionQuote) => ({ bid: String(q.bid), ask: String(q.ask), at: q.at });

/** A close's quote: two-sided and no older than the 60-second limit; any spread. */
const closeQuoteOk = (q: OptionQuote | undefined, now: Date): q is OptionQuote =>
  optionQuoteProblem({ quote: q, now, marketOpen: true, maxSpreadPct: 100_000, contract: '' }) ===
  null;

/** §8.3 at the touch: sell at the bid, buy at the ask. Undefined without a two-sided quote. */
function touchLimit(q: OptionQuote, dir: 'buy' | 'sell'): Decimal | undefined {
  const bid = new Decimal(q.bid);
  const ask = new Decimal(q.ask);
  if (!bid.gt(0) || !ask.gte(bid)) return undefined;
  return dir === 'buy' ? ask : bid;
}

/** Replaces a working options order's limit at the broker, once, and records it. */
async function replaceAt(
  ctx: OptionPassContext,
  o: RuntimeWork['working'][number],
  limit: Decimal,
  quote: OptionQuote,
  rec: { sentAt: number; repricedAt?: number | undefined },
): Promise<void> {
  const state = optionsState(ctx.work);
  const t = ctx.now.getTime();
  const replace = ctx.broker.replaceOrder?.bind(ctx.broker);
  if (!replace || !o.brokerOrderId) return;
  try {
    const r = await replace(ctx.work.accountId, o.brokerOrderId, {
      limitPrice: limit.toString(),
      clientOrderId: repriceClientOrderId(o.intent.idempotencyKey),
    });
    await recordReprice(ctx.tx, o.intent.id, {
      brokerOrderId: r.brokerOrderId,
      limitPrice: limit.toString(),
      quote: quoteDetail(quote),
    });
    state.orders = { ...state.orders, [o.intent.id]: { ...rec, repricedAt: t } };
  } catch (e) {
    if (e instanceof BrokerUnavailableError) return;
    if (!(e instanceof BrokerRejectedError)) throw e;
    // Filled or ended at the broker meanwhile: the next sync says which.
    ctx.logger.info({ intentId: o.intent.id, err: e.message }, 'options re-price refused');
    state.orders = { ...state.orders, [o.intent.id]: { ...rec, repricedAt: t } };
  }
}

// ---------------------------------------------------------------------------
// §8.3 Closing what a cycle holds, and settling what expired
// ---------------------------------------------------------------------------

const flattenKey = (work: RuntimeWork, c: ActiveCycle, instrumentId: string, attempt: number) =>
  idempotencyKey({
    runtimeId: work.id,
    cycleId: c.id,
    phase: 'flatten',
    legId: `flatten-${instrumentId}`,
    attempt,
  });

/**
 * Which close of a contract this is in the cycle. A close that ended without
 * closing everything (canceled after its one re-price, which on Alpaca paper is
 * common: a limit at the mid often doesn't fill) is followed by a new one on a
 * later pass; while one is working, the same key comes back, so nothing is
 * placed twice (staging check, 2026-11-27).
 */
const flattenAttempt = (c: ActiveCycle, instrumentId: string) =>
  c.legs.filter(
    (l) =>
      l.phase === 'flatten' && l.instrumentId === instrumentId && isTerminalOrderState(l.state),
  ).length + 1;

/**
 * A safety close of a held contract (session end, the strategy trailing stop,
 * expiry day): a limit at the mid, or at the touch from 15:20 on expiry day,
 * never at market. Recorded once per cycle and contract, so calling it again
 * each pass only places it if it has not been placed (e.g. no quote yet).
 * Returns the contract's symbol when an order was placed.
 */
export async function placeOptionFlatten(
  ctx: OptionPassContext,
  input: {
    cycle: ActiveCycle;
    instrumentId: string;
    quantity: Decimal;
    closeReason: string;
    /** Phase O2: a combo leg closing on its own after the combo close failed. */
    path?: 'legs_short_first' | undefined;
  },
): Promise<string | undefined> {
  const { work, now, tx } = ctx;
  const { cycle: c, instrumentId, quantity } = input;
  const ref = work.instruments.get(instrumentId);
  if (!ref?.option || quantity.isZero() || !regularSessionOpenAt(now.getTime())) return undefined;
  // §7.4 (Phase O2): a long contract is never sold while the cycle is short an
  // option on the same underlying; the short is bought back first, and the
  // long goes on a later pass. A run holding only long contracts never waits.
  // An options process's units are not a combo: each block's contract stands
  // on its own (cash or shares cover a sold one), so none waits (ADR 0127).
  const underlyingId = ref.option.underlyingId;
  const shortHeld = [...c.positions].some(
    ([id, q]) => q.lt(0) && work.instruments.get(id)?.option?.underlyingId === underlyingId,
  );
  if (quantity.gt(0) && shortHeld && !work.definition.process) {
    const state = optionsState(work);
    if (!state.pendingCloses?.[c.id])
      state.pendingCloses = { ...state.pendingCloses, [c.id]: input.closeReason };
    return undefined;
  }
  const stage = expiryStage(ref.option.expiry, now);
  if (stage === 'expired') return undefined;
  // N667: a close tried and left unfilled 3 times this session waits for the next.
  const may = await closeMayTry(ctx, {
    cycle: c,
    instrumentIds: [instrumentId],
    what: `the ${contractInWords({
      underlying: work.instruments.get(ref.option.underlyingId)?.symbol ?? '',
      strike: ref.option.strike,
      right: ref.option.right,
      expiry: ref.option.expiry,
    })}`,
    closeReason: input.closeReason,
    expiryDay: stage === 'close' || stage === 'touch',
  });
  if (!may) return undefined;
  const fetched = await ctx.quotes.optionQuote(ref.symbol);
  // A safety close goes whatever the spread, but only on a current two-sided quote (§8.2).
  const quote = closeQuoteOk(fetched, now) ? fetched : undefined;
  const direction = quantity.gt(0) ? 'sell' : 'buy';
  const limit = quote
    ? stage === 'touch'
      ? touchLimit(quote, direction)
      : midLimit(quote)
    : undefined;
  if (!quote || !limit || !limit.gt(0)) return undefined;
  const underlying = work.instruments.get(ref.option.underlyingId)?.symbol ?? '';
  const detail: OptionOrderDetail = {
    underlying,
    contract: ref.symbol,
    words: contractInWords({
      underlying,
      strike: ref.option.strike,
      right: ref.option.right,
      expiry: ref.option.expiry,
    }),
    quote: quoteDetail(quote),
    ...(stage === 'close' || stage === 'touch' ? { lifecycle: 'Closed before expiry' } : {}),
  };
  if (input.path)
    detail.combo = {
      legs: [`${direction === 'buy' ? 'Buy back' : 'Sell'} ${quantity.abs()} ${detail.words}`],
      netLimit: (direction === 'buy' ? limit : limit.neg()).toString(),
      sets: quantity.abs().toString(),
      path: input.path,
    };
  const attempt = flattenAttempt(c, instrumentId);
  const key = flattenKey(work, c, instrumentId, attempt);
  const risk = checkPreTradeRisk({
    risk: {},
    closing: true,
    quantity: quantity.abs(),
    referencePrice: limit,
    activeOrders: 0,
    grossExposure: ZERO,
    equity: ZERO,
    dailyLossHit: false,
    drawdownHit: false,
    openPositions: 0,
    instrumentHeld: true,
  });
  Object.assign(detail, await orderTimeSnapshot(ctx, ref.option.underlyingId, { entry: false }));
  const recorded = await recordOrderIntent(tx, work.userId, {
    runtimeId: work.id,
    strategyId: work.strategyId,
    versionId: work.versionId,
    cycleId: c.id,
    phase: 'flatten' as PhaseName,
    plannedOrderId: undefined,
    attempt,
    legLabel: `Close ${detail.words}`.slice(0, 120),
    triggerEventId: undefined,
    scheduledActionId: undefined,
    eligibleAt: now.toISOString(),
    accountId: work.accountId,
    instrumentId,
    side: quantity.gt(0) ? 'sell' : 'buy_to_cover',
    direction,
    quantity: quantity.abs().toString(),
    orderType: 'limit',
    limitPrice: limit.toString(),
    stopPrice: undefined,
    timeInForce: 'day',
    extendedHours: false,
    referencePrice: limit.toString(),
    risk,
    idempotencyKey: key,
    source: 'system',
    closeReason: input.closeReason,
    optionDetail: detail,
  });
  if (!recorded.created || recorded.state !== 'ready') return undefined;
  const sent = await ctx.submit(recorded.intentId, {
    clientOrderId: key,
    accountId: work.accountId,
    instrumentId,
    symbol: ref.symbol,
    direction,
    short: false,
    quantity: quantity.abs().toString(),
    orderType: 'limit',
    limitPrice: limit.toString(),
    timeInForce: 'day',
    extendedHours: false,
    assetClass: 'option',
    positionIntent: direction === 'sell' ? 'sell_to_close' : 'buy_to_close',
  });
  const state = optionsState(work);
  if (sent) {
    // A close placed at the touch has already had its one move.
    const t = now.getTime();
    state.orders = {
      ...state.orders,
      [recorded.intentId]: { sentAt: t, ...(stage === 'touch' ? { repricedAt: t } : {}) },
    };
  }
  return ref.symbol;
}

/** Whether the broker still holds a contract (by the app's instrument id or its symbol). */
const brokerHolds = (held: readonly BrokerPosition[], id: string, symbol: string) =>
  held.some(
    (p) => (p.instrumentId === id || p.instrumentId.endsWith(`:${symbol}`)) && p.quantity !== '0',
  );

/**
 * §8.3 After expiry: a long contract the run still holds that the broker no
 * longer holds, and that was out of the money on the underlying's last price
 * the run saw on its expiry day, expired worthless. It is settled at 0, so the
 * premium paid is the loss, with "Expired worthless" as the exit reason.
 *
 * Anything else is left for reconciliation, which pauses what trades it: a
 * contract that was in the money was exercised and shares may have arrived
 * (Phase O2 builds that flow), and one with no price seen cannot be judged.
 * Runs before reconciliation each pass; returns how many were settled.
 */
export async function settleExpiredOptions(
  tx: Transaction,
  ctx: Pick<OptionPassContext, 'work' | 'broker' | 'now' | 'logger'>,
): Promise<number> {
  const { work, now } = ctx;
  const due: { c: ActiveCycle; id: string; quantity: Decimal }[] = [];
  for (const c of work.cycles)
    for (const [id, q] of c.positions) {
      const ref = work.instruments.get(id);
      // A Wheel holds its short legs to expiry (N405), so they can expire too.
      const held = q.gt(0) || (q.lt(0) && work.definition.process !== undefined);
      if (held && ref?.option && expiryStage(ref.option.expiry, now) === 'expired')
        due.push({ c, id, quantity: q });
    }
  if (due.length === 0) return 0;
  let held: BrokerPosition[];
  try {
    held = await ctx.broker.positions(work.accountId);
  } catch (e) {
    if (e instanceof BrokerUnavailableError) return 0;
    throw e;
  }
  const marks = work.state.options?.expiryMarks ?? {};
  let settled = 0;
  for (const { c, id, quantity } of due) {
    const ref = work.instruments.get(id);
    const option = ref?.option;
    if (!ref || !option) continue;
    if (brokerHolds(held, id, ref.symbol)) continue;
    const mark = marks[id];
    const outOfTheMoney =
      mark !== undefined &&
      (option.right === 'call'
        ? new Decimal(mark).lte(option.strike)
        : new Decimal(mark).gte(option.strike));
    if (!outOfTheMoney) {
      ctx.logger.warn(
        { runtimeId: work.id, contract: ref.symbol, mark },
        'expired option gone from the broker and not known to be worthless: left to reconciliation',
      );
      continue;
    }
    const attempt = flattenAttempt(c, id);
    const key = flattenKey(work, c, id, attempt);
    const underlying = work.instruments.get(option.underlyingId)?.symbol ?? '';
    const words = contractInWords({
      underlying,
      strike: option.strike,
      right: option.right,
      expiry: option.expiry,
    });
    const recorded = await recordOrderIntent(tx, work.userId, {
      runtimeId: work.id,
      strategyId: work.strategyId,
      versionId: work.versionId,
      cycleId: c.id,
      phase: 'flatten' as PhaseName,
      plannedOrderId: undefined,
      attempt,
      legLabel: `Expired ${words}`.slice(0, 120),
      triggerEventId: undefined,
      scheduledActionId: undefined,
      eligibleAt: now.toISOString(),
      accountId: work.accountId,
      instrumentId: id,
      side: quantity.gt(0) ? 'sell' : 'buy_to_cover',
      direction: quantity.gt(0) ? 'sell' : 'buy',
      quantity: quantity.abs().toString(),
      orderType: 'market',
      limitPrice: undefined,
      stopPrice: undefined,
      timeInForce: 'day',
      extendedHours: false,
      referencePrice: '0',
      risk: { ok: true, checks: [] },
      idempotencyKey: `${key}:expiry`,
      source: 'system',
      closeReason: safetyCloseReason({ kind: 'expired_worthless' }),
      optionDetail: {
        underlying,
        contract: ref.symbol,
        words,
        lifecycle: 'Expired worthless',
      },
    });
    if (!recorded.created) continue;
    // Never sent: the broker already removed the contract. The app records the
    // settlement as the broker's outcome would read, a fill of the whole at 0.
    const at = now.toISOString();
    await markOrderSubmitted(tx, recorded.intentId, `expiry:${recorded.intentId}`);
    await applyBrokerUpdates(
      tx,
      recorded.intentId,
      [
        {
          eventId: `expiry:${recorded.intentId}:accepted`,
          kind: 'accepted',
          rawStatus: 'expired',
          at,
        },
        {
          eventId: `expiry:${recorded.intentId}:settled`,
          kind: 'fill',
          rawStatus: 'expired',
          at,
          fill: { quantity: quantity.abs().toString(), price: '0', fee: '0', kind: 'expiry' },
        },
      ],
      'reconciliation',
    );
    settled += 1;
    // A Wheel's one cycle lasts the life of the run (G1): the sale ends, not the cycle.
    if (work.definition.process) continue;
    await saveCycle(tx, c.id, {
      ...c.cycle,
      status: c.cycle.status === 'open' ? 'exit_working' : c.cycle.status,
      exitTriggeredAt: c.cycle.exitTriggeredAt ?? now.getTime(),
      exitReason: 'expired_worthless',
      flattened: true,
    });
  }
  return settled;
}
