'use client';

import { TWO_DECIMALS } from '@tm/domain';
import {
  ALPACA_FIRST_DAY,
  BACKTEST_LOOKBACK_NAMES,
  BACKTEST_LOOKBACKS,
  DEFAULT_BACKTEST_INPUTS,
  DEFAULT_LOOKBACK_MAX,
  lookbackFits,
  lookbackStart,
  massTestDefaultEnd,
  massTestLengths,
  massTestPeriods,
  MASS_TEST_DEFAULTS,
  MASS_TEST_MAX_RUNS,
  MASS_TEST_MIN_RUNS,
  matchingBacktestInterval,
  runOutcome,
  type BacktestInputs,
  type BacktestInterval,
  type BacktestLookback,
  groupTraceable,
  traceable,
} from '@tm/backtest';
import type { MachineDefinition, StrategyDefinition } from '@tm/domain';
import {
  ApiError,
  type BacktestRunDto,
  type BacktestRunSummaryDto,
  type BacktestTradeDto,
  type StartBacktestRequest,
  type StartMassTestRequest,
} from '@tm/contracts';
import {
  addDays,
  capitalOf,
  DEFAULT_INITIAL_CAPITAL,
  groupMembersAsOf,
  initialCapitalProblem,
  nyDate,
  stockGroup,
} from '@tm/domain';
import { Alert, Badge, Button, Card, cx, SelectField, TextField, Stat } from '@tm/ui';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { moneyColumn, numberColumn, textColumn } from '@/components/list/columns';
import { LayoutList } from '@/components/list/layout-list';
import { Pager } from '@/components/list/pager';
import { dayIn, type ListColumn } from '@/lib/list-table';
import { LineChart } from '@/components/line-chart';
import { AgainstMarket, waitsForMarket } from '@/components/strategy/against-market';
import { BacktestCycles } from '@/components/strategy/backtest-cycles';
import { PhaseReports, SelectionRounds } from '@/components/strategy/backtest-detail';
import { SessionTrace } from '@/components/strategy/session-trace';
import { HintedCheck } from '@/components/hinted-check';
import { StateTotals, StaysTable, TransitionsTable } from '@/components/strategy/machine-report';
import { ProcessBacktestReport } from '@/components/strategy/process-backtest-report';
import { cycleAnchor, ProcessCyclesSection } from '@/components/strategy/process-cycles-ledger';
import {
  buildProcessLedger,
  positionsInCycleWords,
  processAssumptions,
  processMetricTiles,
  type ProcessCycle,
} from '@/lib/process-cycles';
import { PositionTimeline, StoredPositionTimeline } from '@/components/strategy/position-timeline';
import { endBookOf } from '@/lib/backtest-cycles';
import { apiClient } from '@/lib/api-client';
import {
  barsFromStrategy,
  activeRunText,
  atOnceText,
  describeRun,
  dataQualityLines,
  rerunInputs,
  failureText,
  formatDay,
  formatMarketTime,
  formatMoney,
  formatPct,
  formatSignedMoney,
  isActive,
  membersAsOfText,
  membershipText,
  metricTiles,
  orderedWarnings,
  PER_TRADE_LABELS,
  EARLY_HOURLY_BARS_TEXT,
  earlyHourlyBarsNote,
  ranOnText,
  spyLine,
  WAITING_TEXT,
  RUN_STATUS,
  thin,
  withOutcome,
} from '@/lib/backtest-text';
import { ADJUSTMENT_LABELS } from '@/lib/strategy-text';
import { Signed, TileValue } from '@/components/signed';
import { DataEraBadge } from '@/components/strategy/data-era-badge';

/**
 * Back Test inputs, run status, history and results (Design v1.0 §7.1, §7.3).
 * Runs are queued on the server and picked up by the worker, so the panel
 * polls an active run until it finishes.
 */

const POLL_MS = 1000;
const MARKET_POLL_MS = 4000;
/** N995: several active runs (a Mass Test) are polled together, less often. */
const MASS_POLL_MS = 3000;
const MARKET_WAIT_MS = 5 * 60_000;

/** A completed Mass Test run whose SPY and QQQ comparison has not landed yet. */
function awaitingMarket(r: BacktestRunSummaryDto): boolean {
  return (
    r.massTest !== null &&
    r.status === 'completed' &&
    r.vsMarket === null &&
    r.finishedAt !== null &&
    Date.now() - Date.parse(r.finishedAt) < MARKET_WAIT_MS
  );
}

export interface BacktestsState {
  runs: BacktestRunSummaryDto[] | null;
  loadError: string | null;
  selected: { run: BacktestRunDto; trades: BacktestTradeDto[] | null } | null;
  /**
   * The run picked to show, which can be ahead of `selected` while its results
   * load (N704): the list marks it at once, and the old results step aside.
   */
  selectedId?: string | null;
  active: BacktestRunSummaryDto | undefined;
  select: (runId: string) => void;
  start: (inputs: StartBacktestRequest) => Promise<void>;
  cancel: (runId: string) => Promise<void>;
  /** N995 (ADR 0257): queues a Mass Test set; its runs join the list. */
  startMassTest: (request: StartMassTestRequest) => Promise<void>;
  /** N995: stops a set's runs that have not finished. */
  cancelMassTest: (massTestId: string) => Promise<void>;
}

export function useBacktests(strategyId: string): BacktestsState {
  const [runs, setRuns] = useState<BacktestRunSummaryDto[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selected, setSelected] = useState<BacktestsState['selected']>(null);

  useEffect(() => {
    let cancelled = false;
    apiClient.backtests.list(strategyId).then(
      ({ runs: list }) => {
        if (cancelled) return;
        setRuns(list);
        setSelectedId((id) => id ?? list[0]?.id ?? null);
      },
      () => !cancelled && setLoadError('Could not load back tests.'),
    );
    return () => {
      cancelled = true;
    };
  }, [strategyId]);

  const active = runs?.find((r) => isActive(r.status));
  // N995: a Mass Test's runs wait and run together, so every active run is polled.
  // A finished Mass Test run is set against SPY and QQQ a few seconds after it
  // completes, so it stays polled until that lands (at most five minutes).
  const activeKey = (runs ?? [])
    .filter((r) => isActive(r.status) || awaitingMarket(r))
    .map((r) => r.id)
    .join(',');
  // Counts polls, so the next one follows even when nothing changed.
  const [pollTick, setPollTick] = useState(0);

  // Poll the active runs until they finish.
  useEffect(() => {
    if (!activeKey) return;
    let cancelled = false;
    const ids = activeKey.split(',');
    const timer = setTimeout(
      () => {
        void Promise.all(
          ids.map((id) =>
            apiClient.backtests.get(id).then(
              (run) => run,
              () => null,
            ),
          ),
        ).then((fresh) => {
          if (cancelled) return;
          const byId = new Map(fresh.flatMap((r) => (r ? [[r.id, r] as const] : [])));
          setRuns((list) => list?.map((r) => byId.get(r.id) ?? r) ?? null);
          setPollTick((n) => n + 1);
        });
      },
      ids.length > 1 ? MASS_POLL_MS : POLL_MS,
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [activeKey, pollTick]);

  // Load the selected run's results once it has finished.
  const selectedSummary = runs?.find((r) => r.id === selectedId);
  const selectedStatus = selectedSummary?.status;
  useEffect(() => {
    if (!selectedId || !selectedStatus) {
      setSelected(null);
      return;
    }
    let cancelled = false;
    if (isActive(selectedStatus)) {
      setSelected(null);
      return;
    }
    Promise.all([
      apiClient.backtests.get(selectedId),
      selectedStatus === 'completed'
        ? apiClient.backtests.trades(selectedId).then((t) => t.trades)
        : Promise.resolve(null),
    ]).then(
      ([run, trades]) => !cancelled && setSelected({ run, trades }),
      () => !cancelled && setLoadError('Could not load the back test results.'),
    );
    return () => {
      cancelled = true;
    };
  }, [selectedId, selectedStatus]);

  // N883: the comparison with the market follows a few seconds after the run itself.
  useEffect(() => {
    if (!selected || !waitsForMarket(selected.run)) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      apiClient.backtests.get(selected.run.id).then(
        (run) => !cancelled && setSelected((s) => (s && s.run.id === run.id ? { ...s, run } : s)),
        () => undefined,
      );
    }, MARKET_POLL_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [selected]);

  const start = useCallback(
    async (inputs: StartBacktestRequest) => {
      const run = await apiClient.backtests.start(strategyId, inputs);
      setRuns((list) => [run, ...(list ?? [])]);
      setSelectedId(run.id);
    },
    [strategyId],
  );

  const cancel = useCallback(async (runId: string) => {
    const run = await apiClient.backtests.cancel(runId);
    setRuns((list) => list?.map((r) => (r.id === run.id ? run : r)) ?? null);
  }, []);

  const startMassTest = useCallback(
    async (request: StartMassTestRequest) => {
      const set = await apiClient.backtests.startMassTest(strategyId, request);
      setRuns((list) => [...set.runs, ...(list ?? [])]);
      setSelectedId(set.runs[0]?.id ?? null);
    },
    [strategyId],
  );

  const cancelMassTest = useCallback(async (massTestId: string) => {
    const { runs: updated } = await apiClient.backtests.cancelMassTest(massTestId);
    const byId = new Map(updated.map((r) => [r.id, r]));
    setRuns((list) => list?.map((r) => byId.get(r.id) ?? r) ?? null);
  }, []);

  return {
    runs,
    loadError,
    selected,
    selectedId,
    active,
    select: setSelectedId,
    start,
    cancel,
    startMassTest,
    cancelMassTest,
  };
}

// ---------------------------------------------------------------------------
// Inputs

type MoneyKey =
  | 'adjustment'
  | 'slippageBps'
  | 'commissionPerShare'
  | 'commissionMin'
  | 'maxVolumePct'
  | 'borrowRatePct';
type FormValues = Record<MoneyKey, string> & {
  /** The day the run counts back from (N234): today unless picked. */
  endDate: string;
  lookback: BacktestLookback;
  /** Whole group, or only the symbols typed (N235). */
  scope: 'all' | 'some';
  symbols: string;
  /** N783: a capital for this run only; empty takes the strategy's (or the fallbacks). */
  capital: string;
};
type FieldErrors = Partial<Record<keyof BacktestInputs | keyof FormValues, string>>;

/** The longest look-back up to a year (a month for 5-minute bars) that the strategy's bars allow (N234, N708). */
function defaultLookback(to: string, interval: BacktestInterval): BacktestLookback {
  const fits = BACKTEST_LOOKBACKS.filter((l) => lookbackFits(to, l, interval));
  const upToYear = fits.filter(
    (l) =>
      BACKTEST_LOOKBACKS.indexOf(l) <= BACKTEST_LOOKBACKS.indexOf(DEFAULT_LOOKBACK_MAX[interval]),
  );
  return upToYear[upToYear.length - 1] ?? '1w';
}

function defaultValues(interval: BacktestInterval): FormValues {
  // The capital is the strategy's own unless this run names one (N783).
  const { interval: _bars, initialCapital: _capital, ...rest } = DEFAULT_BACKTEST_INPUTS;
  void _bars;
  void _capital;
  const today = nyDate(new Date().toISOString());
  return {
    ...rest,
    endDate: today,
    lookback: defaultLookback(today, interval),
    scope: 'all',
    symbols: '',
    capital: '',
  };
}

/**
 * N783 (spec Dec 18 P1-4): what a run without a typed capital starts with. The server
 * decides the fallbacks and the run's summary names the one used.
 */
export function capitalHint(own: string | undefined): string {
  return own
    ? `Empty runs at the strategy's own ${formatCapital(capitalOf({ initialCapital: own }))}. An amount typed here is for this run only; the strategy keeps its own.`
    : `This strategy has no initial capital, so an empty box runs at its allocation (its running run's capital), else its account's equity, else ${formatCapital(DEFAULT_INITIAL_CAPITAL)}. An amount typed here is for this run only.`;
}

const formatCapital = (v: string) =>
  new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    ...TWO_DECIMALS,
  }).format(Number(v));

/** Symbols typed for a run, upper case, in order, once each. */
export function parseSymbols(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/[\s,;]+/)
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean),
    ),
  ];
}

/**
 * The run's dates (N234): the period before the end date. Today's bars are
 * still forming, so a run that ends today reads up to yesterday's close.
 */
export function runDates(
  endDate: string,
  lookback: BacktestLookback,
  today: string,
): { from: string; to: string; endsToday: boolean } {
  const endsToday = endDate >= today;
  const to = endsToday ? addDays(today, -1) : endDate;
  const from = lookbackStart(endsToday ? today : endDate, lookback);
  return { from: from > to ? to : from, to, endsToday };
}

function fieldErrorsFrom(e: unknown): FieldErrors {
  if (!(e instanceof ApiError) || !e.body.issues) return {};
  const out: FieldErrors = {};
  for (const issue of e.body.issues) {
    const raw = issue.path[0];
    // The dates are worked out from End date and Look back.
    const key = raw === 'from' ? 'lookback' : raw === 'to' ? 'endDate' : raw;
    if (typeof key === 'string' && !(key in out)) out[key as keyof FieldErrors] = issue.message;
  }
  return out;
}

/** What to trade as the run's instrument choice sees it (N235). */
interface GroupInfo {
  label: string;
  size: number;
  /** Members by symbol, for a list group; absent for a built-in stock group. */
  symbols?: string[];
  has: (symbol: string) => boolean;
  /** How current a built-in group's members are (O207); absent for a list. */
  asOf?: string;
}

function groupInfo(
  definition: StrategyDefinition | undefined,
  instruments: readonly { id: string; symbol: string }[],
): GroupInfo | undefined {
  const trade = definition?.trade;
  if (trade?.kind !== 'group') return undefined;
  if (trade.universe.type === 'builtin') {
    const group = stockGroup(trade.universe.id);
    return {
      label: group.label,
      size: group.members.size,
      has: (s) => group.members.has(s),
      asOf: membersAsOfText(group.label, groupMembersAsOf(group.id)),
    };
  }
  const symbols = trade.universe.instrumentIds.flatMap((id) => {
    const s = instruments.find((i) => i.id === id)?.symbol;
    return s ? [s.toUpperCase()] : [];
  });
  const set = new Set(symbols);
  return { label: 'the list', size: set.size, symbols: [...set], has: (s) => set.has(s) };
}

export function BacktestInputsForm({
  state,
  blocked,
  definition,
  capital,
  instruments = [],
}: {
  state: BacktestsState;
  /** Why a run can't start now, or null. */
  blocked: string | null;
  /** The rules being tested: they set the bars (N233) and the group (N235). */
  definition?: StrategyDefinition | undefined;
  /** A state machine's saved initial capital (N537); else the rules' own. */
  capital?: string | undefined;
  /** Instruments the editor knows, to name a list group's members. */
  instruments?: readonly { id: string; symbol: string }[] | undefined;
}) {
  const matching = definition ? matchingBacktestInterval(definition) : undefined;
  const interval = matching?.interval ?? DEFAULT_BACKTEST_INPUTS.interval;
  const [values, setValues] = useState<FormValues>(() => defaultValues(interval));
  const today = nyDate(new Date().toISOString());
  // A look-back the strategy's bars can't cover moves to the longest they can.
  useEffect(() => {
    setValues((v) =>
      lookbackFits(v.endDate, v.lookback, interval)
        ? v
        : { ...v, lookback: defaultLookback(v.endDate, interval) },
    );
  }, [interval]);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const hintId = useId();
  // N997 (ADR 0258, Strategy Tune 1a): one traded asset on daily bars can keep a trace.
  const canTrace = !!definition && traceable(definition, interval);
  // N998: a group whose Enter when reads each member is traced as a group.
  const groupTrace = !!definition && !canTrace && groupTraceable(definition, interval);
  const [trace, setTrace] = useState(false);
  // N995 (ADR 0257): the Mass Test's own boxes, always opening at the defaults.
  const [mass, setMass] = useState(() => ({
    ends: massTestDefaultEnd(today),
    runs: String(MASS_TEST_DEFAULTS[interval].runs),
    each: MASS_TEST_DEFAULTS[interval].each as BacktestLookback,
  }));
  useEffect(() => {
    setMass((m) => ({
      ...m,
      runs: String(MASS_TEST_DEFAULTS[interval].runs),
      each: MASS_TEST_DEFAULTS[interval].each,
    }));
  }, [interval]);
  const [massErrors, setMassErrors] = useState<Partial<Record<'ends' | 'runs' | 'each', string>>>(
    {},
  );
  const [massError, setMassError] = useState<string | null>(null);
  const massRuns = Number(mass.runs);
  const massRunsProblem =
    !Number.isInteger(massRuns) || massRuns < MASS_TEST_MIN_RUNS || massRuns > MASS_TEST_MAX_RUNS
      ? `${MASS_TEST_MIN_RUNS} to ${MASS_TEST_MAX_RUNS} runs`
      : null;
  const massEndsProblem = !mass.ends
    ? 'Pick a day'
    : mass.ends > today
      ? 'Choose today or an earlier date'
      : null;
  const massLengths = massTestLengths(mass.ends || today, interval);
  const massEachProblem = massLengths.includes(mass.each)
    ? null
    : `A ${interval === '1d' ? 'daily' : interval === '1h' ? 'hourly' : interval === '5m' ? '5-minute' : '1-minute'} run covers at most ${BACKTEST_LOOKBACK_NAMES[massLengths.at(-1) ?? '1w']}`;
  const massPeriods =
    massRunsProblem || massEndsProblem ? [] : massTestPeriods(mass.ends, mass.each, massRuns);
  const set = (key: keyof FormValues) => (e: { target: { value: string } }) =>
    setValues((v) => ({ ...v, [key]: e.target.value }));

  const group = groupInfo(definition, instruments);
  const picked = group && values.scope === 'some' ? parseSymbols(values.symbols) : [];
  const outside = group ? picked.filter((s) => !group.has(s)) : [];
  const symbolsProblem =
    group && values.scope === 'some'
      ? picked.length === 0
        ? 'Type at least one symbol, or test the whole group'
        : outside.length > 0
          ? `Not in ${group.label}: ${outside.slice(0, 10).join(', ')}`
          : null
      : null;
  const dates = runDates(values.endDate, values.lookback, today);
  // N785 (spec Dec 18 P2-6): how many back tests may wait or run at once, and how many do.
  const [atOnce, setAtOnce] = useState<string | null>(null);
  const activeId = state.active?.id;
  useEffect(() => {
    let cancelled = false;
    apiClient.billing.entitlement().then(
      (e) =>
        !cancelled &&
        setAtOnce(
          atOnceText(
            e.usage.concurrentBacktests,
            e.limits.concurrentBacktests,
            e.adminAllowances.includes('concurrentBacktests'),
          ),
        ),
      () => !cancelled && setAtOnce(null),
    );
    return () => {
      cancelled = true;
    };
  }, [activeId]);
  // N783 (spec Dec 18 P1-4): the strategy's own capital, if it has one; a typed amount
  // replaces it for this run only.
  const ownCapital = capital ?? definition?.initialCapital;
  const typedCapital = values.capital.trim();
  const capitalProblem = typedCapital ? initialCapitalProblem(typedCapital) : null;

  const runBlocked =
    blocked ??
    (state.active ? 'A back test of this strategy is running.' : null) ??
    (symbolsProblem ? 'Fix the instruments to test first.' : null) ??
    (capitalProblem ? 'Fix the capital for this run first.' : null);

  async function run() {
    setBusy(true);
    setError(null);
    setErrors({});
    try {
      await state.start({
        from: dates.from,
        to: dates.to,
        lookback: values.lookback,
        interval,
        adjustment: values.adjustment as BacktestInputs['adjustment'],
        slippageBps: values.slippageBps,
        commissionPerShare: values.commissionPerShare,
        commissionMin: values.commissionMin,
        maxVolumePct: values.maxVolumePct,
        borrowRatePct: values.borrowRatePct,
        ...(group && values.scope === 'some' ? { symbols: picked } : {}),
        ...(typedCapital ? { initialCapital: typedCapital.replace(/,/g, '') } : {}),
        ...((canTrace || groupTrace) && trace ? { trace: true } : {}),
      });
    } catch (e) {
      const fields = fieldErrorsFrom(e);
      setErrors(fields);
      setError(
        e instanceof ApiError
          ? Object.keys(fields).length > 0
            ? 'Some back test inputs need attention.'
            : e.message
          : 'Could not start the back test. Try again.',
      );
    } finally {
      setBusy(false);
    }
  }

  /** The inputs one run and a Mass Test share: everything but the dates. */
  const sharedInputs = () => ({
    interval,
    adjustment: values.adjustment as BacktestInputs['adjustment'],
    slippageBps: values.slippageBps,
    commissionPerShare: values.commissionPerShare,
    commissionMin: values.commissionMin,
    maxVolumePct: values.maxVolumePct,
    borrowRatePct: values.borrowRatePct,
    ...(group && values.scope === 'some' ? { symbols: picked } : {}),
    ...(typedCapital ? { initialCapital: typedCapital.replace(/,/g, '') } : {}),
  });

  const massBlocked =
    runBlocked ??
    massEndsProblem ??
    massRunsProblem ??
    massEachProblem ??
    (massPeriods.length < 2
      ? `Bars start ${formatDay(ALPACA_FIRST_DAY)}: pick a later end so at least two periods have data.`
      : null);

  async function runMass() {
    setBusy(true);
    setMassError(null);
    setMassErrors({});
    setErrors({});
    try {
      await state.startMassTest({
        ...sharedInputs(),
        ends: mass.ends,
        runs: massRuns,
        each: mass.each,
      });
    } catch (e) {
      const fields = fieldErrorsFrom(e);
      const own: typeof massErrors = {};
      for (const k of ['ends', 'runs', 'each'] as const) {
        const m = (fields as Record<string, string | undefined>)[k];
        if (m) own[k] = m;
      }
      setMassErrors(own);
      setErrors(fields);
      setMassError(
        e instanceof ApiError
          ? Object.keys(fields).length > 0
            ? 'Some Mass Test inputs need attention.'
            : e.message
          : 'Could not start the Mass Test. Try again.',
      );
    } finally {
      setBusy(false);
    }
  }

  const field = (key: MoneyKey, label: string, props: Record<string, string> = {}) => (
    <TextField
      name={`bt-${key}`}
      label={label}
      value={values[key]}
      onChange={set(key)}
      error={errors[key]}
      {...props}
    />
  );

  const toggleSymbol = (symbol: string) =>
    setValues((v) => {
      const list = parseSymbols(v.symbols);
      const next = list.includes(symbol) ? list.filter((s) => s !== symbol) : [...list, symbol];
      return { ...v, symbols: next.join(', ') };
    });

  const massRef = useRef<HTMLFieldSetElement>(null);

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        // Enter inside the Mass Test box starts the set, not a single run.
        if (massRef.current?.contains(document.activeElement)) {
          if (!massBlocked) void runMass();
        } else if (!runBlocked) void run();
      }}
    >
      <fieldset
        ref={massRef}
        className="rounded-md border-2 border-accent p-4"
        disabled={busy}
        data-testid="bt-mass-test"
      >
        <legend className="px-1 text-base font-semibold">Mass Test</legend>
        <p className="mb-3 text-sm text-ink-muted">
          Runs the saved rules over back-to-back periods counting back from Set ends, each as its
          own back test starting with the same capital. Capital, price adjustment, instruments and
          costs come from the boxes below.
        </p>
        <div className="grid-fields-wide gap-3">
          <TextField
            name="bt-mass-ends"
            label="Set ends"
            type="date"
            value={mass.ends}
            max={today}
            onChange={(e) => setMass((m) => ({ ...m, ends: e.target.value }))}
            error={massErrors.ends ?? (mass.ends ? massEndsProblem : null) ?? undefined}
            hint="Dec 31 of last year unless you pick another."
          />
          <TextField
            name="bt-mass-runs"
            label="Runs"
            inputMode="numeric"
            value={mass.runs}
            onChange={(e) => setMass((m) => ({ ...m, runs: e.target.value }))}
            error={massErrors.runs ?? massRunsProblem ?? undefined}
          />
          <SelectField
            name="bt-mass-each"
            label="Each run"
            value={mass.each}
            onChange={(e) => setMass((m) => ({ ...m, each: e.target.value as BacktestLookback }))}
            error={massErrors.each ?? massEachProblem ?? undefined}
          >
            {BACKTEST_LOOKBACKS.map((l) => (
              <option key={l} value={l} disabled={!massLengths.includes(l)}>
                {BACKTEST_LOOKBACK_NAMES[l]}
              </option>
            ))}
          </SelectField>
        </div>
        {massPeriods.length > 0 && (
          <p className="mt-2 text-sm text-content" data-testid="bt-mass-plan">
            {massTestPlanText(massPeriods, massRuns)}
          </p>
        )}
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <Button
            type="button"
            variant="primary"
            className="h-12 min-w-56 px-8 text-base font-semibold"
            disabled={massBlocked !== null || busy}
            onClick={() => void runMass()}
          >
            Mass Test
          </Button>
          {massBlocked && <p className="text-sm text-ink-muted">{massBlocked}</p>}
        </div>
        {massError && (
          <div className="mt-3">
            <Alert>{massError}</Alert>
          </div>
        )}
      </fieldset>
      <fieldset className="mt-4 grid-fields-wide gap-3" disabled={busy}>
        <legend className="sr-only">Back test inputs</legend>
        <TextField
          name="bt-capital"
          label="Capital for this run"
          inputMode="decimal"
          value={values.capital}
          placeholder={ownCapital ? formatCapital(capitalOf({ initialCapital: ownCapital })) : ''}
          onChange={set('capital')}
          error={capitalProblem ?? errors.initialCapital ?? errors.capital}
          hint={capitalHint(ownCapital)}
        />
        <SelectField
          name="bt-adjustment"
          label="Price adjustment"
          value={values.adjustment}
          onChange={set('adjustment')}
          error={errors.adjustment}
        >
          {Object.entries(ADJUSTMENT_LABELS).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </SelectField>
      </fieldset>
      {group && (
        <fieldset className="mt-3 rounded-md border border-line p-3" disabled={busy}>
          <legend className="px-1 text-sm font-medium">Instruments to test</legend>
          <div className="flex flex-wrap gap-4 text-sm">
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="bt-scope"
                value="all"
                checked={values.scope === 'all'}
                onChange={() => setValues((v) => ({ ...v, scope: 'all' }))}
              />
              Whole group ({group.label}, {group.size}{' '}
              {group.size === 1 ? 'instrument' : 'instruments'})
            </label>
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="bt-scope"
                value="some"
                checked={values.scope === 'some'}
                onChange={() => setValues((v) => ({ ...v, scope: 'some' }))}
              />
              Only some of them
            </label>
          </div>
          {group.asOf && <p className="mt-2 text-xs text-ink-muted">{group.asOf}</p>}
          {values.scope === 'some' && (
            <div className="mt-3">
              <TextField
                name="bt-symbols"
                label="Symbols"
                value={values.symbols}
                onChange={set('symbols')}
                placeholder="AAPL, MSFT, NVDA"
                error={errors.symbols ?? symbolsProblem ?? undefined}
                hint={`Separate symbols with commas or spaces. ${
                  picked.length > 0 && !symbolsProblem
                    ? `Tests ${picked.length} of ${group.size}; filters and rankings pick among these only.`
                    : `Any member of ${group.label}.`
                }`}
              />
              {group.symbols && group.symbols.length <= 60 && (
                <div
                  role="group"
                  className="mt-2 flex flex-wrap gap-1"
                  aria-label="Members of the group"
                >
                  {group.symbols.map((s) => {
                    const on = picked.includes(s);
                    return (
                      <button
                        key={s}
                        type="button"
                        aria-pressed={on}
                        onClick={() => toggleSymbol(s)}
                        className={cx(
                          'rounded-full border px-2 py-0.5 text-xs',
                          on
                            ? 'border-info bg-info-soft text-info'
                            : 'border-line text-content hover:bg-surface-2',
                        )}
                      >
                        {s}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </fieldset>
      )}
      <details className="mt-3 rounded-md border border-line p-3">
        <summary className="cursor-pointer text-sm font-medium">Costs and fills</summary>
        <fieldset className="mt-3 grid-fields-wide gap-3" disabled={busy}>
          {field('slippageBps', 'Slippage (basis points)', { inputMode: 'decimal' })}
          {field('commissionPerShare', 'Commission per share (USD)', { inputMode: 'decimal' })}
          {field('commissionMin', 'Minimum commission per fill (USD)', { inputMode: 'decimal' })}
          {field('maxVolumePct', "Largest share of a bar's volume (%)", { inputMode: 'decimal' })}
          {field('borrowRatePct', 'Short borrow cost (% a year)', { inputMode: 'decimal' })}
        </fieldset>
      </details>

      {/* Yong, Jan 1 2027: the single run starts folded; Mass Test leads (N995). */}
      <details className="mt-3 rounded-md border border-line p-3" data-testid="bt-single">
        <summary className="cursor-pointer text-sm font-medium">One back test</summary>
        <div className="mt-3">
          <fieldset className="grid-fields-wide gap-3" disabled={busy}>
            <legend className="sr-only">One back test&apos;s dates</legend>
            <TextField
              name="bt-endDate"
              label="End date"
              type="date"
              value={values.endDate}
              max={today}
              onChange={set('endDate')}
              error={errors.endDate}
              hint="The back test counts back from this day. Today unless you pick another."
            />
            <SelectField
              name="bt-lookback"
              label="Look back"
              value={values.lookback}
              onChange={set('lookback')}
              error={errors.lookback}
            >
              {BACKTEST_LOOKBACKS.map((l) => (
                <option key={l} value={l} disabled={!lookbackFits(values.endDate, l, interval)}>
                  {BACKTEST_LOOKBACK_NAMES[l]}
                </option>
              ))}
            </SelectField>
          </fieldset>
          <dl
            className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm"
            data-testid="bt-plan"
          >
            {atOnce && (
              <>
                <dt className="text-ink-muted">At once</dt>
                <dd className="text-content" data-testid="bt-at-once">
                  {atOnce}
                </dd>
              </>
            )}
            <dt className="text-ink-muted">Dates</dt>
            <dd className="text-content">
              {formatDay(dates.from)} to {formatDay(dates.to)}
              {dates.endsToday && (
                <span className="text-ink-muted">
                  {' '}
                  (today&apos;s bars are still forming, so data ends at the last close)
                </span>
              )}
            </dd>
            <dt className="text-ink-muted">Bars</dt>
            <dd className="text-content">{barsFromStrategy(interval, matching?.finest)}</dd>
            <dt className="text-ink-muted">Data</dt>
            <dd className="text-content">
              Bars from your data feed
              {dates.from < ALPACA_FIRST_DAY && (
                <span className="block text-warn" data-testid="bt-before-feed">
                  Alpaca&apos;s feed has bars only from {formatDay(ALPACA_FIRST_DAY)}. On that feed,
                  a back test gets no data before then and covers only the dates after it.
                </span>
              )}
            </dd>
          </dl>
          {(canTrace || groupTrace) && (
            <div className="mt-3 text-sm" data-testid="bt-trace">
              <HintedCheck
                control={
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={trace}
                    disabled={busy}
                    onChange={(e) => setTrace(e.target.checked)}
                  />
                }
                hint={
                  <span className="text-ink-muted">
                    {groupTrace
                      ? 'Every session’s names entered, met but not funded, and near misses, with their next returns and, on the Mac Studio, their Pattern Lab features, shown under the results. Only you see it; AI tools never read it.'
                      : 'Every session’s prices, holding, Entry readings and stop levels, shown under the results. Only you see it; AI tools never read it.'}
                  </span>
                }
              >
                Keep a session-by-session trace
              </HintedCheck>
            </div>
          )}
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <Button
              type="submit"
              variant="primary"
              disabled={runBlocked !== null || busy}
              aria-describedby={runBlocked ? hintId : undefined}
            >
              Run back test
            </Button>
            {runBlocked && (
              <p id={hintId} className="text-sm text-ink-muted">
                {runBlocked}
              </p>
            )}
          </div>
          {error && (
            <div className="mt-3">
              <Alert>{error}</Alert>
            </div>
          )}
        </div>
      </details>
    </form>
  );
}

/** "5 back tests, Jan 1, 2022 to Dec 31, 2026 (the earliest cut to start Jan 4, 2016)". */
export function massTestPlanText(
  periods: readonly { from: string; to: string; shortened: boolean }[],
  asked: number,
): string {
  const first = periods.at(-1);
  const last = periods[0];
  if (!first || !last) return '';
  const notes = [
    ...(first.shortened ? [`the earliest cut to start ${formatDay(first.from)}`] : []),
    ...(periods.length < asked
      ? [`${asked - periods.length} left out: bars start ${formatDay(ALPACA_FIRST_DAY)}`]
      : []),
  ];
  return `${periods.length} back tests, ${formatDay(first.from)} to ${formatDay(last.to)}${
    notes.length > 0 ? ` (${notes.join('; ')})` : ''
  }.`;
}

// ---------------------------------------------------------------------------
// Status and history

export function RunStatusBadge({ status }: { status: BacktestRunSummaryDto['status'] }) {
  const s = RUN_STATUS[status];
  return <Badge tone={s.tone}>{s.label}</Badge>;
}

/** The active run's progress, announced politely to screen readers. */
export function ActiveRun({ state }: { state: BacktestsState }) {
  const [busy, setBusy] = useState(false);
  const run = state.active;
  return (
    <div role="status" aria-live="polite" className="mt-3 text-sm">
      {run && (
        <div className="flex flex-wrap items-center gap-3 rounded-md bg-surface-2 p-3">
          <RunStatusBadge status={run.status} />
          <span data-testid="backtest-active">
            {activeRunText(run)} {describeRun(run)}
          </span>
          <Button
            size="sm"
            variant="ghost"
            className="ml-auto"
            disabled={busy || run.cancelRequested}
            onClick={async () => {
              setBusy(true);
              try {
                await state.cancel(run.id);
              } finally {
                setBusy(false);
              }
            }}
          >
            {run.cancelRequested ? 'Canceling…' : 'Cancel back test'}
          </Button>
        </div>
      )}
    </div>
  );
}

/** Back tests to a page of the history (it showed the latest 10 before N598). */
const HISTORY_PAGE = 10;

type HistoryRun = NonNullable<BacktestsState['runs']>[number];

/** N802: "Run again Dec 22, 2026, 6:29 AM", in the reader's time zone. */
const supersededText = (by: { createdAt: string }) =>
  `Run again ${new Date(by.createdAt).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })}`;

const netReturn = (r: HistoryRun) => (r.metrics ? Number(r.metrics.netReturnPct) : null);

export function RunHistory({ state }: { state: BacktestsState }) {
  const runs = state.runs ?? [];
  const selectedId = state.selectedId ?? state.selected?.run.id;
  const loading = selectedId !== undefined && selectedId !== state.selected?.run.id;
  const [page, setPage] = useState(1);
  const select = state.select;
  // Every back test is in the list (N598): sorting and filters cover them all.
  const columns = useMemo<ListColumn<HistoryRun>[]>(
    () => [
      {
        id: 'run',
        label: 'Run',
        sortValue: (r) => new Date(r.createdAt).getTime(),
        filter: {
          kind: 'date',
          value: (r) =>
            dayIn(new Date(r.createdAt), Intl.DateTimeFormat().resolvedOptions().timeZone),
        },
        cell: (r) => (
          <>
            <div>{describeRun(r)}</div>
            <div className="text-xs text-ink-muted">
              Started {new Date(r.createdAt).toLocaleString('en-US')}
            </div>
            {r.dataEra === 'iex' && (
              <div className="mt-1">
                <DataEraBadge era={r.dataEra} />
              </div>
            )}
            {earlyHourlyBarsNote(r) && (
              <div className="mt-1" title={EARLY_HOURLY_BARS_TEXT} data-testid="bt-early-hourly">
                <Badge tone="neutral">Before the hourly bar fix</Badge>
              </div>
            )}
            {r.massTest && (
              <div className="mt-1" data-testid="bt-mass-tag">
                <Badge tone="info">
                  Mass test, run {r.massTest.run} of {r.massTest.runs}
                </Badge>
              </div>
            )}
            {r.supersededBy && (
              <div className="mt-1" data-testid="bt-superseded">
                <Badge tone="neutral">Superseded</Badge>{' '}
                <span className="text-xs text-ink-muted">{supersededText(r.supersededBy)}</span>
              </div>
            )}
          </>
        ),
      },
      {
        id: 'status',
        label: 'Status',
        sortValue: (r) => RUN_STATUS[r.status].label,
        filter: {
          kind: 'values',
          value: (r) => r.status,
          label: (v) => RUN_STATUS[v as HistoryRun['status']]?.label ?? v,
        },
        cell: (r) => (
          <>
            <RunStatusBadge status={r.status} />
            {/* N817: while back tests run on the Mac Studio, a queued run says why it waits. */}
            {r.status === 'queued' && r.waitingFor && (
              <div className="mt-1 text-xs text-ink-muted" data-testid="bt-waiting">
                {WAITING_TEXT[r.waitingFor]}
              </div>
            )}
          </>
        ),
      },
      {
        id: 'netReturn',
        label: 'Net return',
        numeric: true,
        sortValue: netReturn,
        filter: { kind: 'number', value: netReturn, pnl: true },
        // N766: a run with no fills reads why, not "0%"; refused orders are named under it.
        cell: (r) =>
          r.metrics ? (
            r.outcome?.flags.includes('no_trades') ? (
              <span className="text-danger" data-outcome={r.outcome.outcome}>
                {r.outcome.reason}
              </span>
            ) : (
              <>
                <Signed value={r.metrics.netReturnPct}>
                  {formatPct(r.metrics.netReturnPct, true)}
                </Signed>
                {r.metrics.stoppedBars && (
                  <div className="text-xs text-ink-muted">
                    {formatPct(r.metrics.stoppedBars.netReturnPctAtZero, true)} with stopped stocks
                    at zero
                  </div>
                )}
                {r.outcome?.reason && (
                  <div className="text-xs text-danger" data-outcome={r.outcome.outcome}>
                    {r.outcome.reason}
                  </div>
                )}
              </>
            )
          ) : (
            '—'
          ),
      },
      {
        id: 'actions',
        label: 'Actions',
        header: <span className="sr-only">Actions</span>,
        cellClassName: 'text-right',
        cell: (r) => (
          <>
            {!isActive(r.status) && r.id !== selectedId && (
              <Button size="sm" variant="ghost" onClick={() => select(r.id)}>
                Show results
              </Button>
            )}
            {r.id === selectedId && (
              <span className="text-xs text-ink-muted">{loading ? 'Loading…' : 'Showing'}</span>
            )}
          </>
        ),
      },
    ],
    [selectedId, select, loading],
  );
  if (runs.length === 0) return null;
  return (
    <section aria-labelledby="bt-history-heading" className="mt-4">
      <h3 id="bt-history-heading" className="mb-2 text-sm font-semibold">
        Back test history
      </h3>
      <LayoutList
        listId="strategy.backtests"
        label="Back test history"
        columns={columns}
        rows={runs}
        rowKey={(r) => r.id}
        page={page}
        pageSize={HISTORY_PAGE}
        footer={(total) => (
          <Pager page={page} total={total} size={HISTORY_PAGE} noun="back tests" onPage={setPage} />
        )}
        rowProps={(r) => ({ 'aria-current': r.id === selectedId ? 'true' : undefined })}
      />
    </section>
  );
}

// ---------------------------------------------------------------------------
// Results

function Section({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="space-y-2">
      <h3 id={id} className="text-base font-semibold">
        {title}
      </h3>
      {children}
    </section>
  );
}

/** The best or worst cycle, linking to its row in the Cycles ledger (§4.1). */
function CycleTile({ label, cycle }: { label: string; cycle: ProcessCycle }) {
  return (
    <Stat
      className="rounded-md border border-line p-3"
      label={label}
      value={
        <Signed value={cycle.net}>{cycle.net === null ? '—' : formatSignedMoney(cycle.net)}</Signed>
      }
      comparison={
        <a className="underline" href={`#${cycleAnchor(cycle.cycle)}`}>
          Cycle {cycle.cycle}
        </a>
      }
    />
  );
}

/** Cycle figures a state-machine run does not have (§2.6), by tile label. */
const MACHINE_NOT_APPLICABLE = new Set(['Win rate', 'Profit factor', 'Cycles']);

export function BacktestResults({
  state,
  machine = null,
  symbol = () => undefined,
}: {
  state: BacktestsState;
  /** A state machine's document, for the Why lines' words (ADR 0124 P3b). */
  machine?: MachineDefinition | null;
  symbol?: (instrumentId: string) => string | undefined;
}) {
  const selected = state.selected;
  if (state.selectedId && selected && selected.run.id !== state.selectedId)
    return (
      <Card>
        <p className="text-sm text-ink-muted" role="status">
          Loading the results of the run you picked…
        </p>
      </Card>
    );
  if (!selected) return null;
  const { run, trades } = selected;
  const interval = run.inputs.interval;
  const report = run.result?.machine;
  const processReport = run.result?.process;
  const stateName = (id: string | null) =>
    id === null ? '' : (report?.states.find((s) => s.id === id)?.name ?? id);
  // Options process runs read by cycle (brief v0.1 P1, N702), from the stored result.
  const ledger =
    processReport && run.result && run.metrics && !report
      ? buildProcessLedger({
          report: processReport,
          fills: run.result.fills,
          equity: run.result.equity,
          initialCapital: run.metrics.initialCapital,
          finalEquity: run.metrics.finalEquity,
        })
      : null;
  // N766: whether the run traded, from its own result (old runs too).
  const outcome =
    run.status === 'completed' && run.result && run.metrics
      ? runOutcome({ ...run.result, metrics: run.metrics })
      : null;
  const warningLines = run.result ? orderedWarnings(run.result.warnings) : [];
  const baseTiles = run.metrics
    ? ledger
      ? processMetricTiles(metricTiles(run.metrics), ledger)
      : metricTiles(run.metrics)
          .filter((t) => !(report && PER_TRADE_LABELS.has(t.label)))
          .map((t) =>
            report && MACHINE_NOT_APPLICABLE.has(t.label)
              ? { label: t.label, value: 'Not applicable', detail: 'State machine' }
              : t,
          )
    : [];
  const tiles = withOutcome(baseTiles, outcome);
  const assumptions =
    run.result && processReport
      ? processAssumptions(run.result.assumptions, run.result.warnings, processReport.sales)
      : (run.result?.assumptions ?? []);
  return (
    <Card aria-labelledby="bt-results-heading">
      <div className="flex flex-wrap items-center gap-2">
        <h2 id="bt-results-heading" className="section-title">
          Back test results
        </h2>
        <RunStatusBadge status={run.status} />
        <DataEraBadge era={run.dataEra} />
        {/* N788: an IEX-era run is one click from the same run on today's data. */}
        {run.dataEra === 'iex' && run.status === 'completed' && (
          <Button
            size="sm"
            variant="secondary"
            disabled={Boolean(state.active)}
            data-testid="bt-rerun-sip"
            onClick={() => void state.start(rerunInputs(run.inputs)).catch(() => undefined)}
          >
            Run again on SIP data
          </Button>
        )}
        {run.status === 'completed' && (
          <a
            href={apiClient.backtests.exportUrl(run.id)}
            download
            className="ml-auto text-sm underline"
          >
            Download trades (CSV)
          </a>
        )}
      </div>
      {/* N802: an earlier run of the same back test says which run's figures stand. */}
      {run.supersededBy && (
        <div className="mt-2" data-testid="bt-superseded-note">
          <Alert tone="warn">
            Superseded. {supersededText(run.supersededBy)}, with the same rules and inputs. Its
            figures replace the ones below.{' '}
            <Button
              size="sm"
              variant="ghost"
              onClick={() => run.supersededBy && state.select(run.supersededBy.id)}
            >
              Show that run
            </Button>
          </Alert>
        </div>
      )}
      {/* N766: refused orders and runs that never traded, before anything else. */}
      {outcome?.reason && (
        <div className="mt-2" data-testid="backtest-outcome">
          <Alert tone={outcome.rejected.length > 0 ? 'danger' : 'warn'}>
            {outcome.reason}
            {outcome.rejected.length > 0 &&
              `. ${warningLines
                .filter((w) => w.kind === 'order')
                .map((w) => `${w.message}${w.count > 1 ? ` (${w.count} times)` : ''}`)
                .join('. ')}.`}
          </Alert>
        </div>
      )}
      {/* A group run's members and the priced subset, never hidden (O208). */}
      {run.result?.membership && (
        <p className="mt-2 text-sm text-content">{membershipText(run.result.membership)}</p>
      )}
      {/* The run's figures and charts show at once; only the run log (finish time, engine and
          data versions, which can be hundreds of feed ids for a group) is collapsed (N736,
          supersedes N170's collapsed Run summary). */}
      <div className="mt-3">
        <p className="text-sm">{describeRun(run)}</p>
        {/* N788 (spec Dec 18 P2-9): one provenance label per run. */}
        {run.provenance && (
          <p className="text-xs text-ink-muted" data-testid="bt-provenance">
            Data: {run.provenance.label}
          </p>
        )}
        {/* N812: which runner ran it and the code commit it ran, kept after it finishes. */}
        {run.status !== 'queued' && (
          <p className="text-xs text-ink-muted" data-testid="bt-ran-on">
            {ranOnText(run)}
          </p>
        )}
        {/* N836: a correction to what the run recorded; the record itself is never rewritten. */}
        {run.runNote && (
          <p className="text-xs text-ink-muted" data-testid="bt-run-note">
            Note: {run.runNote}
          </p>
        )}
        {/* N848: an hourly run from before the first bar was corrected keeps its result. */}
        {earlyHourlyBarsNote(run) && (
          <p className="text-xs text-ink-muted" data-testid="bt-hourly-note">
            Note: {earlyHourlyBarsNote(run)}
          </p>
        )}
        {run.result?.dataQuality && (
          <details className="mt-1 text-xs text-ink-muted" data-testid="bt-data-quality">
            <summary className="cursor-pointer">Data quality</summary>
            <ul className="mt-1 list-disc pl-5">
              {dataQualityLines(run.result.dataQuality).map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
          </details>
        )}
        <details className="mt-1 text-xs text-ink-muted">
          <summary className="cursor-pointer">
            Run log
            {run.dataVersions.length > 0 &&
              ` · ${run.dataVersions.length} data ${run.dataVersions.length === 1 ? 'source' : 'sources'}`}
          </summary>
          <p className="mt-1 break-words">
            {[
              run.finishedAt && `Finished ${new Date(run.finishedAt).toLocaleString('en-US')}`,
              run.engineVersion && `Engine ${run.engineVersion}`,
              run.dataVersions.length > 0 && `Data ${run.dataVersions.join(', ')}`,
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
        </details>

        {run.status === 'completed' && run.metrics && run.result && (
          <div className="mt-3 grid gap-6 lg:grid-cols-[minmax(0,1fr)_18rem]">
            <div className="min-w-0 space-y-6">
              <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                {tiles.map((t) => (
                  <Stat
                    key={t.label}
                    className="rounded-md border border-line p-3"
                    label={t.label}
                    value={<TileValue tile={t} />}
                    comparison={t.detail}
                  />
                ))}
                {ledger?.summary.best && (
                  <CycleTile label="Best cycle" cycle={ledger.summary.best} />
                )}
                {ledger?.summary.worst && (
                  <CycleTile label="Worst cycle" cycle={ledger.summary.worst} />
                )}
              </dl>

              <AgainstMarket run={run} />

              {run.result.equity.length > 0 && <Charts run={run} />}
            </div>

            <aside aria-labelledby="bt-assumptions-heading" className="space-y-2 text-sm">
              <h3 id="bt-assumptions-heading" className="text-base font-semibold">
                Assumptions
              </h3>
              <ul className="list-disc space-y-1 pl-5">
                {assumptions.map((a) => (
                  <li key={a}>{a}</li>
                ))}
              </ul>
              <p className="text-xs text-ink-muted">Sharpe ratio: {run.result.sharpeMethod}</p>
            </aside>
          </div>
        )}
      </div>

      {run.status === 'failed' && (
        <div className="mt-3">
          <Alert>{run.error ?? 'The back test failed.'}</Alert>
          {/* N785 (spec Dec 18 P2-6): what kind of failure, and whether it was retried. */}
          {run.failure && (
            <p className="mt-1 text-sm text-content" data-testid="backtest-failure">
              {failureText(run.failure)}
            </p>
          )}
        </div>
      )}
      {run.status === 'canceled' && (
        <p className="mt-3 text-sm">This back test was canceled before it finished.</p>
      )}

      {run.status === 'completed' && run.metrics && run.result && (
        <div className="mt-6 space-y-6">
          {report ? (
            <Section title="States">
              <p className="text-sm text-ink-muted">
                Replayed from {report.replayedFrom ?? 'the first bar'}; the run started in{' '}
                {stateName(report.startStateId)} and ended in {stateName(report.finalStateId)}.
              </p>
              <StateTotals stays={report.stays} name={stateName} />
              <h4 className="mt-4 text-sm font-semibold">Transitions</h4>
              <TransitionsTable
                transitions={report.transitions.map((x) => ({
                  key: x.index,
                  kind: x.kind,
                  on: x.on,
                  fromStateId: x.fromStateId,
                  toStateId: x.toStateId,
                  rowId: x.rowId,
                  why: x.why,
                  outcome: x.outcome,
                  attempts: x.attempts,
                  completedOn: x.completedOn,
                }))}
                name={stateName}
                machine={machine}
                symbol={symbol}
              />
              <details className="mt-4">
                <summary className="cursor-pointer text-sm font-semibold">Every stay</summary>
                <div className="mt-2">
                  <StaysTable stays={report.stays} name={stateName} />
                </div>
              </details>
            </Section>
          ) : null}
          {report && run.result.timelineRows !== undefined && (
            <Section title="Positions">
              <StoredPositionTimeline
                runId={run.id}
                total={run.result.timelineRows}
                equity={run.result.equity}
                end={(last) => (run.result ? endBookOf(run.result, last) : null)}
              />
            </Section>
          )}
          {report ? null : processReport ? (
            <>
              {ledger && (
                <Section title="Cycles">
                  <ProcessCyclesSection
                    ledger={ledger}
                    report={processReport}
                    strategyId={run.strategyId}
                    versionNo={run.versionNo}
                  />
                </Section>
              )}
              {/* §4.5 (N704): the tables behind the ledger, one level down. */}
              <details className="rounded-md border border-line p-3">
                <summary className="cursor-pointer text-base font-semibold">
                  Detail tables
                  <span className="ml-2 text-sm font-normal text-ink-muted">
                    Moves, sales{processReport.shareTrades.length > 0 ? ', share trades' : ''}
                    {processReport.timeline ? ' and positions' : ''}, at full precision
                  </span>
                </summary>
                <div className="mt-4 space-y-6">
                  <Section title="Process">
                    <ProcessBacktestReport report={processReport} ledger={ledger} />
                  </Section>
                  {processReport.timeline && (
                    <Section title="Positions">
                      <PositionTimeline
                        rows={
                          ledger
                            ? positionsInCycleWords(processReport.timeline, ledger)
                            : processReport.timeline
                        }
                      />
                    </Section>
                  )}
                </div>
              </details>
            </>
          ) : (
            <>
              <Section title="Cycles">
                {trades ? (
                  <BacktestCycles run={run} trades={trades} />
                ) : (
                  <p className="text-sm text-ink-muted">Loading the cycles…</p>
                )}
              </Section>
              {run.result.timelineRows !== undefined && (
                <Section title="Positions">
                  <StoredPositionTimeline
                    runId={run.id}
                    total={run.result.timelineRows}
                    equity={run.result.equity}
                    end={(last) => (run.result ? endBookOf(run.result, last) : null)}
                  />
                </Section>
              )}
              {run.result.traceRows !== undefined && (
                <Section title="Session by session">
                  <SessionTrace run={run} runs={state.runs} symbol={symbol} />
                </Section>
              )}
            </>
          )}

          <details className="rounded-md border border-line p-3">
            <summary className="cursor-pointer text-base font-semibold">
              Rules and full logs
              {run.result.warnings.length > 0 && (
                <span className="ml-2 text-sm font-normal text-warn">
                  {run.result.warnings.length}{' '}
                  {run.result.warnings.length === 1 ? 'warning' : 'warnings'}
                </span>
              )}
            </summary>
            <div className="mt-4 space-y-6">
              <p className="text-sm text-ink-muted">
                Every bar the conditions were checked on, across all cycles, and the tables behind
                the cycles above.
              </p>
              {!report && !processReport && (
                <Section title="What happened">
                  <PhaseReports run={run} />
                </Section>
              )}

              {run.result.selections && (
                <Section
                  title={
                    run.result.selections.kind === 'ranking' ? 'Selection rounds' : 'Leg rounds'
                  }
                >
                  <SelectionRounds log={run.result.selections} interval={interval} />
                </Section>
              )}

              {run.result.contributions.length > 0 && (
                <Section title="Contribution by instrument">
                  <LayoutList
                    listId="backtest.contributions"
                    label="Contribution by instrument"
                    columns={CONTRIBUTION_COLUMNS}
                    rows={run.result.contributions}
                    rowKey={(c) => c.instrumentId}
                  />
                </Section>
              )}

              <Section title="Warnings">
                {run.result.warnings.length > 0 ? (
                  <ul className="space-y-1 text-sm">
                    {warningLines.map((w) => (
                      <li key={w.code} className="flex gap-2">
                        {w.kind === 'order' ? (
                          <Badge tone="danger">Orders</Badge>
                        ) : w.kind === 'data' ? (
                          <Badge tone="neutral">Data note</Badge>
                        ) : (
                          <Badge tone="warn">Warning</Badge>
                        )}
                        <span>
                          {w.message}
                          {w.count > 1 ? ` (${w.count} times)` : ''}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-sm text-ink-muted">No warnings.</p>
                )}
              </Section>
            </div>
          </details>
        </div>
      )}
    </Card>
  );
}

type Contribution = NonNullable<BacktestRunDto['result']>['contributions'][number];

/** A back test's Contribution by instrument, with its own saved layouts (N598). */
const CONTRIBUTION_COLUMNS: ListColumn<Contribution>[] = [
  textColumn<Contribution>('instrument', 'Instrument', (c) => c.symbol, {
    cellClassName: 'font-medium',
  }),
  textColumn<Contribution>('legs', 'Legs', (c) => c.legs.join(', ') || null),
  numberColumn<Contribution>('fills', 'Fills', (c) => c.fills),
  moneyColumn<Contribution>('gross', 'Gross P/L', (c) => c.grossPnl, { pnl: true }),
  moneyColumn<Contribution>('costs', 'Costs', (c) => c.costs),
  moneyColumn<Contribution>('net', 'Net P/L', (c) => c.netPnl, { pnl: true }),
];

function Charts({ run }: { run: BacktestRunDto }) {
  const points = thin(run.result?.equity ?? []);
  const equity = points.map((p) => Number(p.equity));
  const exposure = points.map((p) => Number(p.grossExposure));
  const times = points.map((p) => formatMarketTime(p.time, run.inputs.interval));
  const first = equity[0] ?? 0;
  const last = equity.at(-1) ?? 0;
  const spy = spyLine(
    run.vsMarket,
    points.map((p) => p.time),
  );
  return (
    <div className="grid gap-3">
      <LineChart
        title="Equity"
        values={equity}
        {...(spy ? { second: { label: 'SPY, bought and held', values: spy } } : {})}
        times={[times[0] ?? '', times.at(-1) ?? '']}
        summary={`Equity from ${formatMoney(first)} to ${formatMoney(last)}, lowest ${formatMoney(Math.min(...equity))}, highest ${formatMoney(Math.max(...equity))}`}
      />
      <LineChart
        title="Gross exposure"
        values={exposure}
        times={[times[0] ?? '', times.at(-1) ?? '']}
        summary={`Gross exposure between ${formatMoney(Math.min(...exposure))} and ${formatMoney(Math.max(...exposure))}`}
      />
    </div>
  );
}
