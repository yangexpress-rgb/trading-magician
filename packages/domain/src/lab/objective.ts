import { z } from 'zod';
import { labHourlyColumns, labIntradayColumns } from './hourly';
import { labColumns } from './library';
import { labDay } from './status';
import { labEventOnWords, labEventProblem, LabEventSource, labEventWatchWords } from './event';

/**
 * Pattern Lab discovery runs (requirements v0.1 §5 L1–L3, §7 V2, §8 U3; P1
 * plan 2026-12-17; N744, ADR 0208). An objective is the only human input to a
 * run: universe, win definition, horizon, costs and the search period. The
 * lockbox (the period the search never sees) is committed on Railway with the
 * objective, with the server's timestamp, before any run can start (Yong's
 * condition, 2026-12-17).
 */

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** The first day of the data lake: the search can't start earlier. */
export const LAB_SEARCH_FIRST_DAY = '2016-01-04';
/** The last day a search may read (O320, Yong 2026-12-17). */
export const LAB_SEARCH_LAST_DAY = '2024-12-31';
/** The lockbox starts at the first session after the search period (O320). */
export const LAB_LOCKBOX_FIRST_DAY = '2025-01-02';
/** Combinations of up to this many conditions (O321). */
export const LAB_MAX_CONDITIONS = 3;
/** Combinations one run may try (O321): half for the search, half for one control run.
 * Each further pooled control run gets the search's half again (Yong 2026-12-17). */
export const LAB_TRIAL_CAP = 50_000;
/** Shuffled control runs pooled for the control bar (the engine's CONTROL_RUNS). */
export const LAB_CONTROL_RUNS = 4;
/** The app's back-test slippage per side, in basis points. */
export const LAB_APP_SLIPPAGE_BPS = 5;

export const LabWin = z.discriminatedUnion('kind', [
  /**
   * Triple barrier as the app's exits trade it: after the entry fill, each
   * close is checked against the target and the stop, and the time limit
   * counts sessions held; the exit fills at the next session's open.
   */
  z.object({
    kind: z.literal('triple_barrier'),
    targetPct: z.number().min(0.5).max(50),
    stopPct: z.number().min(0.5).max(50),
    sessions: z.number().int().min(1).max(60),
  }),
  /** The return from the entry fill to the exit fill `sessions` sessions later. */
  z.object({
    kind: z.literal('forward_return'),
    sessions: z.number().int().min(1).max(60),
  }),
  /**
   * A spike (N900): counted from the entry fill, a close at least `movePct` up within `bars`
   * bars, the fill's own bar the first. No stop: the triple barrier's target and time limit.
   */
  z.object({
    kind: z.literal('spike'),
    movePct: z.number().min(0.5).max(50),
    bars: z.number().int().min(1).max(60),
  }),
]);
export type LabWin = z.infer<typeof LabWin>;

/** The win kinds every ML host knows: a host that names no others is handed only these. */
export const LAB_FIRST_WIN_KINDS: readonly LabWin['kind'][] = ['triple_barrier', 'forward_return'];

/** How many bars of the run's period a label is held at most (the engine's horizon). */
export function labWinBars(win: LabWin): number {
  return win.kind === 'spike' ? win.bars : win.sessions;
}

/** The spike form's default (common design v1 §4): +5% within 3 sessions. */
export const LAB_DEFAULT_SPIKE = { kind: 'spike', movePct: 5, bars: 3 } as const;

/**
 * The bar a run works in (discovery common design v1 §3, N898): `day`, `1h` since N914
 * (regular hours on clock hours, 7 bars a session), `5m` since N915 (78 bars a session) and `1m`
 * since N916 (390 bars a session, on each year's most traded members only). Everything counted
 * in sessions is counted in bars of the period, and for `day` a bar is a session.
 */
export const LAB_PERIODS = ['day', '1h', '5m', '1m'] as const;
export const LabPeriod = z.enum(LAB_PERIODS);
export type LabPeriod = z.infer<typeof LabPeriod>;
/** The periods a run can be asked for today. */
export const LAB_RUNNING_PERIODS: readonly LabPeriod[] = ['day', '1h', '5m', '1m'];
export const LAB_PERIOD_WORDS: Record<LabPeriod, string> = {
  day: 'Day',
  '1h': 'Hour',
  '5m': '5 minutes',
  '1m': '1 minute',
};

/**
 * Where a fold's rules come from (common design v1 §3). Everything after the rules is shared:
 * test-year scoring, the shuffled control, the verdict, the stability gate and the lockbox.
 */
/** The library's column keys (own, `xrank:` and `mkt:`), as the ML host's manifest names them. */
const LAB_DAY_KEYS = new Set(labColumns().map((c) => c.key));
/** The hourly columns' keys (N913): the daily library in hours, the hour, and yesterday's. */
const LAB_HOUR_KEYS = new Set(labHourlyColumns().map((c) => c.key));
/** The 5-minute columns' keys (N915): the same layout in 5-minute bars, `bar` for the hour. */
const LAB_5M_KEYS = new Set(labIntradayColumns('5m').map((c) => c.key));
/** The 1-minute columns' keys (N916): the same layout in 1-minute bars, `minute` for the hour. */
const LAB_1M_KEYS = new Set(labIntradayColumns('1m').map((c) => c.key));
const LAB_COLUMN_KEYS = new Set([
  ...LAB_DAY_KEYS,
  ...LAB_HOUR_KEYS,
  ...LAB_5M_KEYS,
  ...LAB_1M_KEYS,
]);

/** Whether a column key is one of the period's columns. */
export function labPeriodHasColumn(period: LabPeriod, key: string): boolean {
  const keys =
    period === '1h'
      ? LAB_HOUR_KEYS
      : period === '5m'
        ? LAB_5M_KEYS
        : period === '1m'
          ? LAB_1M_KEYS
          : LAB_DAY_KEYS;
  return keys.has(key);
}
/** The cut points a condition may use: tenths, as the engine's rule keys write them. */
export const LAB_TENTHS = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9] as const;

/** One condition of a rule: a feature at or above (`ge`) or at or below (`le`) a training quantile. */
export const LabCondition = z.object({
  column: z.string().refine((c) => LAB_COLUMN_KEYS.has(c), {
    message: 'Not a feature in the library',
  }),
  side: z.enum(['ge', 'le']),
  q: z.number().refine((q) => (LAB_TENTHS as readonly number[]).includes(q), {
    message: 'Use a tenth: 0.1 to 0.9',
  }),
});
export type LabCondition = z.infer<typeof LabCondition>;

/** A named rule: up to three conditions on different features, at least one on the stock itself. */
export const LabNamedRule = z
  .array(LabCondition)
  .min(1)
  .max(LAB_MAX_CONDITIONS)
  .refine((r) => new Set(r.map((c) => c.column)).size === r.length, {
    message: 'Each condition of a rule needs its own feature',
  })
  .refine((r) => r.some((c) => !c.column.startsWith('mkt:')), {
    // A rule of market columns alone picks every stock on its days: its excess is zero.
    message: 'A rule needs at least one condition on the stock itself',
  });
export type LabNamedRule = z.infer<typeof LabNamedRule>;
/** Signs a precursor run may keep a fold (and as many pairs); the form's default is 20. */
export const LAB_MAX_PRECURSOR_KEEP = 50;
export const LAB_DEFAULT_PRECURSOR_KEEP = 20;
/** Rules one named run may test (common design v1 §6). */
export const LAB_MAX_NAMED_RULES = 10;

export const LabSource = z.discriminatedUnion('kind', [
  /** Today's feature screen and beam search. */
  z.object({ kind: z.literal('search') }),
  /**
   * Rules the person names (N899): the same rules in every fold, thresholds from the fold's
   * training rows, scored on every test year. The tries are the rules named.
   */
  z.object({
    kind: z.literal('named'),
    rules: z.array(LabNamedRule).min(1).max(LAB_MAX_NAMED_RULES),
  }),
  /**
   * What came before the winners (N901): per fold, the `keep` signs a win followed most often
   * against the average stock on the same days, near copies counted once, then as many pairs.
   */
  z.object({
    kind: z.literal('precursor'),
    keep: z.number().int().min(1).max(LAB_MAX_PRECURSOR_KEEP),
  }),
  /**
   * After an event I choose (design v3, N968): an exact event from the strategy condition
   * builder, worked out by the app's condition code on Pattern Lab's bars; what came after it.
   */
  LabEventSource,
]);
export type LabSource = z.infer<typeof LabSource>;
export type LabSourceKind = LabSource['kind'];
export const LAB_SOURCE_WORDS: Record<LabSourceKind, string> = {
  search: 'Search combinations',
  precursor: 'What came before the winners',
  named: 'Test rules I name',
  event: 'After an event I choose',
};

export const LabObjective = z
  .object({
    universe: z.literal('sp500'),
    /** Long only at P1 (O323). */
    side: z.literal('long'),
    win: LabWin,
    costs: z.object({ slippageBps: z.number().min(0).max(100) }),
    searchFrom: day,
    searchTo: day,
    /**
     * Left out on objectives stored before N898: they read as `day` and a search. Never given a
     * Zod default, so a stored objective reads back exactly as it was written.
     */
    period: LabPeriod.optional(),
    source: LabSource.optional(),
  })
  .refine((o) => LAB_RUNNING_PERIODS.includes(o.period ?? 'day'), {
    message: 'That bar is not available yet',
    path: ['period'],
  })
  .refine(
    (o) =>
      o.source?.kind !== 'named' ||
      o.source.rules.every((r) => r.every((c) => labPeriodHasColumn(o.period ?? 'day', c.column))),
    { message: "A rule names a feature the run's bar does not have", path: ['source'] },
  )
  // Events run on daily and hourly bars (N971); 5- and 1-minute bars come with step 5 (v3 §9).
  .refine((o) => o.source?.kind !== 'event' || ['day', '1h'].includes(o.period ?? 'day'), {
    message: 'Events run on daily and hourly bars for now; 5-minute and 1-minute bars come later',
    path: ['period'],
  })
  .superRefine((o, ctx) => {
    if (o.source?.kind !== 'event') return;
    const problem = labEventProblem(o.source, o.period ?? 'day');
    if (problem) ctx.addIssue({ code: 'custom', message: problem, path: ['source', 'event'] });
    const window = labWinBars(o.win);
    const want = o.source.on.kind === 'named' ? window : 0;
    if (o.source.cooldown !== want)
      ctx.addIssue({
        code: 'custom',
        message:
          o.source.on.kind === 'named'
            ? `A named instrument counts no new event until the window has passed: ${window} bars`
            : 'Each stock counts the first bar the event becomes true, with no wait',
        path: ['source', 'cooldown'],
      });
  })
  .refine((o) => o.searchFrom >= LAB_SEARCH_FIRST_DAY, {
    message: `The search can't start before ${labDay(LAB_SEARCH_FIRST_DAY)}`,
    path: ['searchFrom'],
  })
  .refine((o) => o.searchTo <= LAB_SEARCH_LAST_DAY, {
    message: `The search must end by ${labDay(LAB_SEARCH_LAST_DAY)}; later days are the lockbox`,
    path: ['searchTo'],
  })
  .refine((o) => o.searchFrom < o.searchTo, {
    message: 'The search period must start before it ends',
    path: ['searchTo'],
  });
export type LabObjective = z.infer<typeof LabObjective>;

/** The default objective (§11, Yong 2026-12-17): S&P 500 daily, +6% / −4% / 10 sessions, app costs. */
export const LAB_DEFAULT_OBJECTIVE: LabObjective = {
  universe: 'sp500',
  side: 'long',
  win: { kind: 'triple_barrier', targetPct: 6, stopPct: 4, sessions: 10 },
  costs: { slippageBps: LAB_APP_SLIPPAGE_BPS },
  searchFrom: LAB_SEARCH_FIRST_DAY,
  searchTo: LAB_SEARCH_LAST_DAY,
  period: 'day',
  source: { kind: 'search' },
};

const COLUMN_LABELS = new Map([
  ...labIntradayColumns('1m').map((c) => [c.key, c.label] as const),
  ...labIntradayColumns('5m').map((c) => [c.key, c.label] as const),
  ...labHourlyColumns().map((c) => [c.key, c.label] as const),
  ...labColumns().map((c) => [c.key, c.label] as const),
]);

/** "Return over n bars (n 1) in the top 10%" (training quantile, per fold). */
export function labConditionLine(c: LabCondition): string {
  const label = COLUMN_LABELS.get(c.column) ?? c.column;
  return c.side === 'ge'
    ? `${label} in the top ${Math.round((1 - c.q) * 100)}%`
    : `${label} in the bottom ${Math.round(c.q * 100)}%`;
}

/** The run's period, `day` when the objective predates N898. */
export function labObjectivePeriod(o: Pick<LabObjective, 'period'>): LabPeriod {
  return o.period ?? 'day';
}

/** The run's source of rules, a search when the objective predates N898. */
export function labObjectiveSource(o: Pick<LabObjective, 'source'>): LabSource {
  return o.source ?? { kind: 'search' };
}

/** "Search combinations, daily bars": the run's type and bar in words. */
export function labRunTypeLine(o: Pick<LabObjective, 'period' | 'source'>): string {
  const p = labObjectivePeriod(o);
  const bar = {
    day: 'daily bars',
    '1h': 'hourly bars',
    '5m': '5-minute bars',
    '1m': '1-minute bars',
  }[p];
  return `${LAB_SOURCE_WORDS[labObjectiveSource(o).kind]}, ${bar}`;
}

/**
 * What this build's engine runs, sent by the ML host when it asks for runs (N898): the cloud
 * hands a run only to a host that knows its period, source and win.
 */
export const LAB_ENGINE_KNOWS = {
  periods: [...LAB_RUNNING_PERIODS],
  sources: Object.keys(LAB_SOURCE_WORDS) as LabSourceKind[],
  wins: [...LAB_FIRST_WIN_KINDS, 'spike'] as LabWin['kind'][],
};

const num = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0+$/, ''));
const UNIVERSE_WORDS: Record<LabObjective['universe'], string> = { sp500: 'S&P 500' };

/** What a run's holding is counted in: sessions on daily bars, the run's own bars intraday (N950). */
const HOLD_UNIT: Record<LabPeriod, string> = {
  day: 'sessions',
  '1h': 'hourly bars',
  '5m': '5-minute bars',
  '1m': '1-minute bars',
};

/** The bar an order fills at the open of, after a signal (N950). */
const FILL_BAR: Record<LabPeriod, string> = {
  day: "the next session's open",
  '1h': "the next hourly bar's open",
  '5m': "the next 5-minute bar's open",
  '1m': "the next 1-minute bar's open",
};

/** "S&P 500 stocks that gain 6% before they lose 4%, within 10 sessions" (bars on intraday runs). */
export function labObjectiveLine(
  o: Pick<LabObjective, 'universe' | 'win' | 'period'> & Partial<Pick<LabObjective, 'source'>>,
): string {
  const u = UNIVERSE_WORDS[o.universe];
  const w = o.win;
  const unit = HOLD_UNIT[labObjectivePeriod(o)];
  // The event form (v3 §3.5): "After the event on QQQ, watched on QQQ: a close at least 3% up …".
  if (o.source?.kind === 'event') {
    const s = o.source;
    const head = `After the event on ${labEventOnWords(s.on)}, ${labEventWatchWords(s.on, s.watch)}`;
    if (w.kind === 'spike')
      return `${head}: a close at least ${num(w.movePct)}% up within ${w.bars} ${unit} of buying`;
    if (w.kind === 'triple_barrier')
      return `${head}: a gain of ${num(w.targetPct)}% before a loss of ${num(w.stopPct)}%, within ${w.sessions} ${unit}`;
    return `${head}: the return over the next ${w.sessions} ${unit}`;
  }
  if (w.kind === 'spike')
    return `${u} stocks that close at least ${num(w.movePct)}% up within ${w.bars} ${unit} of buying`;
  if (w.kind === 'triple_barrier')
    return `${u} stocks that gain ${num(w.targetPct)}% before they lose ${num(w.stopPct)}%, within ${w.sessions} ${unit}`;
  return `${u} stocks' return over the next ${w.sessions} ${unit}`;
}

/** The cost and fill assumptions, in words; intraday runs fill at the next bar's open (N950). */
export function labCostsLine(o: Pick<LabObjective, 'costs' | 'period'>): string {
  const period = labObjectivePeriod(o);
  const overnight =
    period === 'day' ? '' : ' A holding can run on past the close into the next session.';
  return `Buys at ${FILL_BAR[period]} after the signal, sells at the open after an exit; ${num(o.costs.slippageBps)} bps slippage each way, as the app's back tests.${overnight}`;
}

/* ---------- Runs ---------- */

export const LAB_RUN_STATUSES = [
  'requested',
  'received',
  'running',
  'done',
  'failed',
  'cancelled',
] as const;
export type LabRunStatus = (typeof LAB_RUN_STATUSES)[number];

/** Where a running run is, in the order a run passes through. */
export const LAB_RUN_STAGES = [
  'preparing',
  'labelling',
  'screening',
  'searching',
  'control',
  'validating',
  'reporting',
] as const;
export type LabRunStage = (typeof LAB_RUN_STAGES)[number];

const STAGE_WORDS: Record<LabRunStage, string> = {
  preparing: 'Preparing the data',
  labelling: 'Marking each bar as a win or not',
  screening: 'Finding the features that matter',
  searching: 'Searching combinations',
  control: 'Running the control search on shuffled outcomes',
  validating: 'Checking results out of sample',
  reporting: 'Writing the report',
};

/**
 * What the ML host sends while a run moves (O316: on each change of state,
 * N744). The cloud keeps the latest on the run's row.
 */
export const LabRunStatePush = z.object({
  runId: z.uuid(),
  madeAt: z.iso.datetime(),
  status: z.enum(['received', 'running', 'failed']),
  stage: z.enum(LAB_RUN_STAGES).nullable(),
  /** Progress within the stage, e.g. combinations tried of the cap. */
  progress: z.object({ done: z.number().int().min(0), total: z.number().int().min(0) }).nullable(),
  /** One plain line for the run page. */
  message: z.string().max(300).nullable(),
  error: z.string().max(500).nullable(),
});
export type LabRunStatePush = z.infer<typeof LabRunStatePush>;

/** A run as the ML host receives it (fetch kind `lab_runs`). */
export const LabRunSpec = z.object({
  id: z.uuid(),
  runNo: z.number().int().min(1),
  objective: LabObjective,
  lockbox: z.object({ from: day, to: day, committedAt: z.iso.datetime() }),
  seed: z.number().int().min(0),
  trialCap: z.number().int().min(1),
  maxConditions: z.number().int().min(1).max(5),
  requestedAt: z.iso.datetime(),
  /**
   * Set when the run repeats a finished one to time or check the ML host (N807): the host
   * reads that run's own labels and keeps the trials apart from the discovery ledger.
   */
  benchmarkOf: z.object({ id: z.uuid(), runNo: z.number().int().min(1) }).optional(),
});
export type LabRunSpec = z.infer<typeof LabRunSpec>;

export interface LabRunView {
  status: LabRunStatus;
  stage: LabRunStage | null;
  progress: { done: number; total: number } | null;
  message: string | null;
  error: string | null;
}

/** The run's state in one plain line. */
export function labRunStateLine(r: LabRunView): string {
  switch (r.status) {
    case 'requested':
      return 'Waiting for the ML host to pick it up (it checks every 2 minutes while awake).';
    case 'received':
      return r.message
        ? `The ML host has it. ${r.message}`
        : 'The ML host has it and will start shortly.';
    case 'running': {
      const stage = r.stage ? STAGE_WORDS[r.stage] : 'Running';
      const p =
        r.progress && r.progress.total > 0
          ? `: ${r.progress.done.toLocaleString('en-US')} of ${r.progress.total.toLocaleString('en-US')}`
          : '';
      return `${stage}${p}.${r.message ? ` ${r.message}` : ''}`;
    }
    case 'done':
      return 'Finished.';
    case 'failed':
      return `Stopped with an error: ${r.error ?? 'no reason given'}`;
    case 'cancelled':
      return 'Cancelled.';
  }
}

export const LAB_RUN_STATUS_WORDS: Record<LabRunStatus, string> = {
  requested: 'Waiting',
  received: 'Received',
  running: 'Running',
  done: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled',
};
