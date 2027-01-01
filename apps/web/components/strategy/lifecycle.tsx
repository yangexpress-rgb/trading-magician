'use client';

import { TWO_DECIMALS, shownPct } from '@tm/domain';
import {
  ApiError,
  type StrategyDetailDto,
  type StrategyRunStateDto,
  type ValidateStrategyDto,
} from '@tm/contracts';
import {
  finestBarMinutes,
  formatDateTime,
  machineTargets,
  volTargetInstruments,
  type VolTargetDefinition,
  PDT_EQUITY,
  PDT_WARNING,
  DISPLAY_STATUS_LABELS,
  STATUS_LABELS,
  strategyDisplayStatus,
  type MachineDefinition,
  type StrategyDefinition,
  type StrategyStatus,
  type ValidationIssue,
  wheelCapitalWarning,
  wheelUnderlying,
  chainLiquidityWarning,
  OPTIONS_DEFAULTS,
  processBlocks,
  type LiveChainView,
  capitalChangePreview,
  capitalOf,
  normaliseCapital,
  sameCapital,
  withCapital,
  defaultRunUntilDate,
  isTestStrategy,
  runUntilProblem,
  runUntilWarning,
  startChecklist,
  copyNameProblem,
  TEST_RUN_DAYS,
  type ChecklistItem,
} from '@tm/domain';
import { Alert, Button, Card, cx, Dialog } from '@tm/ui';
import { useCallback, useEffect, useId, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useDisplayPrefs } from '@/components/display-prefs';
import { withLivePassword } from '@/components/live-password';
import { apiClient } from '@/lib/api-client';
import { pauseNextLine } from '@/lib/pause-resume';
import { startPositions, type StartPositions } from '@/lib/start-positions';
import { describeIssueLocation, LEG_FAILURE_LABELS, MULTI_LEG_LABELS } from '@/lib/strategy-text';
import {
  ActiveRun,
  BacktestInputsForm,
  BacktestResults,
  RunHistory,
  type BacktestsState,
} from './backtest';
import { MassTests } from './mass-tests';
import { accountText, AccountLabel, groupAccounts } from '@/components/accounts/account-label';
import { useEditor, type AccountOption } from './editor-context';
import { PauseButton, PauseStatus, type PauseRun } from './pause-control';
import { StopDialog } from './stop-dialog';

export type ValidationState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; result: ValidateStrategyDto; checking: boolean };

/**
 * Server-side validation of the saved draft (§6.10). Re-runs whenever the
 * strategy's row version changes, i.e. after every save or status change,
 * because the server also checks accounts and feeds the editor can't see.
 */
export function useValidation(strategyId: string, rowVersion: number) {
  const [state, setState] = useState<ValidationState>({ kind: 'loading' });
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setState((s) => (s.kind === 'ready' ? { ...s, checking: true } : { kind: 'loading' }));
    apiClient.strategies.validate(strategyId).then(
      (result) => {
        if (!cancelled) setState({ kind: 'ready', result, checking: false });
      },
      (e: unknown) => {
        if (cancelled) return;
        setState({
          kind: 'error',
          message: e instanceof ApiError ? e.message : 'Could not check this strategy.',
        });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [strategyId, rowVersion, nonce]);

  const recheck = useCallback(() => setNonce((n) => n + 1), []);
  return { state, recheck };
}

function errorMessage(e: unknown, fallback: string): string {
  if (!(e instanceof ApiError)) return fallback;
  const details = (e.body.details as { details?: unknown } | undefined)?.details;
  return Array.isArray(details) && details.length > 0
    ? `${e.message}: ${details.join('; ')}`
    : e.message;
}

function IssueList({
  issues,
  definition,
}: {
  issues: readonly ValidationIssue[];
  definition: StrategyDefinition;
}) {
  return (
    <ul className="mt-1 space-y-1 text-sm">
      {issues.map((issue, i) => (
        <li key={`${issue.code}-${i}`} className="flex flex-wrap gap-x-2">
          <span className="font-medium text-ink-muted">
            {describeIssueLocation(issue.path, definition)}:
          </span>
          <span>{issue.message}</span>
        </li>
      ))}
    </ul>
  );
}

/** Problems that block starting, and warnings that need acknowledging (§6.10). */
export function ValidationPanel({
  validation,
  definition,
  dirty,
  onRecheck,
}: {
  validation: ValidationState;
  definition: StrategyDefinition;
  dirty: boolean;
  onRecheck: () => void;
}) {
  return (
    <Card id="validation" aria-labelledby="validation-heading">
      <div className="flex flex-wrap items-center gap-2">
        <h2 id="validation-heading" className="section-title">
          Validation
        </h2>
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto"
          onClick={onRecheck}
          disabled={validation.kind === 'loading'}
        >
          Check again
        </Button>
      </div>
      <p className="mb-3 text-sm text-ink-muted">
        {dirty
          ? 'Showing results for the last saved draft. Save to check your latest changes.'
          : 'Checks the saved draft against your accounts, data feeds and risk limits.'}
      </p>
      {validation.kind === 'loading' && <p className="text-sm">Checking the strategy…</p>}
      {validation.kind === 'error' && <Alert>{validation.message}</Alert>}
      {validation.kind === 'ready' && (
        <div className="space-y-3" aria-busy={validation.checking}>
          {validation.result.errors.length === 0 && validation.result.warnings.length === 0 && (
            <p className="text-sm font-medium text-ok">No problems found.</p>
          )}
          {validation.result.errors.length > 0 && (
            <section aria-labelledby="validation-errors">
              <h3 id="validation-errors" className="text-sm font-semibold text-danger">
                {validation.result.errors.length === 1
                  ? '1 problem blocks starting'
                  : `${validation.result.errors.length} problems block starting`}
              </h3>
              <IssueList issues={validation.result.errors} definition={definition} />
            </section>
          )}
          {validation.result.warnings.length > 0 && (
            <section aria-labelledby="validation-warnings">
              <h3 id="validation-warnings" className="text-sm font-semibold text-warn">
                {validation.result.warnings.length === 1
                  ? '1 warning to acknowledge when starting'
                  : `${validation.result.warnings.length} warnings to acknowledge when starting`}
              </h3>
              <IssueList issues={validation.result.warnings} definition={definition} />
            </section>
          )}
        </div>
      )}
    </Card>
  );
}

const CHECK_MARK: Record<ChecklistItem['state'], string> = {
  pass: '✓',
  acknowledge: '!',
  blocked: '✕',
  not_applicable: '–',
};
const CHECK_WORD: Record<ChecklistItem['state'], string> = {
  pass: 'Passes',
  acknowledge: 'Acknowledge below',
  blocked: 'Start refused',
  not_applicable: 'Not applicable',
};

/**
 * N781 (spec Dec 18 P1-3): the pre-start checklist, six items, each passing, to
 * acknowledge with a reason below, refused, or not applicable.
 */
export function StartChecklist({ items }: { items: readonly ChecklistItem[] }) {
  return (
    <section aria-label="Pre-start checklist" className="mt-4">
      <h3 className="text-sm font-semibold">Pre-start checklist</h3>
      <ul className="mt-1 space-y-1 text-sm">
        {items.map((i) => (
          <li key={i.id} className="flex items-start gap-2" data-state={i.state}>
            <span
              aria-hidden
              className={cx(
                'mt-0.5 inline-block w-4 text-center font-semibold',
                i.state === 'pass' && 'text-ok',
                i.state === 'acknowledge' && 'text-warn',
                i.state === 'blocked' && 'text-danger',
                i.state === 'not_applicable' && 'text-ink-muted',
              )}
            >
              {CHECK_MARK[i.state]}
            </span>
            <span>
              <span className="font-medium">{i.label}</span>
              <span className="sr-only">: {CHECK_WORD[i.state]}</span>
              <span className="block text-xs text-ink-muted">{i.detail}</span>
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** One entry per warning code; the server acknowledges by code. */
function uniqueWarnings(warnings: readonly ValidationIssue[]) {
  const byCode = new Map<string, { code: string; message: string; count: number }>();
  for (const w of warnings) {
    const seen = byCode.get(w.code);
    if (seen) seen.count += 1;
    else byCode.set(w.code, { code: w.code, message: w.message, count: 1 });
  }
  return [...byCode.values()];
}

/**
 * N511 (ADR 0145): an options process's Start quotes its target chain once and
 * warns, never blocks, when the strikes near its pick are all wider than the
 * spread limit. Undefined while the chain loads, or when it can't be read.
 */
function useStartLiquidity(
  open: boolean,
  definition: StrategyDefinition,
  symbol: string | undefined,
): string | undefined {
  const [warning, setWarning] = useState<string | undefined>();
  const blocks = definition.process ? processBlocks(definition) : [];
  const leg = blocks.map((b) => b.leg).find((l) => l?.option && l.side !== 'buy') ?? blocks[0]?.leg;
  const spec = leg?.option;
  const key = spec ? JSON.stringify([spec.right, spec.expiryRule, spec.strikeRule]) : '';
  useEffect(() => {
    if (!open || !symbol || !spec) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = Date.now() + 60_000;
    const judge = (view: LiveChainView) =>
      chainLiquidityWarning({
        view,
        right: spec.right,
        targetDte: spec.expiryRule.targetDte,
        minDte: spec.expiryRule.minDte,
        skipNoOpenInterest: spec.expiryRule.skipNoOpenInterest,
        delta: spec.strikeRule.type === 'delta' ? spec.strikeRule.delta : undefined,
        maxSpreadPct: Number(OPTIONS_DEFAULTS.maxSpreadPct),
      });
    const settle = (c: { status: string; view: LiveChainView | null }) => {
      if (cancelled) return;
      if (c.status === 'pending' && Date.now() < deadline) {
        timer = setTimeout(() => {
          apiClient.research.getOptionChain(symbol).then(settle, () => undefined);
        }, 3000);
        return;
      }
      setWarning(c.view ? judge(c.view) : undefined);
    };
    // A chain that can't be fetched (no options feed, many loading) leaves Start as it was.
    apiClient.research.optionChain({ symbol }).then(settle, () => undefined);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
    // `key` stands for the spec, so a new object each render does not ask again.
  }, [open, symbol, key]);
  return warning;
}

function StartDialog({
  open,
  onClose,
  strategyId,
  strategyName,
  tags,
  definition,
  machine,
  volTarget,
  warnings,
  backtest,
  positions,
  busy,
  error,
  onConfirm,
  choices,
  initialAccountId,
  adding = false,
}: {
  open: boolean;
  onClose: () => void;
  strategyId: string;
  strategyName: string;
  tags: readonly string[];
  definition: StrategyDefinition;
  /** Another run of a strategy already running (N308): its runs keep their version. */
  adding?: boolean;
  /** A state machine's document (ADR 0124): the summary reads its states, not Entry and Exit. */
  machine?: MachineDefinition | undefined;
  /** A vol-target allocation's document (N994): the summary reads its blend. */
  volTarget?: VolTargetDefinition | undefined;
  /** Accounts it can start on: those without a run of this strategy (N308). */
  choices: readonly AccountOption[];
  initialAccountId: string | undefined;
  warnings: readonly ValidationIssue[];
  /** The activation gate (§7.4): when the strategy was last tested, and whether it changed since. */
  backtest: [string, string][];
  /** What earlier runs of this strategy still hold, and that the new run won't manage it (N477). */
  positions: StartPositions;
  busy: boolean;
  error: string | null;
  /** N771: each warning's code with the reason the person gave for acknowledging it. */
  onConfirm: (
    acknowledged: { code: string; reason: string }[],
    account: AccountOption,
    startingCapital: string,
    /** N772: when the run stops itself. */
    limits: { runUntil: string | null; stopAfterFirstCycle: boolean },
  ) => void;
}) {
  const { instruments, baseCurrency, optionUnderlyings = [] } = useEditor();
  // The run's capital starts as the strategy's initial capital (N535). Changed here, it
  // overrides the definition's: Start makes a new version with it (§3.5).
  const allocation = machine ?? volTarget;
  const savedCapital = capitalOf(allocation ?? definition);
  const [capital, setCapital] = useState(savedCapital);
  const capitalFieldId = useId();
  const capitalProblem = startingCapitalProblem(capital);
  const typedCapital = capitalProblem ? undefined : normaliseCapital(capital);
  const capitalChanged = typedCapital !== undefined && !sameCapital(typedCapital, savedCapital);
  // The rules as this run would start on them: at a changed capital, limits still at their
  // defaults follow it and the ones the person set stay (D-f).
  const startRules =
    capitalChanged && !allocation ? withCapital(definition, typedCapital) : definition;
  const limitPreview =
    capitalChanged && !allocation ? capitalChangePreview(definition, typedCapital) : undefined;
  const [acknowledged, setAcknowledged] = useState<ReadonlySet<string>>(new Set());
  // N771 (spec Dec 18 Q2): each acknowledged warning needs a reason, kept with the start.
  const [reasons, setReasons] = useState<Readonly<Record<string, string>>>({});
  const [realMoney, setRealMoney] = useState(false);
  // N772 (spec Dec 18 Q3): a test strategy's run stops itself 7 days out unless changed here.
  const [runUntil, setRunUntil] = useState(() => defaultRunUntilDate(tags, new Date()) ?? '');
  const [stopAfterFirstCycle, setStopAfterFirstCycle] = useState(false);
  const runUntilFieldId = useId();
  const runUntilRefused = runUntil ? runUntilProblem(runUntil, new Date()) : null;
  const [accountId, setAccountId] = useState(initialAccountId ?? choices[0]?.id ?? '');
  const accountFieldId = useId();
  // The chosen account's own checks (N398): a run on it can add warnings, such as a
  // state machine sharing the account with another run's instruments.
  const [accountCheck, setAccountCheck] = useState<{
    key: string;
    warnings: readonly ValidationIssue[] | null;
    /** N781: the account budget and daily loss limit rule for the checklist. */
    guards?: ValidateStrategyDto['startGuards'];
  } | null>(null);
  // Checked at the capital shown when it changed, as Start would write it back (N535):
  // a back test made at the old capital then reads as out of date here.
  const checkCapital = capitalChanged ? typedCapital : undefined;
  const checkKey = `${accountId}|${checkCapital ?? ''}`;
  useEffect(() => {
    if (!accountId) return;
    let cancelled = false;
    const key = `${accountId}|${checkCapital ?? ''}`;
    // A typed amount is checked once typing pauses.
    const timer = setTimeout(
      () => {
        setAccountCheck({ key, warnings: null });
        apiClient.strategies.validate(strategyId, accountId, checkCapital).then(
          (v) =>
            !cancelled && setAccountCheck({ key, warnings: v.warnings, guards: v.startGuards }),
          // The server checks again at Start; a failed check falls back to the page's warnings.
          () => !cancelled && setAccountCheck({ key, warnings: warnings }),
        );
      },
      checkCapital ? 300 : 0,
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [strategyId, accountId, checkCapital, warnings]);
  const checking = accountCheck?.key !== checkKey || accountCheck.warnings === null;
  // N781 (spec Dec 18 P1-3): a test strategy started with no end is a warning too.
  const noEnd = runUntilWarning({ tags, runUntil: runUntil || null, stopAfterFirstCycle });
  const unique = uniqueWarnings([
    ...(accountCheck?.key === checkKey && accountCheck.warnings ? accountCheck.warnings : warnings),
    ...(noEnd ? [noEnd] : []),
  ]);
  const guards = accountCheck?.key === checkKey ? accountCheck.guards : undefined;
  const checklist = startChecklist({
    warnings: unique,
    allocation: guards?.allocation ?? null,
    lossLimit: guards?.lossLimit ?? { required: false, problem: null },
    sellsOptions: guards?.sellsOptions ?? false,
    test: isTestStrategy(tags),
  });
  // N784 (spec Dec 18 P2-5): an unrenamed copy can't start.
  const copyName = copyNameProblem(strategyName);
  const blocked = checklist.some((i) => i.state === 'blocked') || copyName !== null;
  const allAcknowledged = unique.every(
    (w) => acknowledged.has(w.code) && (reasons[w.code] ?? '').trim() !== '',
  );
  const chosen = choices.find((a) => a.id === accountId);
  const live = chosen?.mode === 'live';
  // N958: a dry run on a live account sends nothing; it runs beside the account on the simulator.
  const dryRun = live && chosen.dryRunOnly === true;
  const grouped = groupAccounts(choices);
  const money = (v: string | null | undefined) => (v ? `${baseCurrency} ${v}` : 'Not set');
  // Pattern-day-trader awareness (N320): an intraday run on a live margin account under $25,000.
  const pdtWarning =
    live &&
    chosen.brokerMargin !== false &&
    chosen.brokerEquity != null &&
    Number(chosen.brokerEquity) < PDT_EQUITY &&
    (finestBarMinutes(definition) < 1440 || definition.execution.flattenAtSessionEnd === true);

  // A Wheel whose capital can't cover one assignment sells puts only as far as it goes (§8).
  const wheelUnderlyingRow = definition.process
    ? optionUnderlyings.find((u) => u.id === wheelUnderlying(definition))
    : undefined;
  const wheelWarning =
    definition.process && wheelUnderlyingRow?.latestClose && !capitalProblem
      ? wheelCapitalWarning({
          units: definition.process.units,
          strikeEstimate: wheelUnderlyingRow.latestClose,
          startingCapital: capital.trim().replace(/,/g, ''),
          symbol: wheelUnderlyingRow.symbol,
        })
      : undefined;
  const liquidityWarning = useStartLiquidity(open, definition, wheelUnderlyingRow?.symbol);

  const legs = [...definition.entry.orders, ...definition.exit.orders];
  const symbolOf = (id: string) => instruments.find((i) => i.id === id)?.symbol ?? '?';
  const symbols = machine
    ? machineTargets(machine).map(symbolOf)
    : volTarget
      ? volTargetInstruments(volTarget).map(symbolOf)
      : [...new Set(legs.map((l) => l.instrumentId))].map(symbolOf);
  const limitText = (key: 'maxOrderNotional' | 'maxStrategyExposure') => {
    const value = startRules.risk[key];
    if (!value) return 'Not set';
    const pinned = limitPreview?.limits.find((l) => l.key === key)?.pinned;
    return `${dollars(value)}${pinned ? ' (set on the strategy; it stays at this amount)' : ''}`;
  };

  const rows: [string, string][] = [
    ['Strategy', strategyName],
    [
      'Mode',
      dryRun
        ? 'LIVE DRY RUN (simulated orders beside a real account; nothing is sent)'
        : live
          ? 'LIVE (real orders with real money)'
          : 'Paper (simulated orders, no real money)',
    ],
    ...(live && chosen
      ? ([
          ['Account', `${chosen.nickname} (LIVE)`],
          ['Account exposure limit', money(chosen.maxExposure)],
          ['Account daily loss limit', money(chosen.dailyLossLimit)],
          [
            'Pilot caps',
            chosen.pilot
              ? `${money(chosen.pilot.maxOrder)} per order, ${money(chosen.pilot.maxExposure)} in total`
              : 'Pilot mode ended',
          ],
          ...(chosen.brokerDayTrades != null
            ? ([['Day trades in 5 days', String(chosen.brokerDayTrades)]] as [string, string][])
            : []),
        ] as [string, string][])
      : []),
    ...((volTarget
      ? [
          ['Instruments traded', symbols.join(', ')],
          [
            'Orders',
            `Rebalances to the target blend at each ${volTarget.allocation.cadence === 'weekly' ? "week's last" : 'daily'} close; sells at the next open, then buys from the cash they leave`,
          ],
          [
            'Maximum exposure',
            volTarget.risk.maxStrategyPctEquity
              ? `${shownPct(volTarget.risk.maxStrategyPctEquity)}% of equity` +
                (capitalProblem
                  ? ''
                  : ` (${dollars((Number(volTarget.risk.maxStrategyPctEquity) / 100) * Number(capital))} at the start)`)
              : 'Not set',
          ],
        ]
      : machine
        ? [
            ['Instruments traded', symbols.join(', ') || 'None (every state is cash)'],
            [
              'Orders',
              `Rebalances to the state's holdings at each switch (${machine.machine.states.length} states)`,
            ],
            [
              'Maximum exposure',
              machine.risk.maxStrategyPctEquity
                ? `${shownPct(machine.risk.maxStrategyPctEquity)}% of equity` +
                  (capitalProblem
                    ? ''
                    : ` (${dollars((Number(machine.risk.maxStrategyPctEquity) / 100) * Number(capital))} at the start)`)
                : 'Not set',
            ],
          ]
        : [
            ['Instruments', symbols.join(', ') || 'None'],
            [
              'Order legs',
              `${definition.entry.orders.length} Entry, ${definition.exit.orders.length} Exit`,
            ],
            // The limits in force for this run (D-f): a pinned one under a changed capital says so.
            ['Maximum order size', limitText('maxOrderNotional')],
            ['Maximum exposure', limitText('maxStrategyExposure')],
          ]) as [string, string][]),
    ['Existing positions', positions.summary],
    ...backtest,
  ];

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={dryRun ? 'Start a dry run?' : live ? 'Start on real money?' : 'Start on paper?'}
      description="Starting pins these exact rules as a version and runs them on the account you choose."
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (
            !checking &&
            !capitalProblem &&
            !runUntilRefused &&
            allAcknowledged &&
            chosen &&
            (!live || realMoney)
          )
            onConfirm(
              unique.map((w) => ({ code: w.code, reason: (reasons[w.code] ?? '').trim() })),
              chosen,
              capital.trim().replace(/,/g, ''),
              { runUntil: runUntil || null, stopAfterFirstCycle },
            );
        }}
      >
        <div className="mb-3">
          <label htmlFor={accountFieldId} className="text-sm font-semibold">
            Which account?
          </label>
          <select
            id={accountFieldId}
            value={accountId}
            onChange={(e) => {
              setAccountId(e.target.value);
              setRealMoney(false);
            }}
            className="mt-1 block w-full rounded-md border border-line bg-surface px-3 py-2 text-sm"
          >
            {grouped.paper.length > 0 && (
              <optgroup label="Paper accounts">
                {grouped.paper.map((a) => (
                  <option key={a.id} value={a.id}>
                    {accountText(a.nickname, a.mode)}
                  </option>
                ))}
              </optgroup>
            )}
            {grouped.live.length > 0 && (
              <optgroup label="Live accounts">
                {grouped.live.map((a) => (
                  <option key={a.id} value={a.id}>
                    {accountText(a.nickname, a.mode)}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
          <p className="mt-1 text-xs text-ink-muted">
            Every order of this run goes to this account. Its orders, positions and results are kept
            apart from the strategy&rsquo;s runs on other accounts.
          </p>
        </div>
        <div className="mb-3">
          <label htmlFor={capitalFieldId} className="text-sm font-semibold">
            Initial capital ($)
          </label>
          <input
            id={capitalFieldId}
            inputMode="decimal"
            value={capital}
            onChange={(e) => setCapital(e.target.value)}
            aria-invalid={capitalProblem ? true : undefined}
            aria-describedby={`${capitalFieldId}-help`}
            className="mt-1 block w-40 rounded-md border border-line bg-surface px-3 py-2 text-sm"
          />
          <p id={`${capitalFieldId}-help`} className="mt-1 text-xs text-ink-muted">
            {capitalProblem ? (
              <span className="text-danger">{capitalProblem}</span>
            ) : (
              <>
                The strategy&rsquo;s initial capital: the money this run starts with. Its orders are
                sized from it, and its % of equity, daily loss and drawdown limits read from it. It
                stays with this run.
              </>
            )}
          </p>
          {capitalChanged && (
            <p
              role="note"
              aria-label="Initial capital change"
              className="mt-2 rounded-md border border-info/40 bg-info-soft p-2 text-sm"
            >
              This updates the strategy&rsquo;s initial capital to {dollars(typedCapital)}. Starting
              makes a new version with it, and this run starts on that version.
              {adding ? ' The runs already going keep their own version and capital.' : ''}
              {limitPreview && limitPreview.legs.length > 0
                ? ` ${limitPreview.legs.length === 1 ? 'One leg' : `${limitPreview.legs.length} legs`} sized as % of initial capital ${limitPreview.legs.length === 1 ? 'comes' : 'come'} to: ${limitPreview.legs.map((l) => `${l.label} ${shownPct(l.pct)}% = ${dollars(l.to)}`).join(', ')}.`
                : ''}
            </p>
          )}
          {wheelWarning && (
            <p className="mt-2 rounded-md border border-warn/40 bg-warn-soft p-2 text-sm">
              {wheelWarning}
            </p>
          )}
          {liquidityWarning && (
            <p
              role="note"
              aria-label="Options liquidity"
              className="mt-2 rounded-md border border-warn/40 bg-warn-soft p-2 text-sm"
            >
              {liquidityWarning}
            </p>
          )}
        </div>
        <fieldset className="mb-3" data-testid="run-limits">
          <legend className="text-sm font-semibold">When it stops itself</legend>
          <label htmlFor={runUntilFieldId} className="mt-1 block text-sm">
            Run until (New York date; leave empty to run until you stop it)
          </label>
          <input
            id={runUntilFieldId}
            type="date"
            value={runUntil}
            onChange={(e) => setRunUntil(e.target.value)}
            aria-invalid={runUntilRefused ? true : undefined}
            aria-describedby={`${runUntilFieldId}-help`}
            className="mt-1 block w-44 rounded-md border border-line bg-surface px-3 py-2 text-sm"
          />
          <p id={`${runUntilFieldId}-help`} className="mt-1 text-xs text-ink-muted">
            {runUntilRefused ? (
              <span className="text-danger">{runUntilRefused}</span>
            ) : runUntil ? (
              <>
                The run stops itself at the end of {runUntil}. Working orders and positions are left
                as a stop leaves them.
                {isTestStrategy(tags)
                  ? ` Test strategies get ${TEST_RUN_DAYS} days by default.`
                  : ''}
              </>
            ) : (
              'No end date: it runs until you stop it.'
            )}
          </p>
          <label className="mt-2 flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={stopAfterFirstCycle}
              onChange={(e) => setStopAfterFirstCycle(e.target.checked)}
            />
            Stop after its first cycle (once its first position has closed)
          </label>
        </fieldset>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
          {rows.map(([term, value]) => (
            <div key={term} className="contents">
              <dt className="text-ink-muted">{term}</dt>
              <dd className="text-content">{value}</dd>
            </div>
          ))}
        </dl>
        {positions.notice && (
          <div className="mt-3">
            <Alert tone="warn">{positions.notice}</Alert>
          </div>
        )}
        {copyName && (
          <div className="mt-3" data-testid="start-copy-name">
            <Alert tone="danger">{copyName}</Alert>
          </div>
        )}
        <StartChecklist items={checklist} />
        {unique.length > 0 && (
          <fieldset className="mt-4 rounded-md border border-warn/40 bg-warn-soft p-3">
            <legend className="px-1 text-sm font-semibold">
              Acknowledge each warning, with your reason
            </legend>
            <ul className="space-y-2">
              {unique.map((w) => (
                <li key={w.code}>
                  <label className="flex items-start gap-2 text-sm">
                    <input
                      type="checkbox"
                      className="mt-0.5"
                      checked={acknowledged.has(w.code)}
                      onChange={(e) => {
                        const next = new Set(acknowledged);
                        if (e.target.checked) next.add(w.code);
                        else next.delete(w.code);
                        setAcknowledged(next);
                      }}
                    />
                    <span>
                      {w.message}
                      {w.count > 1 && ` (${w.count} places)`}
                    </span>
                  </label>
                  {acknowledged.has(w.code) && (
                    <input
                      type="text"
                      required
                      maxLength={500}
                      aria-label={`Reason: ${w.message}`}
                      placeholder="Why it's OK to start anyway"
                      className="mt-1 ml-6 w-[calc(100%-1.5rem)] rounded-md border border-line bg-surface px-2 py-1 text-sm"
                      value={reasons[w.code] ?? ''}
                      onChange={(e) => setReasons({ ...reasons, [w.code]: e.target.value })}
                    />
                  )}
                </li>
              ))}
            </ul>
          </fieldset>
        )}
        {pdtWarning && (
          <div className="mt-3">
            <Alert tone="warn">{PDT_WARNING}</Alert>
          </div>
        )}
        {live && (
          <div className="mt-4 rounded-md border border-danger/40 bg-danger-soft p-3 text-sm">
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={realMoney}
                onChange={(e) => setRealMoney(e.target.checked)}
              />
              <span>
                {dryRun
                  ? `I understand this is a dry run: it reads ${chosen.nickname} and sends no orders. Real orders need the live switch, turned on separately.`
                  : `I understand this run sends real orders with real money to ${chosen.nickname}.`}
              </span>
            </label>
          </div>
        )}
        <p className="mt-3 text-sm text-ink-muted">
          Orders go to {chosen ? chosen.nickname : 'the account'} as the rules trigger. You can
          follow them in Execution.
        </p>
        {error && (
          <div className="mt-3">
            <Alert>{error}</Alert>
          </div>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button
            type="submit"
            variant="primary"
            disabled={
              checking ||
              capitalProblem !== null ||
              runUntilRefused !== null ||
              !allAcknowledged ||
              blocked ||
              !chosen ||
              (live && !realMoney) ||
              busy
            }
          >
            {busy
              ? 'Starting…'
              : checking
                ? 'Checking the account…'
                : dryRun
                  ? 'Start dry run'
                  : live
                    ? 'Start on real money'
                    : 'Start on paper'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/** Whole dollars when whole, cents otherwise: $10,000 or $10,000.50. */
function dollars(value: string | number): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    ...TWO_DECIMALS,
  }).format(Number(value));
}

/** Why a typed starting capital can't be used, or null (the request's own rule, N400). */
export function startingCapitalProblem(typed: string): string | null {
  const v = typed.trim().replace(/,/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(v)) return 'Enter an amount in dollars, such as 10000';
  if (Number(v) < 100) return 'Enter at least $100';
  if (Number(v) > 100_000_000) return 'Enter at most $100,000,000';
  return null;
}

type Busy = null | 'status' | 'start' | 'stop';

/** Why a run or a start can't happen yet, or null (§6.10, §7.4). */
function blockedByChecks(dirty: boolean, validation: ValidationState, action: string) {
  if (dirty) return `Save your changes before ${action}.`;
  if (validation.kind === 'loading' || (validation.kind === 'ready' && validation.checking))
    return 'Checking the strategy…';
  if (validation.kind === 'error')
    return 'The strategy could not be checked. Use Check again under Validation.';
  const errors = validation.result.errors.length;
  return errors > 0
    ? `Fix the ${errors === 1 ? 'problem' : `${errors} problems`} listed under Validation first.`
    : null;
}

export type DraftTested = 'not_tested' | 'unsaved' | 'checking' | 'matches' | 'changed';

export const DRAFT_TESTED_TEXT: Record<DraftTested, string> = {
  not_tested: 'Not tested',
  unsaved: 'Unsaved changes are not tested',
  checking: 'Checking…',
  matches: 'Matches the latest back test',
  changed: 'Changed since the latest back test',
};

/** The latest completed back test and whether the rules changed since (§7.4). */
export function backtestStanding(
  backtests: BacktestsState,
  validation: ValidationState,
  dirty: boolean,
): { latestText: string; draftTested: DraftTested } {
  const latest = backtests.runs?.find((r) => r.status === 'completed');
  const draftHash = validation.kind === 'ready' ? validation.result.definitionHash : null;
  const latestText = latest?.finishedAt
    ? `${new Date(latest.finishedAt).toLocaleString('en-US')} (version ${latest.versionNo})`
    : 'None yet';
  const draftTested: DraftTested = !latest
    ? 'not_tested'
    : dirty
      ? 'unsaved'
      : draftHash === null
        ? 'checking'
        : latest.definitionHash === draftHash
          ? 'matches'
          : 'changed';
  return { latestText, draftTested };
}

/**
 * Section 2 (N175): run a back test, its history and its results (§7, §15.1).
 * Start and Stop live in the Execution section.
 */
export function BackTestSection({
  backtests,
  dirty,
  validation,
  latestText,
  draftTested,
  definition,
  instruments,
  machine,
  volTarget,
}: {
  /** A state machine's document (ADR 0124 P3b): its results read by state. */
  machine?: MachineDefinition | null;
  /** A vol-target allocation's document (N994): its results read by rebalance. */
  volTarget?: VolTargetDefinition | null;
  backtests: BacktestsState;
  dirty: boolean;
  validation: ValidationState;
  latestText: string;
  draftTested: DraftTested;
  /** The rules: they set the bars (N233) and the group to narrow (N235). */
  definition: StrategyDefinition;
  /** Instruments the editor knows, to name a list group's members. */
  instruments?: readonly { id: string; symbol: string }[];
}) {
  return (
    <>
      <Card aria-labelledby="backtest-heading">
        <h2 id="backtest-heading" className="section-title">
          Run a back test
        </h2>
        <p className="mb-3 text-sm text-ink-muted">
          {volTarget
            ? 'Replays the blend over daily bars, rebalancing at each decision close and filling at the next open. Results are estimates, not guarantees.'
            : machine
              ? 'Replays the states over daily bars and rebalances at each switch. Results are estimates, not guarantees.'
              : 'Runs the saved rules over historical data. Results are estimates, not guarantees.'}
        </p>
        <BacktestInputsForm
          state={backtests}
          blocked={blockedByChecks(dirty, validation, 'running a back test')}
          definition={definition}
          capital={(machine ?? volTarget)?.initialCapital}
          instruments={instruments}
        />
        <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
          <dt className="text-ink-muted">Latest back test</dt>
          <dd className="text-content">{latestText}</dd>
          <dt className="text-ink-muted">Current draft</dt>
          <dd className="text-content">{DRAFT_TESTED_TEXT[draftTested]}</dd>
        </dl>
        <ActiveRun state={backtests} />
        {backtests.loadError && (
          <div className="mt-3">
            <Alert>{backtests.loadError}</Alert>
          </div>
        )}
        <MassTests state={backtests} />
        <RunHistory state={backtests} />
      </Card>
      <BacktestResults
        state={backtests}
        machine={machine ?? null}
        symbol={(id) => instruments?.find((i) => i.id === id)?.symbol}
      />
    </>
  );
}

function Check({ ok, children }: { ok: boolean | 'warn'; children: ReactNode }) {
  return (
    <li className="flex items-baseline gap-2">
      <span
        aria-hidden="true"
        className={cx(
          'w-4 shrink-0 font-bold',
          ok === true ? 'text-ok' : ok === 'warn' ? 'text-warn' : 'text-danger',
        )}
      >
        {ok === true ? '✓' : ok === 'warn' ? '!' : '✗'}
      </span>
      <span>
        <span className="sr-only">
          {ok === true ? 'Done: ' : ok === 'warn' ? 'Note: ' : 'Not yet: '}
        </span>
        {children}
      </span>
    </li>
  );
}

/**
 * A paused run (N286): the same reason the Orders banner and the pause
 * notification give, and the same Resume the Orders page offers. N551: what
 * happens next, including the worker's own resume at the open (N301).
 */
function PausedPanel({ strategyId, run }: { strategyId: string; run: StrategyRunStateDto }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const prefs = useDisplayPrefs();
  return (
    <div className="mt-2">
      <Alert tone="warn">
        <span className="font-semibold">Paused on {run.accountName}.</span>{' '}
        {run.pauseReason ?? 'No reason was recorded.'} {pauseNextLine(run.autoResume, prefs)}
        <span className="mt-2 flex flex-wrap items-center gap-3">
          <Button
            size="sm"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              setError(null);
              withLivePassword((password) =>
                apiClient.execution.resume(run.runtimeId, { password }),
              ).then(
                () => router.refresh(),
                (e: unknown) => {
                  setError(errorMessage(e, 'Could not resume it. Try again from Orders.'));
                  setBusy(false);
                },
              );
            }}
          >
            {busy ? 'Resuming…' : 'Resume'}
          </Button>
          <Link href={`/execution/orders?strategy=${strategyId}`} className="underline">
            See it in Execution
          </Link>
        </span>
      </Alert>
      {error && (
        <div className="mt-2">
          <Alert>{error}</Alert>
        </div>
      )}
    </div>
  );
}

/** A run as the Pause control reads it (N671). */
function pauseRunOf(r: StrategyRunStateDto): PauseRun {
  return {
    runtimeId: r.runtimeId,
    status: r.status,
    pausedByYouAt: r.pausedByYouAt ?? null,
    pauseReason: r.pauseReason,
    autoResumes: !!r.autoResume && r.autoResume.kind !== 'gave_up',
  };
}

/** The strategy's runs, one per account (N308): where, how, since when, and Stop for each. */
function RunList({
  runs,
  busy,
  onStop,
}: {
  runs: readonly StrategyRunStateDto[];
  busy: boolean;
  onStop: (run: StrategyRunStateDto) => void;
}) {
  const prefs = useDisplayPrefs();
  return (
    <ul
      className="mt-2 divide-y divide-line rounded-md border border-line text-sm"
      aria-label="Runs"
    >
      {runs.map((r) => (
        <li key={r.runtimeId} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
          <AccountLabel name={r.accountName} mode={r.accountMode} className="font-medium" />
          {/* A run still waiting on Confirm Start has placed no orders (N462). */}
          {/* N671: a pause by hand reads in full below, as "Paused by you". */}
          {!r.pausedByYouAt && (
            <span
              className={
                r.status === 'paused'
                  ? 'font-medium text-warn'
                  : r.awaitingConfirmation
                    ? 'font-medium text-info'
                    : 'text-ok'
              }
            >
              {r.status === 'paused'
                ? 'Paused'
                : r.awaitingConfirmation
                  ? DISPLAY_STATUS_LABELS.awaiting_confirmation
                  : 'Running'}
            </span>
          )}
          <span className="text-ink-muted">
            {r.pausedByYouAt ? 'started ' : 'since '}
            {formatDateTime(r.startedAt, prefs, { month: 'short', day: 'numeric' })}
            {r.versionNo !== null && ` · version ${r.versionNo}`}
            {` · ${dollars(r.startingCapital)} starting capital`}
            {r.runUntil ? ` · stops itself after ${r.runUntil}` : ''}
            {r.stopAfterFirstCycle ? ' · stops after its first cycle' : ''}
          </span>
          {/* N671: Pause / Unpause per run, next to Stop. */}
          <span className="ml-auto flex flex-wrap items-center gap-2">
            {!r.awaitingConfirmation && <PauseButton run={pauseRunOf(r)} />}
            {runs.length > 1 && (
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => onStop(r)}>
                Stop this run
              </Button>
            )}
          </span>
          {r.pausedByYouAt && <PauseStatus run={pauseRunOf(r)} />}
        </li>
      ))}
    </ul>
  );
}

/**
 * Section 3 (N176): readiness, status, Start and Stop (§5.2, §7.4), where it
 * runs on paper, and the versions and status history passed in by the page.
 */
export function ExecutionSection({
  strategyId,
  strategyName,
  tags = [],
  status,
  run = null,
  runs: runsProp,
  rowVersion,
  dirty,
  definition,
  machine,
  volTarget,
  validation,
  latestText,
  draftTested,
  onChanged,
  history,
}: {
  strategyId: string;
  strategyName: string;
  /** N772: a test-tagged strategy's runs stop themselves 7 days after Start by default. */
  tags?: readonly string[] | undefined;
  status: StrategyStatus;
  /** Its paper run; a pause shows here with its reason and a Resume button (N286). */
  run?: StrategyRunStateDto | null;
  /** Every run that is not stopped, one per account (N308). */
  runs?: readonly StrategyRunStateDto[] | undefined;
  rowVersion: number;
  dirty: boolean;
  definition: StrategyDefinition;
  /** A state machine's document, for the Start summary (ADR 0124). */
  machine?: MachineDefinition | undefined;
  /** A vol-target allocation's document, for the Start summary (N994). */
  volTarget?: VolTargetDefinition | undefined;
  validation: ValidationState;
  latestText: string;
  draftTested: DraftTested;
  onChanged: (detail: StrategyDetailDto) => void;
  /** Versions and status history, rendered last. */
  history?: ReactNode;
}) {
  const { accounts } = useEditor();
  const [busy, setBusy] = useState<Busy>(null);
  const [dialog, setDialog] = useState<null | 'start' | 'stop'>(null);
  /** The one run Stop applies to (N308); undefined stops every run. */
  const [stopRun, setStopRun] = useState<StrategyRunStateDto | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [panelError, setPanelError] = useState<{ message: string; conflict: boolean } | null>(null);
  const [justStarted, setJustStarted] = useState(false);
  const [positions, setPositions] = useState<StartPositions>({
    summary: 'Checking…',
    notice: null,
  });
  useEffect(() => {
    if (dialog !== 'start') return;
    let cancelled = false;
    apiClient.positions.list().then(
      ({ positions: all }) => {
        if (cancelled) return;
        // N477: a new run never adopts an earlier run's positions; say so.
        setPositions(startPositions(all, strategyId));
      },
      () => !cancelled && setPositions({ summary: 'Could not be checked', notice: null }),
    );
    return () => {
      cancelled = true;
    };
  }, [dialog, strategyId]);
  const hintId = useId();

  async function act(kind: Exclude<Busy, null>, run: () => Promise<StrategyDetailDto>) {
    setBusy(kind);
    setError(null);
    setPanelError(null);
    try {
      onChanged(await run());
      setJustStarted(kind === 'start');
      setDialog(null);
    } catch (e) {
      const message = errorMessage(e, 'Something went wrong. Try again.');
      if (dialog) setError(message);
      else setPanelError({ message, conflict: e instanceof ApiError && e.code === 'conflict' });
    } finally {
      setBusy(null);
    }
  }

  const setStatus = (to: 'created' | 'under_testing') =>
    act('status', () => apiClient.strategies.update(strategyId, { rowVersion, status: to }));

  const running = status === 'actively_executing';
  const runs = runsProp ?? (run ? [run] : []);
  const paused = running && runs.length > 0 && runs.every((r) => r.status === 'paused');
  // Started but still waiting on Confirm Start (N462): from the runs' own confirmation state.
  const shownStatus = strategyDisplayStatus(status, runs);
  const awaiting = shownStatus === 'awaiting_confirmation';
  // Accounts with no run of this strategy yet: a strategy runs once per account (N308).
  const choices = accounts.filter((a) => !runs.some((r) => r.accountId === a.id));
  const legsAccount = [...definition.entry.orders, ...definition.exit.orders][0]?.accountId;
  const initialAccountId = choices.some((a) => a.id === legsAccount)
    ? legsAccount
    : (choices.find((a) => a.isDefault && a.mode === 'paper') ?? groupAccounts(choices).paper[0])
        ?.id;
  const canStart = status === 'under_testing' || status === 'off';
  const startBlocked =
    status === 'created'
      ? 'Move this strategy to Under testing before starting it.'
      : blockedByChecks(dirty, validation, 'starting');

  const errors = validation.kind === 'ready' ? validation.result.errors.length : 0;
  const warnings = validation.kind === 'ready' ? validation.result.warnings.length : 0;
  const legs = [...definition.entry.orders, ...definition.exit.orders];
  const accountNames = [...new Set(legs.map((l) => l.accountId))]
    .map((id) => accounts.find((a) => a.id === id)?.nickname)
    .filter((n): n is string => Boolean(n));
  const ex = definition.execution;

  return (
    <>
      <div className="grid gap-6 lg:grid-cols-2">
        <Card aria-labelledby="lifecycle-heading">
          <h2 id="lifecycle-heading" className="section-title">
            {paused
              ? 'Paused on paper'
              : awaiting
                ? DISPLAY_STATUS_LABELS.awaiting_confirmation
                : running
                  ? 'Running on paper'
                  : 'Ready to start'}
          </h2>
          {running && runs.length > 0 && (
            <RunList
              runs={runs}
              busy={busy !== null}
              onStop={(r) => {
                setError(null);
                setStopRun(r);
                setDialog('stop');
              }}
            />
          )}
          {runs
            // N671: a pause by hand reads on its run's line; the app's own keeps its panel.
            .filter((r) => r.status === 'paused' && !r.pausedByYouAt)
            .map((r) => (
              <PausedPanel key={r.runtimeId} strategyId={strategyId} run={r} />
            ))}
          {!running && (
            <ul className="mt-2 space-y-1 text-sm" aria-label="Before starting">
              <Check ok={canStart}>
                {canStart ? `Status is ${STATUS_LABELS[status]}` : 'Move it to Under testing first'}
              </Check>
              <Check ok={!dirty}>{dirty ? 'Save your changes first' : 'Saved'}</Check>
              <Check
                ok={
                  validation.kind === 'ready' && !validation.checking && errors === 0
                    ? true
                    : validation.kind === 'error' || errors > 0
                      ? false
                      : 'warn'
                }
              >
                {validation.kind === 'loading' ||
                (validation.kind === 'ready' && validation.checking) ? (
                  'Checking the strategy…'
                ) : validation.kind === 'error' ? (
                  <a href="#validation">Validation could not run</a>
                ) : errors > 0 ? (
                  <a href="#validation">
                    {errors === 1 ? '1 problem' : `${errors} problems`} under Validation
                  </a>
                ) : (
                  <>
                    Validation: no problems
                    {warnings > 0 && (
                      <>
                        {' · '}
                        <a href="#validation">
                          {warnings === 1 ? '1 warning' : `${warnings} warnings`}
                        </a>{' '}
                        to acknowledge
                      </>
                    )}
                  </>
                )}
              </Check>
              <Check ok={draftTested === 'matches' ? true : 'warn'}>
                <a href="#back-test">
                  {draftTested === 'matches'
                    ? 'Latest back test matches these rules'
                    : draftTested === 'not_tested'
                      ? 'Not back tested yet'
                      : DRAFT_TESTED_TEXT[draftTested]}
                </a>
              </Check>
            </ul>
          )}
          <p className="mt-3 text-sm">
            Status: <span className="font-medium">{DISPLAY_STATUS_LABELS[shownStatus]}</span>
            {paused && (
              <>
                {' · '}
                <span className="font-medium text-warn">Paused</span>
              </>
            )}
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {running ? (
              <>
                {choices.length > 0 && (
                  <Button
                    disabled={startBlocked !== null || busy !== null}
                    aria-describedby={startBlocked ? hintId : undefined}
                    onClick={() => {
                      setError(null);
                      setDialog('start');
                    }}
                  >
                    Start on another account
                  </Button>
                )}
                <Button
                  variant="danger"
                  onClick={() => {
                    setStopRun(undefined);
                    setDialog('stop');
                  }}
                  disabled={busy !== null}
                >
                  {runs.length > 1 ? 'Stop every run' : 'Stop execution'}
                </Button>
              </>
            ) : (
              <Button
                variant="primary"
                disabled={!canStart || startBlocked !== null || busy !== null}
                aria-describedby={startBlocked ? hintId : undefined}
                onClick={() => {
                  setError(null);
                  setDialog('start');
                }}
              >
                Start execution
              </Button>
            )}
            {(status === 'created' || status === 'off') && (
              <Button onClick={() => setStatus('under_testing')} disabled={busy !== null}>
                Move to Under testing
              </Button>
            )}
            {status === 'under_testing' && (
              <Button variant="ghost" onClick={() => setStatus('created')} disabled={busy !== null}>
                Move back to Created
              </Button>
            )}
          </div>
          {running && justStarted && (
            <div className="mt-3">
              <Alert tone="ok">
                Started on paper.{' '}
                <Link href={`/execution/strategies?started=${strategyId}`} className="underline">
                  Follow it in Execution
                </Link>
              </Alert>
            </div>
          )}
          {startBlocked && (!running || choices.length > 0) && (
            <p id={hintId} className="mt-2 text-sm text-ink-muted">
              {startBlocked}
            </p>
          )}
          {panelError && (
            <div className="mt-3">
              <Alert>
                {panelError.message}{' '}
                {panelError.conflict && (
                  <button
                    type="button"
                    className="underline"
                    onClick={() => window.location.reload()}
                  >
                    Reload the latest version
                  </button>
                )}
              </Alert>
            </div>
          )}
        </Card>
        <Card aria-labelledby="on-paper-heading">
          <h2 id="on-paper-heading" className="section-title">
            On paper
          </h2>
          <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
            <dt className="text-ink-muted">Send legs</dt>
            <dd className="text-content">{MULTI_LEG_LABELS[ex.multiLegPolicy]}</dd>
            <dt className="text-ink-muted">If a leg fails</dt>
            <dd className="text-content">{LEG_FAILURE_LABELS[ex.onLegFailure]}</dd>
            <dt className="text-ink-muted">{running ? 'Runs on' : 'Starts on'}</dt>
            <dd className="text-content">
              {running && runs.length > 0
                ? runs.map((r) => accountText(r.accountName, r.accountMode)).join(', ')
                : accountNames.length > 0
                  ? accountNames.join(', ')
                  : '—'}
            </dd>
            <dt className="text-ink-muted">Latest back test</dt>
            <dd className="text-content">{latestText}</dd>
          </dl>
          <p className="mt-1 text-xs text-ink-muted">
            Change how orders are sent under <a href="#order-handling-heading">Order handling</a>.
          </p>
          <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-sm">
            <Link href={`/execution/orders?strategy=${strategyId}`}>
              This strategy&rsquo;s orders ›
            </Link>
            <Link href={`/performance?strategy=${strategyId}`}>Its performance ›</Link>
          </div>
        </Card>
      </div>
      {history}

      {dialog === 'start' && validation.kind === 'ready' && (
        <StartDialog
          open
          onClose={() => setDialog(null)}
          strategyId={strategyId}
          strategyName={strategyName}
          tags={tags}
          definition={definition}
          machine={machine}
          volTarget={volTarget}
          adding={running}
          warnings={validation.result.warnings}
          backtest={[
            ['Latest back test', latestText],
            ['Rules since then', DRAFT_TESTED_TEXT[draftTested]],
          ]}
          positions={positions}
          choices={choices}
          initialAccountId={initialAccountId}
          busy={busy === 'start'}
          error={error}
          onConfirm={(acknowledgements, account, startingCapital, limits) =>
            act('start', () =>
              withLivePassword((password) =>
                apiClient.strategies.start(strategyId, {
                  password,
                  rowVersion,
                  mode: account.mode,
                  confirmed: true,
                  acknowledgements,
                  accountId: account.id,
                  startingCapital,
                  runUntil: limits.runUntil,
                  stopAfterFirstCycle: limits.stopAfterFirstCycle,
                  ...(account.mode === 'live' ? { liveConfirmed: true as const } : {}),
                }),
              ),
            )
          }
        />
      )}
      {dialog === 'stop' && (
        <StopDialog
          open
          onClose={() => setDialog(null)}
          busy={busy === 'stop'}
          error={error}
          accountName={runs.length > 1 ? stopRun?.accountName : undefined}
          runtimeIds={
            runs.length > 1 && stopRun ? [stopRun.runtimeId] : runs.map((r) => r.runtimeId)
          }
          wheel={definition.process !== undefined}
          onConfirm={({ reason, ...stopChoices }) =>
            act('stop', () =>
              apiClient.strategies.stop(strategyId, {
                rowVersion,
                ...stopChoices,
                ...(reason ? { reason } : {}),
                ...(runs.length > 1 && stopRun ? { runtimeId: stopRun.runtimeId } : {}),
              }),
            )
          }
        />
      )}
    </>
  );
}
