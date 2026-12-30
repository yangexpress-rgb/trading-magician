import {
  BACKTEST_LOOKBACKS,
  DEFAULT_BACKTEST_INPUTS,
  DEFAULT_LOOKBACK_MAX,
  IEX_ERA_TEXT,
  lookbackFits,
  lookbackStart,
  marketHeadline,
  marketInWords,
  matchingBacktestInterval,
  runOutcome,
  tunedCaution,
  type BacktestInterval,
  type BacktestLookback,
} from '@tm/backtest';
import {
  createStrategyRequest,
  startBacktestRequest,
  updateStrategyRequest,
  type BacktestRunDto,
  type BacktestRunSummaryDto,
  type BacktestTradeDto,
  type PerformanceTradeDto,
} from '@tm/contracts';
import {
  createStrategy,
  cancelBacktest,
  getBacktest,
  getLibraryEntry,
  getScreenSnapshot,
  getStockScreen,
  getStockScreenData,
  getStrategy,
  strategyStartChecklist,
  listAccountValuations,
  listBacktests,
  listBacktestTrades,
  listCycleTrades,
  listOrders,
  listPositions,
  listStrategyFills,
  accountReconciliation,
  listLibraryEntries,
  listPlatforms,
  listStrategies,
  loadPersonEntitlement,
  loadStrategyRow,
  loadUsage,
  loadValidationContext,
  registerLibraryEntry,
  requestStockScreen,
  schema,
  setStrategiesArchived,
  sql,
  updateStrategy,
  validateStoredStrategy,
  type AgentScope,
  type Transaction,
  type ResearchTx,
} from '@tm/db';
import {
  BUILT_STATUSES,
  DATA_NEEDS,
  fromScreenTuple,
  LIBRARY_CATEGORIES,
  LIBRARY_STATUSES,
  nyDate,
  registerLibraryEntrySchema,
  STOCK_GROUP_IDS,
  STRATEGY_STATUSES,
  type ConditionNode,
  type StrategyDefinition,
  type ValidationResult,
  initialCapitalSchema,
} from '@tm/domain';
import { earlyHourlyBarsNote } from '@/lib/backtest-text';
import {
  describeCondition,
  describeIssueLocation,
  type SymbolLookup,
} from '@tm/domain/strategy-text';
import { z } from 'zod';
import { buildCycles, cycleCounts, type CycleView } from '@/lib/backtest-cycles';
import { comparisonEvidence, comparisonsOf } from '@/lib/backtest-explain';
import { processRunCycles } from '@/lib/process-cycles';
import { strategyRunStats } from '@/lib/strategy-run-stats';
import {
  COLUMN_BY_KEY,
  filterRows,
  sortRows,
  type ScreenFilters,
  type SortKey,
} from '@/lib/screener';
import { HttpError } from '../api-errors';
import { queueBacktest } from '../backtest-start';
import { machineSummary, strategySummary } from './strategy-summary';

/**
 * The agent tool catalogue (Bring your own AI agent brief §4, ADR 0092).
 *
 * Every tool calls the same service functions the screens' routes call,
 * inside the person's tenant transaction, so validation, plan limits,
 * row-level security and the paper-only rules apply to agents exactly as to
 * clicks. No tool talks to the broker.
 *
 * THIS LIST IS THE SECURITY BOUNDARY. There are no tools, at any scope, to
 * start or stop execution, place, change or cancel orders, send or accept
 * shares, change billing or plans, change credentials or data feeds, manage
 * invites or users, or delete anything. Adding a tool fails the tool-list
 * snapshot test until the design doc says so.
 */

export interface ToolContext {
  userId: string;
  /** Runs `fn` in a transaction scoped to the connection's person. */
  tx: <T>(fn: (tx: Transaction) => Promise<T>) => Promise<T>;
  /** The same person's Research Store runner (ADR 0115); without it research reads use `tx`. */
  research?: ResearchTx;
  /** The app's own origin, for links back into the app. */
  appUrl: string;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  /** Counts one hit for `key`; seconds to wait when over `perMinute`, else 0. */
  rateLimit: (key: string, perMinute: number) => Promise<number>;
}

export interface AgentTool {
  name: string;
  title: string;
  description: string;
  scope: AgentScope;
  input: z.ZodType;
  run: (ctx: ToolContext, args: never) => Promise<unknown>;
}

function tool<S extends z.ZodType>(t: {
  name: string;
  title: string;
  description: string;
  scope: AgentScope;
  input: S;
  run: (ctx: ToolContext, args: z.output<S>) => Promise<unknown>;
}): AgentTool {
  return t as unknown as AgentTool;
}

// ---------------------------------------------------------------------------
// Shared helpers

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const strategyRef = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .describe('The strategy: its number, such as S00012 or S00012-SD, or its id');

/** A strategy by id, or by its Lab number with or without the suffix (ADR 0065). */
async function resolveStrategy(t: Transaction, ref: string): Promise<string> {
  if (UUID.test(ref)) {
    await loadStrategyRow(t, ref);
    return ref;
  }
  const number = ref.trim().toUpperCase();
  const rows = await t
    .select({ id: schema.strategies.id })
    .from(schema.strategies)
    .where(
      sql`${schema.strategies.deletedAt} is null and (${schema.strategies.labNumber} = ${number} or split_part(${schema.strategies.labNumber}, '-', 1) = ${number})`,
    )
    .limit(2);
  if (rows.length !== 1 || !rows[0]) {
    throw new HttpError(
      'not_found',
      rows.length > 1
        ? `More than one strategy matches ${ref}; use the full number or the id`
        : `No strategy has the number ${ref}`,
    );
  }
  return rows[0].id;
}

async function symbolLookup(t: Transaction): Promise<SymbolLookup> {
  const ctx = await loadValidationContext(t);
  return (id) => ctx.instruments.get(id)?.symbol;
}

function readableValidation(v: ValidationResult, def: StrategyDefinition) {
  const issue = (i: ValidationResult['errors'][number]) => ({
    where: describeIssueLocation(i.path, def),
    message: i.message,
    code: i.code,
    path: i.path,
  });
  return {
    canRun: v.errors.length === 0,
    // N771 (spec Dec 18 Q2): Start is refused until each of these is acknowledged with a reason.
    mustAcknowledgeToStart: [...new Set(v.warnings.map((w) => w.code))],
    errors: v.errors.map(issue),
    warnings: v.warnings.map(issue),
  };
}

const strategyUrl = (ctx: ToolContext, id: string) => `${ctx.appUrl}/strategy-lab/${id}`;

/** JSON as the screens receive it: dates as ISO strings. */
const asJson = <T>(value: unknown): T => JSON.parse(JSON.stringify(value)) as T;

// ---------------------------------------------------------------------------
// Read tools

const searchTheories = tool({
  name: 'search_theories',
  title: 'Search theories',
  description:
    'Search the Theory Library (published trading strategy ideas, numbered like T00012-SD) by text and filters. Returns numbers, names and short descriptions; use get_theory for one in full.',
  scope: 'read',
  input: z.object({
    query: z
      .string()
      .trim()
      .max(100)
      .optional()
      .describe('Words in the name, description or number'),
    category: z.enum(LIBRARY_CATEGORIES).optional(),
    built: z.enum(BUILT_STATUSES).optional().describe('Whether a strategy is built from it'),
    dataNeed: z.enum(DATA_NEEDS).optional().describe('Only theories that need this data'),
    status: z.enum([...LIBRARY_STATUSES, 'all']).default('registered'),
    limit: z.number().int().min(1).max(100).default(25),
    offset: z.number().int().min(0).default(0),
  }),
  run: async (ctx, a) => {
    const { items, total } = await ctx.tx((t) =>
      listLibraryEntries(t, {
        search: a.query,
        category: a.category,
        built: a.built,
        dataNeed: a.dataNeed,
        status: a.status,
        viewerId: ctx.userId,
        sort: 'number',
        direction: 'asc',
      }),
    );
    return {
      total,
      offset: a.offset,
      items: items.slice(a.offset, a.offset + a.limit).map((e) => ({
        number: e.registrationNumber,
        name: e.name,
        category: e.category,
        status: e.status,
        built: e.builtStatus,
        direction: e.direction,
        maturity: e.maturity,
        dataNeeds: e.dataNeeds,
        assets: e.assets,
        shortDescription: e.shortDescription,
        tags: e.tags,
      })),
    };
  },
});

const getTheory = tool({
  name: 'get_theory',
  title: 'Get a theory',
  description:
    'One Theory Library entry in full by its number (T00012-SD; former numbers still work): description, entry and exit rules, data it needs, its revisions.',
  scope: 'read',
  input: z.object({ number: z.string().trim().min(5).max(16) }),
  run: async (ctx, a) => {
    const entry = await ctx.tx((t) => getLibraryEntry(t, ctx.userId, a.number.toUpperCase()));
    if (!entry) throw new HttpError('not_found', 'No theory has that number');
    return {
      ...asJson<Record<string, unknown>>(entry),
      url: `${ctx.appUrl}/library/${entry.registrationNumber}`,
    };
  },
});

const listStrategiesTool = tool({
  name: 'list_strategies',
  title: 'List strategies',
  description:
    'The person\'s Strategy Lab strategies, by number. `total` counts every match; page with limit and offset. A group strategy\'s `universe` says what it trades ("S&P 500 members"); `instruments` then holds only its anchor symbol.',
  scope: 'read',
  input: z.object({
    query: z
      .string()
      .trim()
      .max(100)
      .optional()
      .describe('Words in the name, description, tags or number'),
    status: z.array(z.enum(STRATEGY_STATUSES)).max(10).optional(),
    archived: z.enum(['exclude', 'include', 'only']).default('exclude'),
    limit: z.number().int().min(1).max(200).default(50),
    offset: z.number().int().min(0).default(0),
  }),
  run: async (ctx, a) => {
    const { items, total } = await ctx.tx((t) =>
      listStrategies(t, {
        search: a.query,
        statuses: a.status,
        archived: a.archived,
        sort: 'number',
        direction: 'asc',
        limit: a.limit,
        offset: a.offset,
      }),
    );
    return {
      total,
      offset: a.offset,
      items: items.map((s) => ({
        id: s.id,
        number: s.labNumber,
        name: s.name,
        theory: s.theoryNumber,
        status: s.status,
        instruments: s.instruments.map((i) => i.symbol),
        universe: s.universe,
        versionNo: s.currentVersionNo,
        latestBacktest: s.latestBacktest,
        archived: s.archivedAt !== null,
        updatedAt: s.updatedAt.toISOString(),
      })),
    };
  },
});

const getStrategyTool = tool({
  name: 'get_strategy',
  title: 'Get a strategy',
  description:
    "One strategy in full: its definition JSON (the format create_strategy and update_strategy take), the app's plain-words summary of its rules (the primary description; for a state machine its states and rows in order), notes (the person's free text, also as description; validation warns with notes_mismatch where the notes' amounts, percentages or symbols disagree with the rules, and notes_copied while a copy's notes are unedited), for a state machine its own limits (stateMachineRisk: % of equity per order and per strategy, daily loss limit, drawdown, which definition leaves out), the pre-start checklist (startChecklist: six items, each pass, acknowledge (its warning codes, each with a reason at Start), blocked or not_applicable: back tested on this version on SIP data within 30 days, no open warnings, allocation within the account budget, daily loss limit where required, short options' assignment action, test strategies' run-until date), whether it can run and why not (validation.canRun: no errors; validation.mustAcknowledgeToStart: the warnings the person must acknowledge, each with a reason, before Start is allowed), and its versions. Use rowVersion when updating.",
  scope: 'read',
  input: z.object({ strategy: strategyRef }),
  run: async (ctx, a) =>
    ctx.tx(async (t) => {
      const id = await resolveStrategy(t, a.strategy);
      const detail = await getStrategy(t, id);
      const row = await loadStrategyRow(t, id);
      const { validation } = await validateStoredStrategy(t, id);
      const symbol = await symbolLookup(t);
      return {
        id: detail.id,
        number: detail.labNumber,
        name: detail.name,
        description: detail.description,
        // N787: the free text is the strategy's notes; summary is what its rules do.
        notes: detail.description,
        tags: detail.tags,
        status: detail.status,
        theory: detail.library?.registrationNumber ?? null,
        rowVersion: row.rowVersion,
        // N787 (spec Dec 18 P2-8): a state machine reads as its states and rows.
        summary: detail.machine
          ? machineSummary(detail.machine, symbol)
          : strategySummary(detail.definition, symbol),
        validation: readableValidation(validation, detail.definition),
        definition: detail.definition,
        // N781 (spec Dec 18 P1-2): a state machine's own limits, which its run carrier
        // (`definition`) leaves out; the runs are held to these.
        ...(detail.machine ? { stateMachineRisk: detail.machine.risk } : {}),
        // N781 (spec Dec 18 P1-3): the pre-start checklist for a start on its own account.
        startChecklist: await strategyStartChecklist(t, id),
        currentVersion: asJson(detail.currentVersion),
        hasUnpublishedChanges: detail.hasUnpublishedChanges,
        url: strategyUrl(ctx, id),
      };
    }),
});

const listBacktestsTool = tool({
  name: 'list_backtests',
  title: 'List back tests',
  description:
    'A strategy\'s back test runs, newest first, with status and headline metrics (metrics.vsSpyPerTrade: its trades less SPY over the same days, % a trade, with t clustered by entry month; null when not worked out). Each completed run has an outcome: outcome.outcome is "traded", "no_trades" (0 fills) or "orders_rejected" (one or more orders refused, such as for buying power); outcome.flags lists both when both are true and outcome.reason says it in words. A failed run has failure: cause (stopped_responding, data or engine), causeText, attempts, retried and retryText. Each run has provenance: where its data came from (key, vendor, feed, adjustment, from, to, label). supersededBy names the later run with the same rules and inputs, whose figures stand in place of this one\'s; null for the run to read. atOnce gives how many of the person’s back tests are waiting or running and how many may be at once. Each run gives dataVersionCount; the data versions themselves (one per series read, thousands for a group run) only with includeDataVersions, or from get_backtest. Each run has ranOn, the runner that ran it (such as "Railway staging worker" or "Mac Studio"), and ranCommit, the code commit it ran; both are null for a queued run and for runs from before they were recorded (N812). ranCommit is the commit of the back-test engine that ran the simulation, the one to compare runs by; on the Mac Studio, runnerCommit is the commit of the companion that claimed and ran it, when that differs (else null; always null on Railway) (N820). claimedUnder is the "Back tests run on" setting the run was claimed under (railway or studio). A run on the Mac Studio also has storeVersion and dataThrough: the market store version it read its bars from and the last day its stocks were read through; storeFetched says what the store read for this run before it started, with the days, or null when it held everything (N836). While back tests run on the Mac Studio, a queued run has waitingFor: studio (waiting for the Mac Studio) or studio_offline (the Mac Studio has not been in contact for 35 minutes; the run waits until it is back); else null (N817). A run started on the Mac Studio while its store\'s nightly update or a download is writing reads the last finished version, without the newest days; a group member the store does not hold yet is left out and named in the warnings, and a run that cannot go on without it fails at once saying so (N949). Runs taken by the Mac Studio before Dec 31 2026 could go to Railway for a busy store: ranOn says so, with claimedUnder studio, and runNote says why (N836, N851, N893). runNote is a correction to what a run recorded, such as a wrong commit, or why a run the Mac Studio had taken was sent to Railway; null for nearly every run.',
  scope: 'read',
  input: z.object({
    strategy: strategyRef,
    includeDataVersions: z
      .boolean()
      .default(false)
      .describe('Also list each run’s data versions (large for group strategies)'),
  }),
  run: async (ctx, a) =>
    ctx.tx(async (t) => {
      const id = await resolveStrategy(t, a.strategy);
      // N775 (spec Dec 18 Q5): the versions only when asked; the count always.
      const runs = await listBacktests(t, id, 20, { includeDataVersions: a.includeDataVersions });
      // N785 (spec Dec 18 P2-6): the person's limit on back tests at once, and their use of it.
      const [entitlement, usage] = [await loadPersonEntitlement(t), await loadUsage(t)];
      return {
        strategyId: id,
        atOnce: {
          waitingOrRunning: usage.concurrentBacktests,
          allowed: entitlement.limits.concurrentBacktests,
        },
        runs: asJson<BacktestRunSummaryDto[]>(runs).map(({ vsMarket, metrics, ...r }) => ({
          ...r,
          metrics: metrics && { ...metrics, vsSpyPerTrade: marketHeadline(vsMarket) },
        })),
      };
    }),
});

/** N883: the headline metrics with the run against the market, in words too, less its chart line. */
function withMarket(metrics: BacktestRunDto['metrics'], vsMarket: BacktestRunDto['vsMarket']) {
  if (!metrics) return metrics;
  if (!vsMarket || 'unavailable' in vsMarket) return { ...metrics, vsMarket };
  const { line: _line, ...window } = vsMarket.window;
  void _line;
  const lead = vsMarket.perTrade?.[0]?.all;
  return {
    ...metrics,
    vsMarket: {
      ...vsMarket,
      window,
      inWords: lead
        ? marketInWords(lead, lead.against[0]?.benchmark === vsMarket.timingOnly[0])
        : null,
      caution: tunedCaution(vsMarket),
    },
  };
}

/** Each comparison of a condition as it read on one bar, with its Why line (N218). */
function whyLines(
  condition: ConditionNode | undefined,
  bar: Pick<NonNullable<CycleView['entry']['bar']>, 'checks'> | null | undefined,
  symbol: SymbolLookup,
): string[] {
  if (!condition || !bar) return [];
  const byId = new Map(bar.checks.map((c) => [c.id, c]));
  return comparisonsOf(condition).map((c) => {
    const ev = comparisonEvidence(c, byId.get(c.id), symbol);
    return `${describeCondition(c, symbol)} — ${ev.reason ?? 'not checked on this bar'}`;
  });
}

const getBacktestTool = tool({
  name: 'get_backtest',
  title: 'Get a back test',
  description:
    'A back test run: status (a failed run has failure: its cause — stopped_responding, data or engine — and whether it was retried), inputs (inputs.capitalSource: where its capital came from — override, strategy, allocation, account or default), metrics (metrics.perTrade: closed trades, average return per trade on its entry value, expectancy in $ and %, median hold in days; metrics.stoppedBars, only when the run closed a stock at its last price because its bars stop: each stock with its last bar day, and the result with those shares at zero; metrics.vsMarket: the run against the market (N883), null until it is worked out a few seconds after the run and for runs from before it: perTrade gives, for all trades and those entered before and after the strategy version was saved (after = out of sample), the average trade beside each benchmark over the same days, with the difference, the timing (the benchmark over the trades’ days less all stretches of the same length) and t values clustered by entry month, null with tooFew; benchmark own is the traded ETF itself; window sets the net return and drawdown beside SPY bought and held, and SPY at the strategy’s average exposure; inWords and caution say it in a line; dataEra "iex" marks a run made before the 2026-12-05 switch to SIP stock data), supersededBy (the later run with the same rules and inputs, whose figures stand in place of this one\'s; else null), and its cycles (entry to exit; cycles.counts splits the total into filled = closed + openAtEnd, which is metrics.cycles, and notFilled) with P/L, exit reason and the Why lines that show what each Entry and Exit condition read when it fired. An options process run (metrics.cycles 0) reads by its own cycles under process: each sale of a block with its legs, net and the Entry check lines of the decision that started it, and process.skipped, the days it did not enter, with the reason and readings for each day. A queued or running run has no cycles yet: call again until status is completed. Each run has ranOn, the runner that ran it (such as "Railway staging worker" or "Mac Studio"), and ranCommit, the code commit it ran; both are null for a queued run and for runs from before they were recorded (N812). ranCommit is the commit of the back-test engine that ran the simulation, the one to compare runs by; on the Mac Studio, runnerCommit is the commit of the companion that claimed and ran it, when that differs (else null; always null on Railway) (N820). claimedUnder is the "Back tests run on" setting the run was claimed under (railway or studio). A run on the Mac Studio also has storeVersion and dataThrough: the market store version it read its bars from and the last day its stocks were read through; storeFetched says what the store read for this run before it started, with the days, or null when it held everything (N836). While back tests run on the Mac Studio, a queued run has waitingFor: studio (waiting for the Mac Studio) or studio_offline (the Mac Studio has not been in contact for 35 minutes; the run waits until it is back); else null (N817). A run started on the Mac Studio while its store\'s nightly update or a download is writing reads the last finished version, without the newest days; a group member the store does not hold yet is left out and named in the warnings, and a run that cannot go on without it fails at once saying so (N949). Runs taken by the Mac Studio before Dec 31 2026 could go to Railway for a busy store: ranOn says so, with claimedUnder studio, and runNote says why (N836, N851, N893). runNote is a correction to what a run recorded, such as a wrong commit, or why a run the Mac Studio had taken was sent to Railway; null for nearly every run.',
  scope: 'read',
  input: z.object({
    runId: z.uuid(),
    cycleLimit: z.number().int().min(0).max(500).default(50),
    cycleOffset: z.number().int().min(0).default(0),
  }),
  run: async (ctx, a) =>
    ctx.tx(async (t) => {
      const run = asJson<BacktestRunDto>(await getBacktest(t, a.runId));
      const { result, vsMarket, metrics, ...rest } = run;
      const base = { ...rest, metrics: withMarket(metrics, vsMarket) };
      // N634: a run before the SIP switch says so in words too.
      // N848: and an hourly run from before the first bar of the day was corrected.
      const notes = [
        base.dataEra === 'iex' ? IEX_ERA_TEXT : null,
        earlyHourlyBarsNote(base),
      ].filter((n) => n !== null);
      const summary = notes.length ? { ...base, dataNote: notes.join(' ') } : base;
      if (!result) return { ...summary, cycles: { total: 0, items: [] } };
      // N766: read from the full result, so a run from before it was stored has it too.
      const outcome = run.metrics ? runOutcome({ ...result, metrics: run.metrics }) : null;
      const trades = asJson<BacktestTradeDto[]>(await listBacktestTrades(t, a.runId, ctx.research));
      const symbols = result.symbols ?? {};
      const symbol: SymbolLookup = (id) => symbols[id];
      const cycles = buildCycles(result, trades);
      return {
        ...summary,
        // N737: an options process run reads by its own cycles (sales of a block) and
        // skipped days, with what the Entry conditions read when the run waits (N734).
        ...(result.process && !result.machine && run.metrics
          ? {
              process: processRunCycles({
                report: result.process,
                fills: result.fills,
                equity: result.equity,
                initialCapital: run.metrics.initialCapital,
                finalEquity: run.metrics.finalEquity,
                offset: a.cycleOffset,
                limit: a.cycleLimit,
              }),
            }
          : {}),
        outcome,
        warnings: result.warnings,
        url: `${strategyUrl(ctx, run.strategyId)}?run=${run.id}`,
        cycles: {
          total: cycles.length,
          // N731: total = filled + notFilled; filled = closed + openAtEnd = metrics.cycles.
          counts: (({ filled, closed, open, notFilled }) => ({
            filled,
            closed,
            openAtEnd: open,
            notFilled,
          }))(cycleCounts(cycles)),
          offset: a.cycleOffset,
          items: cycles.slice(a.cycleOffset, a.cycleOffset + a.cycleLimit).map((c) => ({
            cycle: c.cycle,
            status: c.status,
            symbols: c.symbols,
            direction: c.direction,
            entryTime: c.trade?.entryTime ?? c.entry.decidedAt,
            exitTime: c.trade?.exitTime ?? null,
            netPnl: c.trade?.netPnl ?? null,
            returnPct: c.trade?.returnPct ?? null,
            exitReason: c.exitReason,
            heldDays: c.heldDays,
            // A group pick's own check, with the member bound to "this stock" (N728),
            // is what the entry decision read and what the cycle card shows.
            entryWhy: whyLines(
              c.entry.report?.condition,
              c.detail?.pick?.enterWhen ?? c.entry.bar,
              symbol,
            ),
            exitWhy: whyLines(c.exit.report?.condition, c.exit.bar, symbol),
            legs: c.legs,
          })),
        },
      };
    }),
});

const screenColumn = z
  .string()
  .refine((k) => COLUMN_BY_KEY.has(k as never), 'Not a screener column')
  .describe('A screener column, such as last, changePct, dollarVolume, marketCap or pe');

const screenStocks = tool({
  name: 'screen_stocks',
  title: 'Screen stocks',
  description:
    "The stock screener (Market): today's prices and key figures for a stock group, filtered and sorted. Each row has the instrumentId strategies use. A screen takes some seconds; if it is still pending, call again with the screenId it returned.",
  scope: 'read',
  input: z.object({
    universe: z.enum([...STOCK_GROUP_IDS, 'all']).default('sp500'),
    screenId: z.uuid().optional().describe('A pending screen from an earlier call'),
    text: z
      .string()
      .trim()
      .max(60)
      .default('')
      .describe('Start of a symbol, or a word of the name'),
    type: z.enum(['all', 'stock', 'etf']).default('all'),
    exchange: z.string().trim().max(20).default(''),
    sector: z.string().trim().max(60).default(''),
    ranges: z
      .record(screenColumn, z.object({ min: z.number().optional(), max: z.number().optional() }))
      .default({}),
    sort: z
      .object({ key: z.string().max(40), dir: z.enum(['asc', 'desc']) })
      .default({ key: 'dollarVolume', dir: 'desc' }),
    limit: z.number().int().min(1).max(200).default(25),
  }),
  run: async (ctx, a) => {
    let screen = a.screenId
      ? await ctx.tx((t) => getStockScreen(t, a.screenId as string))
      : await ctx.tx((t) => requestStockScreen(t, { userId: ctx.userId, universe: a.universe }));
    const deadline = ctx.now().getTime() + 20_000;
    while (screen.status === 'pending' && ctx.now().getTime() < deadline) {
      await ctx.sleep(1_500);
      screen = await ctx.tx((t) => getStockScreen(t, screen.id));
    }
    if (screen.status === 'pending') {
      return {
        status: 'pending',
        screenId: screen.id,
        next: 'The screen is still being made. Call screen_stocks again with this screenId in a few seconds.',
      };
    }
    if (screen.status === 'failed') {
      throw new HttpError('unavailable', screen.message ?? 'The screen could not be made.');
    }
    const data = await ctx.tx((t) => getStockScreenData(t, screen.id));
    const filters: ScreenFilters = {
      text: a.text,
      type: a.type,
      exchange: a.exchange,
      sector: a.sector,
      ranges: a.ranges,
    };
    const rows = sortRows(
      filterRows((data.rows ?? []).map(fromScreenTuple), filters, data.universe),
      { key: a.sort.key as SortKey, dir: a.sort.dir },
    );
    return {
      status: 'ready',
      screenId: screen.id,
      universe: data.universe,
      sessionDate: data.sessionDate,
      source: data.source,
      warnings: data.warnings,
      matched: rows.length,
      rows: rows.slice(0, a.limit),
    };
  },
});

const getPaperAccounts = tool({
  name: 'get_paper_accounts',
  title: 'Get paper accounts',
  description:
    "The person's trading platforms and paper accounts, with each account's latest equity. Read only: nothing here can change an account.",
  scope: 'read',
  input: z.object({}),
  run: async (ctx) =>
    ctx.tx(async (t) => {
      const platforms = await listPlatforms(t);
      const out = [];
      for (const p of platforms) {
        const accounts = [];
        for (const acc of p.accounts) {
          const latest = (await listAccountValuations(t, acc.id)).at(-1) ?? null;
          accounts.push({
            id: acc.id,
            nickname: acc.nickname,
            account: acc.maskedExternalId,
            mode: acc.mode,
            currency: acc.currency,
            isDefault: acc.isDefault,
            isActive: acc.isActive,
            usedBy: acc.usedBy,
            equity: latest && {
              sessionDate: latest.sessionDate,
              asOf: latest.asOf,
              appEquity: latest.appEquity,
              brokerEquity: latest.brokerEquity,
            },
          });
        }
        out.push({
          id: p.id,
          name: p.name,
          provider: p.provider,
          environment: p.environment,
          health: p.health,
          accounts,
        });
      }
      return { platforms: out };
    }),
});

const getScreenContext = tool({
  name: 'get_screen_context',
  title: 'Get screen context',
  description:
    "What the person was looking at in Trading Magician when they asked you a question from the app's Ask AI panel: the page, the strategy, theory, back test or symbol on it, and the page text they chose to share, with their question. The prompt names a code such as K7Q2MX9A; leave code out to get their latest snapshot. Snapshots last 24 hours. Look items up with the other tools for full detail.",
  scope: 'read',
  input: z.object({
    code: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9]{8}$/, 'Snapshot codes are 8 letters and digits')
      .optional()
      .describe('The snapshot code from the prompt, e.g. K7Q2MX9A. Omit for the latest.'),
  }),
  run: async (ctx, a) =>
    ctx.tx(async (t) => {
      const snap = await getScreenSnapshot(t, ctx.userId, a.code, ctx.now());
      if (!snap) {
        throw new HttpError(
          'not_found',
          a.code
            ? `No screen snapshot ${a.code.toUpperCase()}: it may have expired (they last 24 hours). Ask the person to ask again from the app.`
            : 'No screen snapshot in the last 24 hours. Ask the person to use Ask AI in the app.',
        );
      }
      return { ...snap, appUrl: ctx.appUrl };
    }),
});

// ---------------------------------------------------------------------------
// Operate tools

const DEFINITION_HELP =
  'The strategy definition JSON, in the same format get_strategy returns (schemaVersion, trade, entry, exit, execution, risk). Copy the shape of an existing strategy and change it; instrumentId values come from get_strategy or screen_stocks rows. Omit it to start from an empty strategy with the default settings.';

const createStrategyTool = tool({
  name: 'create_strategy',
  title: 'Create a strategy',
  description: `Creates a Strategy Lab strategy, saved exactly as the builder saves one. Returns its number and the validation errors and warnings the builder would show. An invalid definition creates nothing and returns the same field errors the app shows. ${DEFINITION_HELP}`,
  scope: 'operate',
  input: z.object({
    name: z.string().max(120),
    description: z.string().max(2000).optional(),
    tags: z.array(z.string().max(32)).max(20).optional(),
    theory: z
      .string()
      .trim()
      .max(16)
      .optional()
      .describe('A theory number this strategy builds on'),
    definition: z.record(z.string(), z.unknown()).optional().describe(DEFINITION_HELP),
  }),
  run: async (ctx, a) => {
    // The exact request the builder sends, checked by the same schema.
    const parsed = createStrategyRequest.safeParse({
      name: a.name,
      description: a.description,
      tags: a.tags,
      definition: a.definition,
      library: a.theory ? { kind: 'entry', registrationNumber: a.theory } : undefined,
    });
    if (!parsed.success) {
      throw new HttpError(
        'bad_request',
        'Some fields need attention',
        parsed.error.issues.map((i) => ({
          path: i.path.filter((p): p is string | number => typeof p !== 'symbol'),
          message: i.message,
        })),
      );
    }
    return ctx.tx(async (t) => {
      const s = await createStrategy(t, ctx.userId, parsed.data);
      const { validation } = await validateStoredStrategy(t, s.id);
      return {
        id: s.id,
        number: s.labNumber,
        name: s.name,
        theory: s.library?.registrationNumber ?? null,
        validation: readableValidation(validation, s.definition),
        url: strategyUrl(ctx, s.id),
      };
    });
  },
});

const updateStrategyTool = tool({
  name: 'update_strategy',
  title: 'Update a strategy',
  description: `Saves changes to a strategy, as the builder's Save does: name, description, tags, theory, definition. Pass rowVersion from get_strategy to refuse the save if someone changed it since; leave it out to save over the latest. A strategy that is running keeps its running version until it is restarted in the app. ${DEFINITION_HELP}`,
  scope: 'operate',
  input: z.object({
    strategy: strategyRef,
    rowVersion: z.number().int().positive().optional(),
    name: z.string().max(120).optional(),
    description: z.string().max(2000).optional(),
    tags: z.array(z.string().max(32)).max(20).optional(),
    theory: z
      .string()
      .trim()
      .max(16)
      .nullable()
      .optional()
      .describe('A theory number, or null to refer to none'),
    definition: z.record(z.string(), z.unknown()).optional().describe(DEFINITION_HELP),
  }),
  run: async (ctx, a) =>
    ctx.tx(async (t) => {
      const id = await resolveStrategy(t, a.strategy);
      const rowVersion = a.rowVersion ?? (await loadStrategyRow(t, id)).rowVersion;
      const parsed = updateStrategyRequest.safeParse({
        rowVersion,
        name: a.name,
        description: a.description,
        tags: a.tags,
        definition: a.definition,
        library:
          a.theory === undefined
            ? undefined
            : a.theory === null
              ? { kind: 'none' }
              : { kind: 'entry', registrationNumber: a.theory },
      });
      if (!parsed.success) {
        throw new HttpError(
          'bad_request',
          'Some fields need attention',
          parsed.error.issues.map((i) => ({
            path: i.path.filter((p): p is string | number => typeof p !== 'symbol'),
            message: i.message,
          })),
        );
      }
      const s = await updateStrategy(t, ctx.userId, id, parsed.data);
      const { validation } = await validateStoredStrategy(t, id);
      const row = await loadStrategyRow(t, id);
      return {
        id: s.id,
        number: s.labNumber,
        name: s.name,
        rowVersion: row.rowVersion,
        validation: readableValidation(validation, s.definition),
        url: strategyUrl(ctx, s.id),
      };
    }),
});

/** The longest look-back up to a year (a month for 5-minute bars) the strategy's bars allow, as the run form picks (N234, N708). */
function defaultLookback(to: string, interval: BacktestInterval): BacktestLookback {
  const fits = BACKTEST_LOOKBACKS.filter(
    (l) =>
      lookbackFits(to, l, interval) &&
      BACKTEST_LOOKBACKS.indexOf(l) <= BACKTEST_LOOKBACKS.indexOf(DEFAULT_LOOKBACK_MAX[interval]),
  );
  return fits[fits.length - 1] ?? '1w';
}

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

const runBacktestTool = tool({
  name: 'run_backtest',
  title: 'Run a back test',
  description:
    "Queues a back test of a strategy's saved rules, as the Back test panel's Run does. The bar size follows the strategy. Capital: initialCapital here is used for this run only and never saved to the strategy; without it the run takes the strategy's own initial capital (definition.initialCapital), else its allocation (the starting capital of its run that isn't stopped), else the current equity of the account it last ran on, else 10000; inputs.capitalSource says which (override, strategy, allocation, account, default). Any field not listed is refused. The run covers the look-back period before the end date (default: today, and the longest look-back up to 1 year the bars allow). Returns the run id at once; read the result with get_backtest until its status is completed.",
  scope: 'operate',
  // Unknown fields are refused, not dropped (N728): a run never starts on other
  // inputs than the ones the caller sent. N783: a capital sent is this run's own.
  input: z.strictObject(
    {
      strategy: strategyRef,
      initialCapital: initialCapitalSchema
        .optional()
        .describe('This run only, not saved; $100 to $100,000,000. Default: see above'),
      endDate: date.optional().describe('Default today; a run ending today reads up to yesterday'),
      lookBack: z.enum(BACKTEST_LOOKBACKS).optional(),
      slippageBps: z.string().optional().describe('Default 5'),
      commissionPerShare: z.string().optional(),
      commissionMin: z.string().optional(),
      symbols: z
        .array(z.string())
        .max(600)
        .optional()
        .describe('Group strategies: test only these members'),
      runner: z
        .literal('studio')
        .optional()
        .describe(
          'Platform admins only: run on the Mac Studio whatever the "Back tests run on" setting says (parity runs); the Mac Studio\'s store then fetches the option contracts or minute bars it lacks. Refused for anyone else',
        ),
    },
    {
      error: (issue) =>
        issue.code === 'unrecognized_keys'
          ? `Not run_backtest inputs: ${issue.keys.join(', ')}`
          : undefined,
    },
  ),
  run: async (ctx, a) => {
    // The Back test panel's own limit on starting runs (ADR 0026).
    const wait = await ctx.rateLimit(`backtest:${ctx.userId}`, 20);
    if (wait > 0)
      throw new HttpError('rate_limited', `Too many back tests started. Wait ${wait} seconds.`);
    return ctx.tx(async (t) => {
      const id = await resolveStrategy(t, a.strategy);
      const detail = await getStrategy(t, id);
      const interval =
        matchingBacktestInterval(detail.definition)?.interval ?? DEFAULT_BACKTEST_INPUTS.interval;
      const today = nyDate(ctx.now().toISOString());
      const endDate = a.endDate ?? today;
      const lookback = a.lookBack ?? defaultLookback(endDate, interval);
      const endsToday = endDate >= today;
      const from = lookbackStart(endsToday ? today : endDate, lookback);
      const parsed = startBacktestRequest.safeParse({
        from,
        to: endDate,
        lookback,
        interval,
        ...(a.slippageBps !== undefined ? { slippageBps: a.slippageBps } : {}),
        ...(a.commissionPerShare !== undefined ? { commissionPerShare: a.commissionPerShare } : {}),
        ...(a.commissionMin !== undefined ? { commissionMin: a.commissionMin } : {}),
        ...(a.symbols ? { symbols: a.symbols.map((s) => s.trim().toUpperCase()) } : {}),
        ...(a.initialCapital !== undefined ? { initialCapital: a.initialCapital } : {}),
      });
      if (!parsed.success) {
        throw new HttpError(
          'bad_request',
          'Some fields need attention',
          parsed.error.issues.map((i) => ({
            path: i.path.filter((p): p is string | number => typeof p !== 'symbol'),
            message: i.message,
          })),
        );
      }
      const run = asJson<BacktestRunDto>(
        await queueBacktest(
          t,
          ctx.userId,
          id,
          parsed.data,
          ctx.now(),
          a.runner ? { pinnedRunner: a.runner } : {},
        ),
      );
      return {
        runId: run.id,
        strategyId: id,
        status: run.status,
        inputs: run.inputs,
        next: 'Call get_backtest with this runId until status is completed (a daily run usually takes seconds to a minute).',
      };
    });
  },
});

/**
 * N784 (spec Dec 18 P2-5): archive or restore one strategy, as the strategy page's Archive and
 * Restore do (N726). Archiving hides it from the default list and is undone by Restore; it never
 * stops a run, so a running strategy is refused.
 */
function archiveTool(archived: boolean) {
  return tool({
    name: archived ? 'archive_strategy' : 'unarchive_strategy',
    title: archived ? 'Archive a strategy' : 'Restore an archived strategy',
    description: archived
      ? "Archives a strategy, as the strategy page's Archive does: it leaves the Strategy Lab's default list and can't start or be back tested until restored (unarchive_strategy). Archiving keeps everything (versions, back tests, runs) and is undone by restoring. A running strategy is refused: stop it in the app first. Already archived: says so and changes nothing."
      : "Restores an archived strategy to the Strategy Lab list, as the strategy page's Restore does. Not archived: says so and changes nothing.",
    scope: 'operate',
    input: z.strictObject({ strategy: strategyRef }),
    run: async (ctx, a) =>
      ctx.tx(async (t) => {
        const id = await resolveStrategy(t, a.strategy);
        const result = await setStrategiesArchived(t, ctx.userId, [id], archived);
        const changed = result.changed[0];
        const skipped = result.skipped[0];
        const label = (e: { labNumber: string | null; name: string }) =>
          e.labNumber ? `${e.labNumber} (${e.name})` : e.name;
        if (skipped?.reason === 'running')
          throw new HttpError(
            'invalid_state',
            `${label(skipped)} is running, so it can't be archived. Stop it in the app first; archiving never stops a run.`,
          );
        if (skipped?.reason === 'not_found') throw new HttpError('not_found', 'Strategy not found');
        return {
          strategyId: id,
          archived,
          changed: changed !== undefined,
          message: changed
            ? `${label(changed)} is ${archived ? 'archived' : 'restored'}.`
            : `${skipped ? label(skipped) : 'The strategy'} was already ${archived ? 'archived' : 'not archived'}; nothing changed.`,
        };
      }),
  });
}
const archiveStrategyTool = archiveTool(true);
const unarchiveStrategyTool = archiveTool(false);

// N775 (spec Dec 18 Q4): cancel a queued or running back test, as the run page's Cancel does.
const cancelBacktestTool = tool({
  name: 'cancel_backtest',
  title: 'Cancel a back test',
  description:
    "Cancels a queued or running back test, as the run page's Cancel button does. A queued run is canceled at once; a running one stops at its next checkpoint (get_backtest then shows status canceled). A finished run is refused.",
  scope: 'operate',
  input: z.strictObject({ runId: z.uuid() }),
  run: async (ctx, a) =>
    ctx.tx(async (t) => {
      const run = asJson<BacktestRunDto>(await cancelBacktest(t, ctx.userId, a.runId));
      return {
        runId: run.id,
        status: run.status,
        next:
          run.status === 'canceled'
            ? 'The run is canceled.'
            : 'The run stops at its next checkpoint; get_backtest shows status canceled once it has.',
      };
    }),
});

const createTheoryTool = tool({
  name: 'create_theory',
  title: 'Create a theory',
  description:
    "Registers a new Theory Library entry from structured fields, as the Library's Register form does; the number is issued at once. Codes: timeframeCode and assetClassCode are single letters from the Library conventions (for example timeframe S = swing, asset class S = stocks).",
  scope: 'operate',
  input: registerLibraryEntrySchema,
  run: async (ctx, a) =>
    ctx.tx(async (t) => {
      const entry = await registerLibraryEntry(t, ctx.userId, a);
      return {
        number: entry.registrationNumber,
        name: a.name,
        status: 'registered',
        url: `${ctx.appUrl}/library/${entry.registrationNumber}`,
      };
    }),
});

// Spec Dec 18 P1-1 (N778): live results through the connector. Read only: the
// same rows the Execution pages show, nothing that places, changes or cancels.

const sinceInput = z
  .string()
  .datetime({ offset: true })
  .optional()
  .describe('Only rows at or after this instant (ISO 8601), such as 2026-12-01T00:00:00Z');

/** An account by its id, or by the last four characters of its number (••••4BD4 → 4BD4). */
async function resolveAccount(t: Transaction, ref: string): Promise<string> {
  const wanted = ref
    .trim()
    .replace(/^[•*.\s]+/, '')
    .toUpperCase();
  const accounts = (await listPlatforms(t)).flatMap((p) => p.accounts);
  const found = accounts.filter(
    (a) =>
      a.id === ref.trim() ||
      (wanted.length >= 4 && a.maskedExternalId.toUpperCase().endsWith(wanted)),
  );
  const [only] = found;
  if (only && found.length === 1) return only.id;
  throw new HttpError(
    found.length === 0 ? 'not_found' : 'bad_request',
    found.length === 0
      ? `No account matches "${ref}". get_paper_accounts lists them.`
      : `More than one account matches "${ref}"; give its id.`,
  );
}

const getPositionsTool = tool({
  name: 'get_positions',
  title: 'Get positions',
  description:
    "What the person's strategy runs hold now, one row per run and instrument: quantity (negative is short), average cost, the latest mark and its time (lastPriceStale when the mark is old), market value and unrealized gain. Give strategy for one strategy's runs, account for one account, or neither for everything. The same rows as Execution › Positions.",
  scope: 'read',
  input: z.object({
    strategy: strategyRef.optional(),
    account: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .optional()
      .describe('An account id, or the last four characters of its number'),
  }),
  run: async (ctx, a) =>
    ctx.tx(async (t) => {
      const strategyId = a.strategy ? await resolveStrategy(t, a.strategy) : null;
      const accountId = a.account ? await resolveAccount(t, a.account) : null;
      const rows = (await listPositions(t)).filter(
        (p) =>
          (!strategyId || p.strategyId === strategyId) && (!accountId || p.accountId === accountId),
      );
      return { positions: asJson(rows) };
    }),
});

const listStrategyOrdersTool = tool({
  name: 'list_orders',
  title: 'List orders',
  description:
    "A strategy's orders across its runs, newest first: side, quantity, type, limit, state, filled quantity and average price, and reason (why the broker rejected it, or why the app refused it before sending: those have state rejected and no submittedAt). Read only: nothing here places, changes or cancels an order.",
  scope: 'read',
  input: z.object({
    strategy: strategyRef,
    since: sinceInput,
    limit: z.number().int().min(1).max(200).default(50),
  }),
  run: async (ctx, a) =>
    ctx.tx(async (t) => {
      const strategyId = await resolveStrategy(t, a.strategy);
      const list = await listOrders(t, {
        strategyId,
        since: a.since,
        limit: a.limit,
        includeUnsent: true,
      });
      return { orders: asJson(list.orders), scheduled: asJson(list.scheduled) };
    }),
});

const listFillsTool = tool({
  name: 'list_fills',
  title: 'List fills',
  description:
    "A strategy's fills across its runs, newest first: symbol, side, quantity, price, fee and kind (trade, or expiry, assignment or exercise for options), with the order and cycle each belongs to.",
  scope: 'read',
  input: z.object({
    strategy: strategyRef,
    since: sinceInput,
    limit: z.number().int().min(1).max(500).default(100),
  }),
  run: async (ctx, a) =>
    ctx.tx(async (t) => {
      const strategyId = await resolveStrategy(t, a.strategy);
      return { fills: await listStrategyFills(t, strategyId, { since: a.since, limit: a.limit }) };
    }),
});

const getStrategyPerformanceTool = tool({
  name: 'get_strategy_performance',
  title: 'Get strategy performance',
  description:
    "A strategy's live results across all its runs, as its execution page shows them: cycles, completed, open, win rate, realized net P/L, average net and return per cycle, best, worst and profit factor; open positions with their unrealized gain; each running run with the headline metrics of the latest completed back test of the version it runs, to set beside the live figures. Money in dollars, percentages as numbers.",
  scope: 'read',
  input: z.object({ strategy: strategyRef }),
  run: async (ctx, a) =>
    ctx.tx(async (t) => {
      const id = await resolveStrategy(t, a.strategy);
      const strategy = await getStrategy(t, id);
      const trades = asJson<PerformanceTradeDto[]>(await listCycleTrades(t, { strategyIds: [id] }));
      const stats = strategyRunStats(trades);
      const positions = (await listPositions(t)).filter((p) => p.strategyId === id);
      const cents = (v: string | null) => Math.round(Number(v ?? 0) * 100);
      const unrealized = positions.reduce((s, p) => s + cents(p.unrealized), 0);
      const runs = await listBacktests(t, id, 50, { includeDataVersions: false });
      const latestFor = (versionNo: number | null) =>
        runs.find((r) => r.status === 'completed' && r.metrics && r.versionNo === versionNo) ??
        null;
      return {
        strategy: { id, number: strategy.labNumber, name: strategy.name },
        live: {
          ...stats,
          unrealized: (unrealized / 100).toFixed(2),
          unpricedPositions: positions.filter((p) => p.unrealized === null).length,
        },
        positions: asJson(positions),
        runs: strategy.runs.map((r) => {
          const bt = latestFor(r.versionNo);
          return {
            runtimeId: r.runtimeId,
            status: r.status,
            accountName: r.accountName,
            versionNo: r.versionNo,
            startedAt: r.startedAt.toISOString(),
            startingCapital: r.startingCapital,
            backtest: bt && {
              runId: bt.id,
              finishedAt: bt.finishedAt?.toISOString() ?? null,
              metrics: asJson(bt.metrics),
              outcome: asJson(bt.outcome),
            },
          };
        }),
        url: `${ctx.appUrl}/execution/strategy/${id}`,
      };
    }),
});

const getReconciliationTool = tool({
  name: 'get_reconciliation',
  title: 'Get reconciliation',
  description:
    "An account's close reconciliation against its broker for a session date (YYYY-MM-DD; the latest on or before it, or the latest of all without one): the app's and the broker's equity and cash, the difference, the part explained by options held at cost, instruments whose quantities differ, the close split into cash and per-instrument lines, whether it was flagged, and whether the close is provisional or final.",
  scope: 'read',
  input: z.object({
    account: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .describe('An account id, or the last four characters of its number'),
    date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional()
      .describe('A New York session date, YYYY-MM-DD'),
  }),
  run: async (ctx, a) =>
    ctx.tx(async (t) => {
      const accountId = await resolveAccount(t, a.account);
      return { reconciliation: await accountReconciliation(t, accountId, a.date) };
    }),
});

/** Every tool an agent can call, in the order tools/list gives them. */
export const AGENT_TOOLS: readonly AgentTool[] = [
  searchTheories,
  getTheory,
  listStrategiesTool,
  getStrategyTool,
  listBacktestsTool,
  getBacktestTool,
  screenStocks,
  getPaperAccounts,
  getPositionsTool,
  listStrategyOrdersTool,
  listFillsTool,
  getStrategyPerformanceTool,
  getReconciliationTool,
  getScreenContext,
  createStrategyTool,
  updateStrategyTool,
  runBacktestTool,
  cancelBacktestTool,
  archiveStrategyTool,
  unarchiveStrategyTool,
  createTheoryTool,
];

export const toolByName = (name: string) => AGENT_TOOLS.find((t) => t.name === name);

/** A tool as tools/list describes it (MCP 2025-06-18). */
export function toolListing(t: AgentTool) {
  const inputSchema = z.toJSONSchema(t.input, { io: 'input', unrepresentable: 'any' }) as Record<
    string,
    unknown
  >;
  delete inputSchema.$schema;
  return {
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema,
    annotations: {
      title: t.title,
      readOnlyHint: t.scope === 'read',
      destructiveHint: false,
      idempotentHint: t.scope === 'read',
      openWorldHint: false,
    },
  };
}
