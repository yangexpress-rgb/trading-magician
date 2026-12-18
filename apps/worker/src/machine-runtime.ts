import { twoDecimalsPlain } from '@tm/domain';
import {
  COMPLETION_DAYS,
  loadData,
  machineConditionChecks,
  MarketView,
  paperEvaluationInputs,
  planMachineSeries,
  seriesKey,
  watchOnlyInstruments,
  type LoadedData,
} from '@tm/backtest';
import {
  evaluateRules,
  accountExposureBook,
  noteStrategyLossStop,
  idempotencyKey,
  insertCycle,
  insertTransition,
  notify,
  recordAudit,
  recordCloseDecisions,
  recordOrderIntent,
  requestCancel,
  saveCycle,
  saveRuntimeState,
  updateTransition,
  type MachineActiveTransition,
  type CloseProvenance,
  type MachineCloseDecision,
  type MachineRunState,
  type TransitionEntered,
  type RuntimeWork,
  type Transaction,
  type TransitionOutcome,
} from '@tm/db';
import {
  activeFromFor,
  legTimeoutMs,
  legTimeoutStart,
  unsentExpired,
  marketSessionOver,
  NOT_FILLED_BY_CLOSE_REASON,
  NOT_SENT_REASON,
  checkPreTradeRisk,
  decideDay,
  fallbackStateId,
  holdsForOpenCollar,
  machineInstruments,
  machineRiskProfile,
  machineSeries,
  machineView,
  newCycleState,
  isTradingDay,
  nextTradingDay,
  nyDate,
  planRebalance,
  regularSessionOpenAt,
  rowTruth,
  tradingDaysBetween,
  walkMachineConditions,
  type BrokerAdapter,
  type HistoricalDataProvider,
  type LiveQuoteProvider,
  type MachineDefinition,
  type MachineRow,
  type Quote,
  type RebalancePlan,
  type SeriesResolver,
} from '@tm/domain';
import { ALPACA_DATA_FEED } from '@tm/alpaca';
import Decimal from 'decimal.js';
import { equityLimits } from './equity-limits';
import { effectivePriceAgeSec } from './feed-watch';
import type { BarFeed } from './routed-history';
import type { RuntimeCaches } from './runtime';
import { decisionCloseOf } from './decision-close';

/**
 * A state-machine run on paper (state-machine brief v1.4 §2–§2.4, §2.8,
 * §2.9; ADR 0124 P3a). Each pass:
 *
 * 1. decides every daily close not yet decided, with the evaluator the back
 *    test uses. The first pass of a run decides every loaded bar from the
 *    first: that is the Start replay, and it places no orders;
 * 2. until the person confirms Start, keeps what Start would do (the replayed
 *    state and its rebalance at the latest prices) for the run view;
 * 3. once confirmed, moves holdings to the state's target: one transition at a
 *    time, sells first, buys sized from the cash they leave, with the 0.5% and
 *    5% bands; an unfinished transition gets a new round at each close for up
 *    to 5 trading days, then is stuck; a newer one supersedes it.
 */

/** The replay at Start reads from here: every bar the feed has (§2.9). */
export const MACHINE_REPLAY_FROM = '1990-01-02';
/** Closes the shared bar cache can catch up on; a longer gap reads the feed. */
const CACHE_CATCH_UP_DAYS = 2;

export interface MachinePassContext {
  work: RuntimeWork;
  quotes: LiveQuoteProvider;
  history: HistoricalDataProvider;
  now: Date;
  logger: { info: (o: object, m: string) => void; warn: (o: object, m: string) => void };
  health: { feedLive?: boolean | undefined };
  caches?: RuntimeCaches | undefined;
  scope: string;
  /** Which feed gives an instrument's bars, for each close reading's source line (N652). */
  feedOf?: ((instrumentId: string, symbol: string) => Promise<BarFeed | undefined>) | undefined;
  /** The usual send path (`submit` in runtime.ts): account check, broker, audit. */
  submit: (
    tx: Transaction,
    intentId: string,
    request: Parameters<BrokerAdapter['submitOrder']>[0],
  ) => Promise<boolean>;
}

const ZERO = new Decimal(0);

/** No bars: the decision close is read from the feed. */
const EMPTY_VIEW: SeriesResolver = { value: () => undefined, isStale: () => false };

export async function planMachinePass(tx: Transaction, ctx: MachinePassContext): Promise<void> {
  const { work, now } = ctx;
  const def = work.machine as MachineDefinition;
  const state = structuredClone(work.state);
  const t = now.getTime();
  const today = nyDate(now);
  const fallback = fallbackStateId(def.machine);
  if (!fallback) throw new Error('A state machine needs an unconditional last row naming a state');

  // Bars: every series the rows read, from the start of the data (§2.9, §3).
  // The shared cache keeps only the newest bars a pass needs, so the replay at
  // Start and a catch-up after the worker was away read the feed directly.
  const decidedOn = state.machine?.lastDecidedOn;
  const catchUp = !decidedOn || tradingDaysBetween(decidedOn, today) > CACHE_CATCH_UP_DAYS;
  const plans = planMachineSeries(def, {
    ...paperEvaluationInputs(today),
    ...(catchUp ? { from: decidedOn ?? MACHINE_REPLAY_FROM } : {}),
  });
  const data: LoadedData =
    ctx.caches && !catchUp
      ? await ctx.caches.bars.load({
          scope: ctx.scope,
          owner: work.id,
          history: ctx.history,
          plans,
          instruments: work.instruments,
          now,
        })
      : await loadData(ctx.history, plans, work.instruments);

  // 1. Decide every close not yet decided.
  const ends = new Set<number>();
  const watchOnly = watchOnlyInstruments(work.instruments);
  const keys = [
    // An index never sets the timeline: FNG's bars end at 18:00, after the close (ADR 0140).
    ...machineSeries(def)
      .filter((e) => !watchOnly.has(e.instrumentId))
      .map(seriesKey),
    ...machineInstruments(def).map((instrumentId) =>
      seriesKey({
        instrumentId,
        interval: '1d',
        adjustment: 'split_and_dividend',
        session: 'regular',
      }),
    ),
  ];
  for (const k of keys)
    for (const b of data.series.get(k) ?? []) {
      const end = Date.parse(b.end);
      if (end <= t) ends.add(end);
    }
  const timeline = [...ends].sort((a, b) => a - b);
  const first = timeline[0];
  if (first === undefined) {
    // No bars yet: nothing to decide, nothing to trade.
    await saveRuntimeState(tx, work.id, state, now);
    return;
  }
  const m: MachineRunState = state.machine ?? {
    start: { stateId: fallback, on: nyDate(new Date(first)) },
    switches: [],
    nextSeq: 1,
  };
  state.machine = m;
  // N671 (ADR 0185): closes that fell inside a person's pause are skipped, not
  // decided late; the run decides again from its first close after the unpause.
  if (state.skipThrough !== undefined) {
    const skip = state.skipThrough;
    const inPause = timeline.filter((end) => end <= skip).at(-1);
    if (inPause !== undefined) {
      const on = nyDate(new Date(inPause));
      if (!m.lastDecidedOn || on > m.lastDecidedOn) m.lastDecidedOn = on;
    }
    if ((timeline.at(-1) ?? 0) > skip) state.skipThrough = undefined;
  }
  state.dropDueLegs = undefined;
  const view = new MarketView(data.series, watchOnly);
  const rows = new Map(def.machine.rows.map((r) => [r.id, r]));
  const decided: {
    on: string;
    rowId: string;
    toStateId: string;
    fromStateId: string;
    why: unknown[];
  }[] = [];
  // N619: each close's decision in full is kept, the newest KEEP_CLOSES of a pass
  // (a pass decides one close a day; the first replays the history).
  const pending = timeline.filter(
    (end) => !m.lastDecidedOn || nyDate(new Date(end)) > m.lastDecidedOn,
  ).length;
  let seen = 0;
  const closes: MachineCloseDecision[] = [];
  for (const end of timeline) {
    const on = nyDate(new Date(end));
    if (m.lastDecidedOn && on <= m.lastDecidedOn) continue;
    view.advance(end);
    const v = machineView(m.start, m.switches, on, tradingDaysBetween);
    const decision = decideDay(def.machine, v, view);
    m.lastDecidedOn = on;
    if (++seen > pending - KEEP_CLOSES)
      closes.push({
        ...closeDecision(def.machine, { on, v, decision }, view, rows),
        provenance: { decidedAt: now.toISOString(), series: barsRead(def, work, data, end) },
      });
    if (decision.kind !== 'switch') continue;
    m.switches.push({ on, fromStateId: v.current, toStateId: decision.toStateId });
    const row = rows.get(decision.rowId);
    const why = whyOf(row, { view: v, resolver: view, rows });
    decided.push({
      on,
      rowId: decision.rowId,
      fromStateId: v.current,
      toStateId: decision.toStateId,
      why,
    });
    // N523: the newest switch keeps its row and checks for the Start record.
    m.entered = {
      on,
      fromStateId: v.current,
      toStateId: decision.toStateId,
      rowId: decision.rowId,
      why,
    };
  }
  if (closes.length > 0) await nameFeeds(closes, work, ctx.feedOf);
  await recordCloseDecisions(tx, work.userId, work.id, closes);
  const current = m.switches.at(-1)?.toStateId ?? m.start.stateId;

  // Marks, equity and the halts (§2.8): paper capital plus what the run's fills made.
  const quoteCache = new Map<string, Quote | undefined>();
  const quoteFor = async (id: string) => {
    if (!quoteCache.has(id)) {
      const ref = work.instruments.get(id);
      quoteCache.set(
        id,
        ref ? await ctx.quotes.latestQuote({ instrumentId: id, symbol: ref.symbol }) : undefined,
      );
    }
    return quoteCache.get(id);
  };
  const marks = new Map<string, Decimal | undefined>();
  for (const id of new Set([...work.book.positions.keys(), ...machineInstruments(def)]))
    marks.set(id, (await quoteFor(id))?.last);
  const limits = equityLimits({
    startingCapital: work.startingCapital,
    cash: work.book.cash,
    positions: work.book.positions,
    marks,
    today,
    day: state.day,
    peakEquity: state.peakEquity,
    dailyLossLimit: def.risk.dailyLossLimit,
    maxDrawdownPct: def.risk.maxDrawdownPct,
  });
  state.day = limits.day;
  state.peakEquity = limits.peakEquity;
  // N608 (inventory 3.8): the run's own loss stop is logged as an incident.
  await noteStrategyLossStop(tx, {
    userId: work.userId,
    runtimeId: work.id,
    strategyId: work.strategyId,
    strategyName: work.strategyName,
    dailyLossHit: limits.dailyLossHit,
    drawdownHit: limits.drawdownHit,
  });
  const cash = new Decimal(work.startingCapital).plus(work.book.cash);
  const holdings = new Map([...work.book.positions].filter(([, q]) => !q.isZero()));
  const price = (id: string) => marks.get(id);
  const lot = (id: string) => new Decimal(work.instruments.get(id)?.lotSize ?? '1');
  const planFor = (stateId: string) => {
    const s = def.machine.states.find((x) => x.id === stateId);
    return s ? planRebalance(s, holdings, cash, price, lot) : undefined;
  };
  const symbol = (id: string) => work.instruments.get(id)?.symbol ?? '?';

  // 2. Before the person confirms Start: what Start would do (§2.9).
  if (!m.confirmedAt) {
    const plan = planFor(current);
    const since = m.switches.at(-1)?.on ?? m.start.on;
    const fresh = !m.proposal || m.proposal.through !== m.lastDecidedOn;
    m.proposal = {
      through: m.lastDecidedOn ?? today,
      stateId: current,
      since,
      switches: m.switches.length,
      legs: (plan?.legs ?? [])
        .filter((l) => !l.quantity.isZero())
        .map((l) => ({
          instrumentId: l.instrumentId,
          symbol: symbol(l.instrumentId),
          side: l.quantity.isNegative() ? ('sell' as const) : ('buy' as const),
          quantity: l.quantity.abs().toString(),
        })),
      equity: (plan?.equity ?? cash).toDecimalPlaces(2).toString(),
    };
    if (fresh)
      await notify(tx, {
        userId: work.userId,
        kind: 'strategy_started',
        title: `${work.strategyName}: replay done, confirm Start`,
        body: `The replay over the loaded history ends in ${stateName(def, current)} (since ${since}). Confirm Start to place its rebalance.`,
        link: `/strategy-lab/${work.strategyId}`,
        resourceType: 'strategy_runtime',
        resourceId: work.id,
        dedupeKey: `machine_replay:${work.id}`,
      });
    await saveRuntimeState(tx, work.id, state, now);
    return;
  }

  const env: OrderEnv = {
    tx,
    ctx,
    def,
    canTrade: work.status === 'running' && !work.halted,
    cycleSeq: work.nextSeq,
    equity: limits.equity,
    gross: limits.gross,
    dailyLossHit: limits.dailyLossHit,
    drawdownHit: limits.drawdownHit,
    quoteFor,
    view,
  };

  // The Start rebalance: once, on the first pass after the confirmation.
  if (!m.startedOn) {
    m.startedOn = m.lastDecidedOn ?? today;
    const plan = planFor(current);
    if (plan && !plan.done) {
      await beginTransition(env, m, {
        kind: 'start',
        on: m.startedOn,
        fromStateId: null,
        toStateId: current,
        rowId: null,
        why: [],
        entered: enteredFor(m, current),
        plan,
      });
    }
  } else {
    // 3. Switches decided since the last pass (normally at most one a day). After
    // a gap only the newest trades; the ones before it are recorded as superseded.
    const fresh = decided.filter((d) => !m.startedOn || d.on > m.startedOn);
    for (const [i, d] of fresh.entries()) {
      const plan = i === fresh.length - 1 ? planFor(d.toStateId) : undefined;
      await beginTransition(env, m, {
        kind: 'switch',
        on: d.on,
        fromStateId: d.fromStateId,
        toStateId: d.toStateId,
        rowId: d.rowId,
        why: d.why,
        plan,
      });
    }
  }

  // 4. Completing the active transition (§2.4).
  if (m.active) await stepActive(env, m, planFor, today);
  await saveRuntimeState(tx, work.id, state, now);
}

interface OrderEnv {
  tx: Transaction;
  ctx: MachinePassContext;
  def: MachineDefinition;
  equity: Decimal;
  gross: Decimal;
  dailyLossHit: boolean;
  drawdownHit: boolean;
  quoteFor: (id: string) => Promise<Quote | undefined>;
  /** Orders go out only while the run is running and not halted; paused runs keep deciding. */
  canTrade: boolean;
  /** The next cycle number of the run (transitions with orders each have a cycle). */
  cycleSeq: number;
  /** The pass's bars, for the decision close an after-bell order records (N754). */
  view?: SeriesResolver | undefined;
}

function stateName(def: MachineDefinition, id: string): string {
  return def.machine.states.find((s) => s.id === id)?.name ?? id;
}

/**
 * How the replay entered the state Start adopts (N523, ADR 0147): the newest
 * switch with its row and checks, or the fallback state when nothing switched.
 * Undefined when the newest switch was decided before entries were kept.
 */
export function enteredFor(m: MachineRunState, current: string): TransitionEntered | undefined {
  const last = m.switches.at(-1);
  if (!last) return { on: m.start.on, fromStateId: null, rowId: null, why: [] };
  const e = m.entered;
  if (!e || e.on !== last.on || e.toStateId !== current) return undefined;
  return { on: e.on, fromStateId: e.fromStateId, rowId: e.rowId, why: e.why };
}

/** Closes a pass keeps in full (N619): the newest, so a worker gap of a week loses none. */
export const KEEP_CLOSES = 10;

/**
 * One close's decision in full (N619): the rows tested from the top, each with
 * its truth and checks, up to the row that decided (all of them when none was
 * true), as `decideDay` tested them.
 */
export function closeDecision(
  machine: MachineDefinition['machine'],
  step: { on: string; v: ReturnType<typeof machineView>; decision: ReturnType<typeof decideDay> },
  resolver: MarketView,
  rows: ReadonlyMap<string, MachineRow>,
): MachineCloseDecision {
  const { on, v, decision } = step;
  const env = { view: v, resolver, rows };
  const tested: MachineCloseDecision['rows'] = [];
  for (const row of machine.rows) {
    const truth = rowTruth(row, env);
    tested.push({ rowId: row.id, truth: truth ?? null, why: whyOf(row, env) });
    if (row.id === decision.rowId) break;
  }
  // N654: a row read by reference ("row 13 is true") below the deciding row
  // was not tested in order; its reading is kept too, so the reference shows
  // its conditions and values.
  const kept = new Set(tested.map((r) => r.rowId));
  const queue = [...tested.map((r) => r.rowId)];
  while (queue.length > 0) {
    const row = rows.get(queue.shift() as string);
    if (!row?.condition) continue;
    for (const n of walkMachineConditions(row.condition)) {
      if (n.kind !== 'row_ref' || kept.has(n.rowId)) continue;
      const target = rows.get(n.rowId);
      if (!target) continue;
      kept.add(n.rowId);
      queue.push(n.rowId);
      tested.push({
        rowId: n.rowId,
        truth: rowTruth(target, env) ?? null,
        why: whyOf(target, env),
        ref: true,
      });
    }
  }
  return {
    on,
    fromStateId: v.current,
    stateId: decision.kind === 'switch' ? decision.toStateId : v.current,
    kind: decision.kind,
    ...(decision.kind === 'stay' ? { reason: decision.reason } : {}),
    rowId: decision.rowId ?? null,
    rows: tested,
  };
}

/**
 * Each bar series the rows read and the newest bar of it at a close's end
 * (N652): the bars the reading's values came from. Feeds are named after.
 */
function barsRead(
  def: MachineDefinition,
  work: RuntimeWork,
  data: LoadedData,
  end: number,
): CloseProvenance['series'] {
  const read = new Map(machineSeries(def).map((e) => [seriesKey(e), e]));
  return [...read.entries()].map(([key, e]) => {
    const bar = (data.series.get(key) ?? []).findLast((b) => Date.parse(b.end) <= end);
    return {
      instrumentId: e.instrumentId,
      symbol: work.instruments.get(e.instrumentId)?.symbol ?? '?',
      interval: e.interval,
      adjustment: e.adjustment,
      session: e.session,
      feed: null,
      bar: bar ? { start: bar.start, end: bar.end } : null,
    };
  });
}

/** Names the feed of each series a reading read (N652), as the routes give it now, at decision time. */
async function nameFeeds(
  closes: MachineCloseDecision[],
  work: RuntimeWork,
  feedOf: MachinePassContext['feedOf'],
): Promise<void> {
  if (!feedOf) return;
  const feeds = new Map<string, CloseProvenance['series'][number]['feed']>();
  for (const c of closes)
    for (const s of c.provenance?.series ?? []) {
      if (!feeds.has(s.instrumentId)) {
        const f = await feedOf(s.instrumentId, work.instruments.get(s.instrumentId)?.symbol ?? '');
        feeds.set(
          s.instrumentId,
          f
            ? {
                name: f.name,
                provider: f.provider,
                ...(f.provider === 'alpaca' ? { dataFeed: ALPACA_DATA_FEED } : {}),
              }
            : null,
        );
      }
      s.feed = feeds.get(s.instrumentId) ?? null;
    }
}

function whyOf(
  row: MachineRow | undefined,
  env: Parameters<typeof machineConditionChecks>[1],
): unknown[] {
  return row?.condition ? machineConditionChecks(row.condition, env) : [];
}

/** A new transition (§2.3): supersedes an unfinished one, then plans its first round. */
async function beginTransition(
  env: OrderEnv,
  m: MachineRunState,
  t: {
    kind: 'start' | 'switch';
    on: string;
    fromStateId: string | null;
    toStateId: string;
    rowId: string | null;
    why: unknown[];
    entered?: TransitionEntered | undefined;
    plan: RebalancePlan | undefined;
  },
) {
  const { tx, ctx } = env;
  const { work, now } = ctx;
  if (m.active) await endActive(env, m, 'superseded');
  const seq = m.nextSeq++;
  const base = {
    userId: work.userId,
    runtimeId: work.id,
    seq,
    kind: t.kind,
    decidedOn: t.on,
    fromStateId: t.fromStateId,
    toStateId: t.toStateId,
    rowId: t.rowId,
    why: t.why,
    ...(t.entered ? { entered: t.entered } : {}),
  };
  // Replaced before it could trade: decided during a gap, with a newer switch after it.
  if (!t.plan) {
    await insertTransition(tx, { ...base, outcome: 'superseded' });
    return;
  }
  // Every leg under 5% of equity: the state switches with no orders, done at once (§2.4).
  if (t.kind === 'switch' && (t.plan.underSwitchBand || t.plan.done)) {
    await insertTransition(tx, { ...base, outcome: 'switched_no_orders', completedOn: t.on });
    await announce(
      env,
      seq,
      t,
      'switched with no orders: every holding is within 5% of its target',
    );
    return;
  }
  const cycleId = await insertCycle(tx, {
    userId: work.userId,
    runtimeId: work.id,
    seq: env.cycleSeq++,
    cycle: newCycleState(now.getTime()),
    at: now,
  });
  const transitionId = await insertTransition(tx, { ...base, cycleId, outcome: 'rebalancing' });
  m.active = {
    transitionId,
    seq,
    cycleId,
    toStateId: t.toStateId,
    decidedOn: t.on,
    round: 1,
    roundOn: t.on,
    sellsPlaced: false,
    buysPlaced: false,
  };
  await announce(env, seq, t, 'rebalancing at the next open');
}

async function announce(
  env: OrderEnv,
  seq: number,
  t: { kind: 'start' | 'switch'; on: string; fromStateId: string | null; toStateId: string },
  what: string,
) {
  const { work } = env.ctx;
  const to = stateName(env.def, t.toStateId);
  await notify(env.tx, {
    userId: work.userId,
    kind: 'triggered',
    title:
      t.kind === 'start'
        ? `${work.strategyName}: started in ${to}`
        : `${work.strategyName}: ${stateName(env.def, t.fromStateId ?? '')} → ${to}`,
    body: `Decided at the close of ${t.on}; ${what}.`,
    link: `/strategy-lab/${work.strategyId}`,
    resourceType: 'strategy_runtime',
    resourceId: work.id,
    dedupeKey: `machine_transition:${work.id}:${seq}`,
  });
}

/** Closes the active transition's record and cycle; cancels what it still has working. */
async function endActive(
  env: OrderEnv,
  m: MachineRunState,
  outcome: Extract<TransitionOutcome, 'done' | 'stuck' | 'superseded'>,
  completedOn?: string,
) {
  const a = m.active;
  if (!a) return;
  const { tx, ctx } = env;
  for (const o of ctx.work.working)
    if (o.intent.cycleId === a.cycleId && !o.cancelRequested)
      await requestCancel(tx, o.intent.id, 'app', `Superseded by a newer transition`);
  await updateTransition(tx, a.transitionId, {
    outcome,
    rounds: a.round,
    ...(completedOn ? { completedOn } : {}),
  });
  const cycle = { ...newCycleState(undefined), status: 'closed' as const };
  await saveCycle(tx, a.cycleId, cycle, { closedAt: ctx.now });
  // A stuck rebalance is watched by a configured run rule (inventory 2.7;
  // N613): a stuck move opens it, a later move that finishes or supersedes closes it.
  await evaluateRules(
    tx,
    {
      userId: ctx.work.userId,
      scope: 'run',
      subjectId: ctx.work.id,
      runtimeId: ctx.work.id,
      accountId: ctx.work.accountId,
      label: ctx.work.strategyName,
      link: `/orders?strategy=${ctx.work.strategyId}`,
      // N647: a move that ended (done, stuck or superseded) is no longer unfinished.
      readings: {
        rebalance_stuck: outcome === 'stuck' ? '1' : '0',
        rebalance_unfinished: '0',
      },
      detail:
        outcome === 'stuck'
          ? `The move to ${stateName(env.def, a.toStateId)} did not finish within ${COMPLETION_DAYS} trading days. Holdings stay as they are until the next switch.`
          : undefined,
    },
    'run_machine',
    ctx.now,
  );
  if (outcome === 'stuck') {
    await recordAudit(tx, {
      userId: ctx.work.userId,
      actorType: 'system',
      action: 'runtime.machine_stuck',
      resourceType: 'strategy_runtime',
      resourceId: ctx.work.id,
      context: { transition: a.seq, toStateId: a.toStateId, rounds: a.round },
    });
  }
  m.active = undefined;
}

/**
 * N475, N647: which of a transition's working orders the app cancels now.
 * A market order works the whole session it was sent into: it fills, or
 * Alpaca expires it at the close; one still shown as working 15 minutes after
 * that close is canceled ("Not filled by the close") so the transition can go
 * on. Any other order keeps the leg timeout: the strategy's `legTimeoutSec`
 * from the broker's acceptance (or the send, while no acceptance is known),
 * never from the open. An order never sent is canceled only once the session it
 * waited for has closed ("Not sent before the close").
 */
export function machineLegTimeouts(
  working: readonly Pick<
    RuntimeWork['working'][number],
    'intent' | 'cancelRequested' | 'submittedAt' | 'acknowledgedAt'
  >[],
  execution: Pick<MachineDefinition['execution'], 'legTimeoutSec' | 'marketHoursPolicy'>,
  now: Date,
): { intentId: string; reason: string }[] {
  const out: { intentId: string; reason: string }[] = [];
  const t = now.getTime();
  for (const o of working) {
    if (o.cancelRequested) continue;
    const from = legTimeoutStart(o);
    if (from === undefined) {
      const active = activeFromFor(o.intent.eligibleAt.getTime(), execution.marketHoursPolicy);
      if (active !== undefined && unsentExpired(active, t))
        out.push({ intentId: o.intent.id, reason: NOT_SENT_REASON });
      continue;
    }
    if (o.intent.orderType === 'market') {
      if (marketSessionOver(from, t))
        out.push({ intentId: o.intent.id, reason: NOT_FILLED_BY_CLOSE_REASON });
      continue;
    }
    if (t - from > legTimeoutMs(o.intent.orderType, execution.legTimeoutSec))
      out.push({ intentId: o.intent.id, reason: 'Leg timeout' });
  }
  return out;
}

/**
 * One step of the active transition (§2.3, §2.4): wait while its orders work;
 * after the sells, place the buys from the cash they left; after a round, it is
 * done when every leg is under the band, otherwise a new round starts at the
 * next close, for up to 5 trading days after the transition day.
 */
async function stepActive(
  env: OrderEnv,
  m: MachineRunState,
  planFor: (stateId: string) => RebalancePlan | undefined,
  today: string,
) {
  const a = m.active as MachineActiveTransition;
  const { ctx } = env;
  const working = ctx.work.working.filter((o) => o.intent.cycleId === a.cycleId);
  // A leg working past its timeout is cancelled (`cancel_remaining`), and the round goes on.
  for (const c of machineLegTimeouts(working, env.def.execution, ctx.now)) {
    const o = working.find((w) => w.intent.id === c.intentId);
    const from = o ? legTimeoutStart(o) : undefined;
    // N647: how long the order had worked when the app canceled it.
    ctx.logger.info(
      {
        event: 'machine.order_cancel',
        runtimeId: ctx.work.id,
        intentId: c.intentId,
        orderType: o?.intent.orderType,
        reason: c.reason,
        acknowledgedAt: o?.acknowledgedAt ?? undefined,
        submittedAt: o?.submittedAt ?? undefined,
        workedMs: from === undefined ? undefined : ctx.now.getTime() - from,
      },
      'state machine order canceled by the app',
    );
    await requestCancel(env.tx, c.intentId, 'app', c.reason);
  }
  if (working.length > 0) return;
  const plan = planFor(a.toStateId);
  if (!plan) return;
  if (plan.done) {
    await endActive(env, m, 'done', today);
    return;
  }
  // A paused or halted run keeps its transition and trades again once it runs.
  if (!env.canTrade) return;
  if (!a.sellsPlaced) {
    a.sellsPlaced = true;
    if ((await placeLegs(env, a, plan, 'sells')) > 0) return;
  }
  if (!a.buysPlaced) {
    a.buysPlaced = true;
    if ((await placeLegs(env, a, plan, 'buys')) > 0) return;
  }
  // The round is over and the transition is not done: a new round at a later close.
  const last = m.lastDecidedOn ?? today;
  if (last <= a.roundOn) {
    await updateTransition(env.tx, a.transitionId, { outcome: 'incomplete', rounds: a.round });
    // N647: said the first time each attempt is seen unfinished, the same day.
    await reportUnfinished(env, a, plan, nextCloseFor(a, today));
    return;
  }
  if (tradingDaysBetween(a.decidedOn, last) > COMPLETION_DAYS) {
    await endActive(env, m, 'stuck');
    return;
  }
  // An attempt that ended unfinished and is retried in the same pass (its close
  // is already decided) is still reported, with this pass's orders as the next.
  await reportUnfinished(env, a, plan, last);
  a.round++;
  a.roundOn = last;
  a.sellsPlaced = false;
  a.buysPlaced = false;
  await updateTransition(env.tx, a.transitionId, { outcome: 'incomplete', rounds: a.round });
  await stepActive(env, m, planFor, today);
}

/**
 * N647: the close whose decision starts an unfinished transition's next round:
 * today's, while today is a trading day after the round began, else the next
 * trading day's.
 */
export function nextCloseFor(a: Pick<MachineActiveTransition, 'roundOn'>, today: string): string {
  return isTradingDay(today) && today > a.roundOn ? today : nextTradingDay(today);
}

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH_NAMES = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');

/** "Mon Dec 7" for a New York session date. */
export function dayText(date: string): string {
  const d = new Date(`${date}T12:00:00Z`);
  return `${DAY_NAMES[d.getUTCDay()]} ${MONTH_NAMES[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

/**
 * N647: when an unfinished transition's next attempt runs, in words: placed
 * once the close of `closeDay` is decided, sent at the next open; or, past the
 * 5-trading-day limit, that the move will be marked stuck instead.
 */
export function nextAttemptText(
  a: Pick<MachineActiveTransition, 'decidedOn' | 'round'>,
  closeDay: string,
): string {
  let lastClose = a.decidedOn;
  for (let i = 0; i < COMPLETION_DAYS; i++) lastClose = nextTradingDay(lastClose);
  if (tradingDaysBetween(a.decidedOn, closeDay) > COMPLETION_DAYS)
    return `No attempts are left: the move is marked stuck after the close of ${dayText(closeDay)} (${COMPLETION_DAYS} trading days after ${dayText(a.decidedOn)}).`;
  return `Next attempt (attempt ${a.round + 1}): placed once the close of ${dayText(closeDay)} is decided, sent at the open on ${dayText(nextTradingDay(closeDay))}, 9:30 AM ET. Attempts go on through the close of ${dayText(lastClose)}; after that the move is marked stuck.`;
}

/**
 * N647: each holding the move still has to change, as held vs target: "SQQQ:
 * holds 32 (30.07% of $4,998.20) vs target 80% (54 still to buy)".
 */
export function holdingsVsTarget(
  def: MachineDefinition,
  toStateId: string,
  plan: RebalancePlan,
  held: (instrumentId: string) => Decimal,
  symbol: (instrumentId: string) => string,
): string {
  const targets = new Map(
    (def.machine.states.find((s) => s.id === toStateId)?.targets ?? []).map((t) => [
      t.instrumentId,
      new Decimal(t.weightPct),
    ]),
  );
  const equity = plan.equity.toDecimalPlaces(2).toNumber().toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const parts = plan.legs
    .filter((l) => !l.quantity.isZero())
    .map((l) => {
      const target = targets.get(l.instrumentId) ?? new Decimal(0);
      const nowPct = target.minus(l.fraction.times(100)).toDecimalPlaces(2);
      const left = l.quantity.abs().toString();
      const todo = l.quantity.isNegative() ? `${left} still to sell` : `${left} still to buy`;
      return `${symbol(l.instrumentId)}: holds ${held(l.instrumentId).toString()} (${twoDecimalsPlain(nowPct.toNumber())}% of $${equity}) vs target ${twoDecimalsPlain(target.toNumber())}% (${todo})`;
    });
  return parts.join('; ');
}

/**
 * N647: an attempt (round) ended with its orders done and holdings still off
 * target. The "rebalance unfinished" run rule opens an incident and a notice on
 * the first such attempt; each later unfinished attempt sends its own notice.
 * The incident closes when the move ends (done, stuck or superseded).
 */
async function reportUnfinished(
  env: OrderEnv,
  a: MachineActiveTransition,
  plan: RebalancePlan,
  closeDay: string,
) {
  if (a.unfinishedRound === a.round) return;
  const first = a.unfinishedRound === undefined;
  a.unfinishedRound = a.round;
  const { tx, ctx, def } = env;
  const { work } = ctx;
  const detail = `Attempt ${a.round} to move to ${stateName(def, a.toStateId)} (decided ${dayText(a.decidedOn)}) ended with holdings off target. ${holdingsVsTarget(
    def,
    a.toStateId,
    plan,
    (id) => work.book.positions.get(id) ?? ZERO,
    (id) => work.instruments.get(id)?.symbol ?? '?',
  )}. ${nextAttemptText(a, closeDay)}`;
  ctx.logger.info(
    {
      event: 'machine.round_unfinished',
      runtimeId: work.id,
      transition: a.seq,
      round: a.round,
      toStateId: a.toStateId,
      nextClose: closeDay,
    },
    'state machine attempt ended unfinished',
  );
  await evaluateRules(
    tx,
    {
      userId: work.userId,
      scope: 'run',
      subjectId: work.id,
      runtimeId: work.id,
      accountId: work.accountId,
      label: work.strategyName,
      link: `/execution/strategy/${work.strategyId}`,
      readings: { rebalance_unfinished: '1' },
      detail,
    },
    'run_machine',
    ctx.now,
    { onlySupplied: true },
  );
  if (first) return;
  await notify(tx, {
    userId: work.userId,
    kind: 'triggered',
    title: `${work.strategyName}: attempt ${a.round} to reach ${stateName(def, a.toStateId)} unfinished`,
    body: detail,
    link: `/execution/strategy/${work.strategyId}`,
    resourceType: 'strategy_runtime',
    resourceId: work.id,
    dedupeKey: `machine_unfinished:${work.id}:${a.seq}:${a.round}`,
  });
}

/**
 * The sells or the buys of one round, through the usual order path: a
 * recorded intent with its risk checks, then the broker. Buys are sized from
 * the cash on hand, in whole lots, so a buy never spends cash the sells have
 * not produced (A4). Returns how many orders went out or are waiting for the open.
 */
async function placeLegs(
  env: OrderEnv,
  a: MachineActiveTransition,
  plan: RebalancePlan,
  which: 'sells' | 'buys',
): Promise<number> {
  const { tx, ctx, def } = env;
  const { work, now } = ctx;
  const risk = machineRiskProfile(def.risk, env.equity);
  let cash = new Decimal(work.startingCapital).plus(work.book.cash);
  let gross = env.gross;
  let placed = 0;
  let active = work.working.length;
  const legs = plan.legs.filter((l) =>
    which === 'sells' ? l.quantity.isNegative() : l.quantity.gt(0),
  );
  for (const leg of legs) {
    const quote = await env.quoteFor(leg.instrumentId);
    const ref = work.instruments.get(leg.instrumentId);
    if (!quote || !ref) continue;
    const sell = leg.quantity.isNegative();
    let quantity = leg.quantity.abs();
    if (!sell) {
      const size = new Decimal(ref.lotSize);
      const affordable = cash.div(quote.last.times(size)).floor().times(size);
      quantity = Decimal.min(quantity, affordable);
      if (!quantity.gt(0)) continue;
    }
    const held = work.book.positions.get(leg.instrumentId) ?? ZERO;
    const check = checkPreTradeRisk({
      risk,
      closing: sell,
      quantity,
      referencePrice: quote.last,
      activeOrders: active,
      grossExposure: gross,
      equity: env.equity,
      dailyLossHit: env.dailyLossHit,
      drawdownHit: env.drawdownHit,
      openPositions: [...work.book.positions.values()].filter((q) => !q.isZero()).length,
      instrumentHeld: !held.isZero(),
      account: sell ? undefined : await accountExposure(env),
      priceAgeSec: quote.marketOpen
        ? effectivePriceAgeSec(quote, now, ctx.health.feedLive ?? false)
        : undefined,
      staleDataSec: def.execution.staleDataSec,
    });
    const phase = sell ? 'exit' : 'entry';
    const legId = `${a.seq}:${leg.instrumentId}`;
    const key = idempotencyKey({
      runtimeId: work.id,
      cycleId: a.cycleId,
      phase,
      legId,
      attempt: a.round,
    });
    const side = sell ? 'sell' : 'buy';
    // N754 (ADR 0207 amended): a rebalance decided on a close records that
    // close as its reference, with the feed's last trade beside it.
    const decided = await decisionCloseOf(ctx, env.view ?? EMPTY_VIEW, leg.instrumentId);
    const recorded = await recordOrderIntent(tx, work.userId, {
      runtimeId: work.id,
      strategyId: work.strategyId,
      versionId: work.versionId,
      cycleId: a.cycleId,
      phase,
      plannedOrderId: legId,
      attempt: a.round,
      legLabel: `Rebalance to ${stateName(def, a.toStateId)}: ${side} ${ref.symbol}`,
      triggerEventId: undefined,
      scheduledActionId: undefined,
      eligibleAt: now.toISOString(),
      accountId: work.accountId,
      instrumentId: leg.instrumentId,
      side,
      direction: side,
      quantity: quantity.toString(),
      orderType: 'market',
      limitPrice: undefined,
      stopPrice: undefined,
      timeInForce: 'day',
      extendedHours: false,
      referencePrice: (decided?.price ?? quote.last).toString(),
      pricedByFeedId: quote.feedId,
      ...(decided
        ? {
            referenceDetail: {
              basis: 'session_close' as const,
              session: decided.session,
              lastTrade: { price: quote.last.toString(), at: quote.at },
            },
          }
        : {}),
      risk: check,
      idempotencyKey: key,
      source: 'strategy',
    });
    if (!recorded.created || recorded.state !== 'ready') continue;
    placed++;
    active++;
    const value = quantity.times(quote.last);
    if (sell) gross = gross.minus(value);
    else {
      cash = cash.minus(value);
      gross = gross.plus(value);
    }
    // Decided while the market is closed: held until the open, then released within the collar.
    if (
      holdsForOpenCollar({ side, orderType: 'market', extendedHours: false }, risk) &&
      !regularSessionOpenAt(now.getTime())
    )
      continue;
    await ctx.submit(tx, recorded.intentId, {
      clientOrderId: key,
      accountId: work.accountId,
      instrumentId: leg.instrumentId,
      symbol: quote.symbol,
      direction: side,
      short: false,
      quantity: quantity.toString(),
      orderType: 'market',
      limitPrice: undefined,
      stopPrice: undefined,
      timeInForce: 'day',
      extendedHours: false,
    });
  }
  return placed;
}

/** The account's own exposure limit (ADR 0107), checked on rebalance buys. */
async function accountExposure(env: OrderEnv) {
  const { work } = env.ctx;
  // A Hard error holding entries (N606) refuses rebalance buys; sells still go.
  const hold = work.entryHold
    ? { incidentId: work.entryHold.incidentId, reason: work.entryHold.reason }
    : undefined;
  if (!work.accountMaxExposure && !work.accountPilot)
    return hold ? { grossExposure: new Decimal(0), hold } : undefined;
  const book = await accountExposureBook(env.tx, work.accountId);
  let gross = book.pendingEntry;
  for (const [id, p] of book.positions) {
    const px = (await env.quoteFor(id))?.last ?? p.lastPrice;
    gross = gross.plus(p.quantity.abs().times(px));
  }
  return {
    maxExposure: work.accountMaxExposure ?? undefined,
    grossExposure: gross,
    pilot: work.accountPilot ?? undefined,
    ...(hold ? { hold } : {}),
  };
}
