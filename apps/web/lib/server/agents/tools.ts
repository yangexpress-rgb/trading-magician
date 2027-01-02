import {
  BACKTEST_LOOKBACKS,
  DEFAULT_BACKTEST_INPUTS,
  DEFAULT_LOOKBACK_MAX,
  IEX_ERA_TEXT,
  lookbackFits,
  lookbackStart,
  matchingBacktestInterval,
  runOutcome,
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
  type StrategyTryDto,
} from '@tm/contracts';
import {
  createStrategy,
  cancelBacktest,
  getBacktest,
  getLibraryEntry,
  getScreenSnapshot,
  getStrategy,
  strategyStartChecklist,
  listBacktests,
  listBacktestTrades,
  listCycleTrades,
  listTries,
  accountReconciliation,
  listLibraryEntries,
  listPlatforms,
  listStrategies,
  loadPersonEntitlement,
  loadStrategyRow,
  loadUsage,
  loadValidationContext,
  registerLibraryEntry,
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
  LIBRARY_CATEGORIES,
  LIBRARY_STATUSES,
  nyDate,
  registerLibraryEntrySchema,
  STRATEGY_STATUSES,
  type StrategyDefinition,
  type ValidationResult,
  initialCapitalSchema,
  volTargetSummary,
} from '@tm/domain';
import { earlyHourlyBarsNote } from '@/lib/backtest-text';
import { describeIssueLocation, type SymbolLookup } from '@tm/domain/strategy-text';
import { z } from 'zod';
import { buildCycles, cycleCounts } from '@/lib/backtest-cycles';
import { strategyRunStats } from '@/lib/strategy-run-stats';
import { HttpError } from '../api-errors';
import { queueBacktest } from '../backtest-start';
import { agentMetrics, agentRun, agentTry, WITHHELD } from './no-market-data';
import { PATTERN_TOOLS } from './pattern-tools';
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
 *
 * N964 (ADR 0246): no tool returns Alpaca market data or anything built from it: no
 * screener, positions, orders or fills, no prices or dollar amounts, and back tests in
 * whole-run percentages and counts only (see no-market-data.ts).
 *
 * N979 (ADR 0249): read tools for discovery runs, saved events, the index outlook record, model
 * and study reports and the Setup tab, on the same line (pattern-tools.ts, pattern-shapes.ts).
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

/** N964: the start checklist without the budget check's amounts, which come from equity. */
function withoutAmounts<T extends { id: string; state: string; detail: string }>(items: T[]): T[] {
  return items.map((i) =>
    i.id === 'allocation' && i.state !== 'not_applicable'
      ? {
          ...i,
          detail:
            i.state === 'pass'
              ? 'The allocation fits the account budget.'
              : 'The allocation does not fit the account budget. The Start dialog in the app shows the amounts.',
        }
      : i,
  );
}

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
        // N964: whole-run figures only.
        latestBacktest: s.latestBacktest && {
          runId: s.latestBacktest.runId,
          status: s.latestBacktest.status,
          netReturnPct: s.latestBacktest.netReturnPct,
          finishedAt: s.latestBacktest.finishedAt?.toISOString() ?? null,
          dataEra: s.latestBacktest.dataEra,
          vsSpy: s.latestBacktest.vsSpy && {
            differencePct: s.latestBacktest.vsSpy.differencePct,
            // N982: the t value grouped by entry month is a ratio, not a price.
            t: s.latestBacktest.vsSpy.t,
            trades: s.latestBacktest.vsSpy.trades,
          },
        },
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
          : detail.volTarget
            ? volTargetSummary(detail.volTarget, (i) => symbol(i) ?? i)
            : strategySummary(detail.definition, symbol),
        validation: readableValidation(validation, detail.definition),
        // N994: a vol-target allocation's own document (the one create_strategy and
        // update_strategy take); `definition` is its run carrier. Its current target leverage
        // is built from prices, so it is not returned here (N964): the app's page shows it.
        definition: detail.volTarget ?? detail.definition,
        // N781 (spec Dec 18 P1-2): a state machine's own limits, which its run carrier
        // (`definition`) leaves out; the runs are held to these.
        ...(detail.machine ? { stateMachineRisk: detail.machine.risk } : {}),
        // N781 (spec Dec 18 P1-3): the pre-start checklist for a start on its own account.
        // N964: the budget check's words carry the account's equity, built from Alpaca prices.
        startChecklist: withoutAmounts(await strategyStartChecklist(t, id)),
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
    'A strategy\'s back test runs, newest first: status, inputs, where it ran and its whole-run figures. metrics holds percentages and counts only (net and gross return %, max drawdown %, win rate %, average exposure %, cycles, orders, fills; perTrade: closed trades, average return per trade % and median hold in days); vsSpy is the trades less SPY over the same days, % a trade, with its t value grouped by entry month (null under 20 trades or 6 months) and the trades it counts. No prices, dollar amounts or per-trade rows: those come from Alpaca market data, which AI tools may not read (N964); the app shows them. outcome.outcome is "traded", "no_trades" (0 fills) or "orders_rejected"; outcome.reason says it in words. A failed run has failure: cause (stopped_responding, data or engine), causeText, attempts, retried. provenance says where its data came from. supersededBy names the later run with the same rules and inputs, whose figures stand in place of this one\'s. atOnce gives how many of the person’s back tests are waiting or running and how many may be at once. ranOn is the runner that ran it (such as "Railway staging worker" or "Mac Studio") and ranCommit the engine commit; runnerCommit the Mac Studio companion\'s commit when it differs; claimedUnder the "Back tests run on" setting it was claimed under; storeVersion and dataThrough the Mac Studio store version and last day read. A queued run has waitingFor: studio or studio_offline (the Mac Studio has not been in contact for 35 minutes), else null. runNote is a correction to what a run recorded; null for nearly every run.',
  scope: 'read',
  input: z.object({ strategy: strategyRef }),
  run: async (ctx, a) =>
    ctx.tx(async (t) => {
      const id = await resolveStrategy(t, a.strategy);
      const runs = await listBacktests(t, id, 20, { includeDataVersions: false });
      // N785 (spec Dec 18 P2-6): the person's limit on back tests at once, and their use of it.
      const [entitlement, usage] = [await loadPersonEntitlement(t), await loadUsage(t)];
      return {
        strategyId: id,
        atOnce: {
          waitingOrRunning: usage.concurrentBacktests,
          allowed: entitlement.limits.concurrentBacktests,
        },
        runs: asJson<BacktestRunSummaryDto[]>(runs).map(agentRun),
      };
    }),
});

const getTriesTool = tool({
  name: 'get_tries',
  title: "Get a strategy's tries",
  description:
    'A strategy\'s tries ledger (Strategy Tune "What if", N1006): each change tried against it as a copy, newest first, with its status (running, scored, failed; study tries are recorded by hand) and, once scored, the verdict (better, worse, no_difference, too_small_to_tell, too_few) and its sentence. Both versions run once over 2016-01-04 to 2024-12-31 (sealed years are not read); only 2019 on is scored, with and without 2020: trades, average return %, vs SPY % a trade and its t grouped by entry month, net return % and worst drawdown % over those years, and the copy less the current version month by month with its t and the smallest improvement the comparison can show. purpose is try (a declared change scored to be kept or dropped) or diagnosis (a look that changed nothing); tries and looks made outside the app are entered by hand (kind study) with the years they read and their outcome in words. count is the declared tries counted against this strategy (a What if whose runs were refused or failed before either gave a result saw nothing and is not counted: counted false), looks its diagnosis looks (seen years only); seenYears the years its back tests have read (out of fold, not unseen). Percentages and counts only (N964): no prices, trades or equity.',
  scope: 'read',
  input: z.object({ strategy: strategyRef }),
  run: async (ctx, a) =>
    ctx.tx(async (t) => {
      const id = await resolveStrategy(t, a.strategy);
      const ledger = await listTries(t, id);
      return {
        strategyId: id,
        count: ledger.count,
        looks: ledger.looks,
        seenYears: ledger.seenYears,
        tries: asJson<StrategyTryDto[]>(ledger.tries).map(agentTry),
      };
    }),
});

const getBacktestTool = tool({
  name: 'get_backtest',
  title: 'Get a back test',
  description:
    'A back test run: status, inputs (inputs.capitalSource: where its capital came from — override, strategy, allocation, account or default), where it ran, and its whole-run figures: metrics in percentages and counts only (net and gross return %, max drawdown %, win rate %, average exposure %, cycles, orders, fills; perTrade: closed trades, average return per trade %, median hold in days), vsSpy (its trades less SPY over the same days, % a trade, with its t value grouped by entry month: null under 20 trades or 6 months), outcome (traded, no_trades or orders_rejected, with the reason in words) and cycles.counts (filled = closed + openAtEnd, and notFilled). Warnings give their codes and counts. A failed run has failure: its cause and whether it was retried. No cycle rows, prices, dollar amounts, legs, equity curve or the values conditions read: those come from Alpaca market data, which AI tools may not read (N964); url opens the run in the app, which shows them. A queued or running run has no figures yet: call again until status is completed.',
  scope: 'read',
  input: z.object({ runId: z.uuid() }),
  run: async (ctx, a) =>
    ctx.tx(async (t) => {
      const run = asJson<BacktestRunDto>(await getBacktest(t, a.runId));
      // N634: a run before the SIP switch says so in words too.
      // N848: and an hourly run from before the first bar of the day was corrected.
      const notes = [run.dataEra === 'iex' ? IEX_ERA_TEXT : null, earlyHourlyBarsNote(run)].filter(
        (n) => n !== null,
      );
      const summary = {
        ...agentRun(run),
        ...(notes.length ? { dataNote: notes.join(' ') } : {}),
        url: `${strategyUrl(ctx, run.strategyId)}?run=${run.id}`,
        withheld: WITHHELD,
      };
      const { result } = run;
      if (!result) return { ...summary, warnings: [], cycles: { counts: null } };
      // N766: read from the full result, so a run from before it was stored has it too.
      const outcome = run.metrics ? runOutcome({ ...result, metrics: run.metrics }) : null;
      const trades = asJson<BacktestTradeDto[]>(await listBacktestTrades(t, a.runId, ctx.research));
      const counts = cycleCounts(buildCycles(result, trades));
      return {
        ...summary,
        outcome: outcome && {
          outcome: outcome.outcome,
          flags: outcome.flags,
          reason: outcome.reason,
        },
        warnings: (result.warnings ?? []).map((w) => ({ code: w.code, count: w.count })),
        // N731: filled = closed + openAtEnd = metrics.cycles.
        cycles: {
          counts: {
            filled: counts.filled,
            closed: counts.closed,
            openAtEnd: counts.open,
            notFilled: counts.notFilled,
          },
        },
      };
    }),
});

const getPaperAccounts = tool({
  name: 'get_paper_accounts',
  title: 'Get paper accounts',
  description:
    "The person's trading platforms and paper accounts: names, mode, health and which strategies use each. No equity, cash or holdings: those are valued at Alpaca market data prices, which AI tools may not read (N964). Read only: nothing here can change an account.",
  scope: 'read',
  input: z.object({}),
  run: async (ctx) =>
    ctx.tx(async (t) => {
      const platforms = await listPlatforms(t);
      return {
        platforms: platforms.map((p) => ({
          id: p.id,
          name: p.name,
          provider: p.provider,
          environment: p.environment,
          health: p.health,
          accounts: p.accounts.map((acc) => ({
            id: acc.id,
            nickname: acc.nickname,
            account: acc.maskedExternalId,
            mode: acc.mode,
            currency: acc.currency,
            isDefault: acc.isDefault,
            isActive: acc.isActive,
            usedBy: acc.usedBy,
          })),
        })),
      };
    }),
});

const getScreenContext = tool({
  name: 'get_screen_context',
  title: 'Get screen context',
  description:
    "What the person was looking at in Trading Magician when they asked you a question from the app's Ask AI panel: the page, the strategy, theory, back test or symbol on it, with their question. No page text: pages show prices built from Alpaca market data, which AI tools may not read (N964). The prompt names a code such as K7Q2MX9A; leave code out to get their latest snapshot. Snapshots last 24 hours. Look items up with the other tools for full detail.",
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
      // N964: no page text, which can show prices; snapshots saved before it may hold some.
      const { text: _text, ...content } = (snap.content ?? {}) as Record<string, unknown>;
      void _text;
      return { ...snap, content, appUrl: ctx.appUrl };
    }),
});

// ---------------------------------------------------------------------------
// Operate tools

const DEFINITION_HELP =
  'The strategy definition JSON, in the same format get_strategy returns (schemaVersion, trade, entry, exit, execution, risk). Copy the shape of an existing strategy and change it; instrumentId values come from get_strategy or screen_stocks rows. A vol-target allocation is {form: "vol_target", volTargetVersion: 1, initialCapital?, allocation: {baseInstrumentId (1×), leveragedInstrumentId (3×), targetVolPct, volWindow, maxLeverage (0 to 3), cadence "weekly"|"daily", bandPct}, execution, risk} (execution and risk as a state machine has them). Omit it to start from an empty strategy with the default settings.';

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

const getStrategyPerformanceTool = tool({
  name: 'get_strategy_performance',
  title: 'Get strategy performance',
  description:
    "A strategy's live results across all its runs, in counts and percentages: completed cycles, wins, losses, win rate % and average return per completed cycle %; each run's status, account and version, with the whole-run figures of the latest completed back test of the version it runs, to set beside the live ones. No dollar amounts, open positions or open cycles: those come from Alpaca market data, which AI tools may not read (N964); url opens the strategy's execution page, which shows them.",
  scope: 'read',
  input: z.object({ strategy: strategyRef }),
  run: async (ctx, a) =>
    ctx.tx(async (t) => {
      const id = await resolveStrategy(t, a.strategy);
      const strategy = await getStrategy(t, id);
      const trades = asJson<PerformanceTradeDto[]>(await listCycleTrades(t, { strategyIds: [id] }));
      const stats = strategyRunStats(trades);
      const runs = await listBacktests(t, id, 50, { includeDataVersions: false });
      const latestFor = (versionNo: number | null) =>
        runs.find((r) => r.status === 'completed' && r.metrics && r.versionNo === versionNo) ??
        null;
      return {
        strategy: { id, number: strategy.labNumber, name: strategy.name },
        live: {
          completed: stats.completed,
          wins: stats.wins,
          losses: stats.losses,
          winRatePct: stats.winRatePct,
          averageReturnPct: stats.averageReturnPct,
        },
        runs: strategy.runs.map((r) => {
          const bt = latestFor(r.versionNo);
          return {
            runtimeId: r.runtimeId,
            status: r.status,
            accountName: r.accountName,
            versionNo: r.versionNo,
            startedAt: r.startedAt.toISOString(),
            backtest: bt && {
              runId: bt.id,
              finishedAt: bt.finishedAt?.toISOString() ?? null,
              metrics: agentMetrics(asJson(bt.metrics)),
              outcome: bt.outcome && { outcome: bt.outcome.outcome, reason: bt.outcome.reason },
            },
          };
        }),
        url: `${ctx.appUrl}/execution/strategy/${id}`,
        withheld: WITHHELD,
      };
    }),
});

const getReconciliationTool = tool({
  name: 'get_reconciliation',
  title: 'Get reconciliation',
  description:
    "Whether an account's close agreed with its broker for a session date (YYYY-MM-DD; the latest on or before it, or the latest of all without one): whether it was flagged, and whether the close is provisional or final. No equity, cash, differences or instruments: those are valued at Alpaca market data prices or show what the account holds, which AI tools may not read (N964); the app's account page shows them.",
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
      const r = await accountReconciliation(t, accountId, a.date);
      return {
        reconciliation: r && {
          accountId: r.accountId,
          sessionDate: r.sessionDate,
          asOf: r.asOf,
          closeStatus: r.closeStatus,
          closeSource: r.closeSource,
          flagged: r.flagged,
        },
        withheld: WITHHELD,
      };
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
  getTriesTool,
  getPaperAccounts,
  getStrategyPerformanceTool,
  getReconciliationTool,
  getScreenContext,
  // N979 (ADR 0249): Pattern Lab, discovery and the other Patterns pages, read only.
  ...PATTERN_TOOLS,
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
