'use client';

import type { RunDetailKindDto, RuntimeSummaryDto } from '@tm/contracts';
import { cx } from '@tm/ui';
import Link from 'next/link';
import { strategyExecutionPath } from '@/lib/execution-tabs';
import { formatPct, formatSignedMoney } from '@/lib/backtest-text';
import { signTone } from '@/lib/sign-tone';

/**
 * Where a state machine's cycle figures would be (brief v0.2 §3.5): it is measured
 * by its stays, so it points at its States in Performance instead.
 */
export function SeeStates({
  strategyId,
  short = false,
  execution = false,
}: {
  strategyId: string;
  short?: boolean;
  /** In Execution: open the strategy's execution page, its state and stays (N616). */
  execution?: boolean;
}) {
  return (
    <Link
      href={
        execution
          ? strategyExecutionPath(strategyId)
          : `/performance?strategy=${encodeURIComponent(strategyId)}`
      }
      className="text-sm text-ink-muted underline"
      title="A state machine is measured by its stays: days and P/L in each state since Start. Win rate and other cycle figures do not apply."
    >
      {short ? 'See States' : 'State machine: see States'}
    </Link>
  );
}

/**
 * A run's cycles by outcome (N280): each count is a larger figure in its own colour
 * (completed green, active blue, rejected red, entering amber; a zero stays grey) above a
 * small label (N281). With `onOpen` (phones, mobile cockpit §2.4) each figure is its own
 * tap target that opens the orders behind it. With `allRuns` the track record
 * counts every run of the strategy, as Execution › Strategies' list and the
 * execution page's Results card do (N677): Completed and Rejected, then Win rate
 * and Realized P/L; Active and Entering stay this run's. Realized P/L names its
 * scope, "(all runs)", beside the run's own Gain % (N751).
 */
export function CycleCounts({
  cycles,
  allRuns,
  onOpen,
  machine,
}: {
  cycles: RuntimeSummaryDto['cycles'];
  allRuns?: RuntimeSummaryDto['allRuns'] | undefined;
  onOpen?: (kind: RunDetailKindDto, column: string) => void;
  /** A state machine's run: no cycle counts, a link to its States (brief v0.2 §3.5). */
  machine?: { strategyId: string } | undefined;
}) {
  if (machine)
    return (
      <div className="mt-2">
        <p className="text-xs font-semibold text-ink-muted">Cycles</p>
        <SeeStates strategyId={machine.strategyId} execution />
      </div>
    );
  const parts: { n: number; label: string; hint: string; tone: string; kind: RunDetailKindDto }[] =
    [
      {
        n: allRuns ? allRuns.completed : cycles.completed,
        label: 'completed',
        hint: 'Entry filled and every lot it opened has closed',
        tone: 'text-ok',
        kind: allRuns ? 'all_completed' : 'completed',
      },
      {
        n: cycles.active,
        label: 'active',
        hint: 'Entry filled; the position is open or exiting',
        tone: 'text-info',
        kind: 'active',
      },
      {
        n: allRuns ? allRuns.rejected : cycles.rejected,
        label: 'rejected',
        hint: 'Never started: nothing filled (refused by a risk limit, rejected, canceled or expired)',
        tone: 'text-danger',
        kind: allRuns ? 'all_rejected' : 'rejected',
      },
    ];
  if (cycles.entering > 0)
    parts.push({
      n: cycles.entering,
      label: 'entering',
      hint: 'Entry orders still working',
      tone: 'text-warn',
      kind: 'entering',
    });
  const rate =
    allRuns && allRuns.completed > 0 ? ((allRuns.wins / allRuns.completed) * 100).toFixed(0) : null;
  return (
    <div className="mt-2">
      <p className="text-xs font-semibold text-ink-muted">Cycles</p>
      <dl
        className="mt-0.5 flex flex-wrap gap-x-5 gap-y-1"
        aria-label={allRuns ? 'Cycles' : 'Cycles this run'}
      >
        {parts.map((p) => {
          return onOpen ? (
            <div key={p.label}>
              <dt className="sr-only">{p.label}</dt>
              <dd>
                <button
                  type="button"
                  className="flex min-h-11 min-w-11 flex-col items-start justify-center rounded-md px-1 text-left hover:bg-surface-2"
                  aria-label={`${p.n} ${p.label}: show these orders`}
                  onClick={() => onOpen(p.kind, p.label.charAt(0).toUpperCase() + p.label.slice(1))}
                >
                  <span
                    className={cx(
                      'text-xl font-bold leading-tight tabular-nums',
                      p.n > 0 ? p.tone : 'text-ink-muted',
                    )}
                  >
                    {p.n}
                  </span>
                  <span className="text-xs text-ink-muted">{p.label}</span>
                </button>
              </dd>
            </div>
          ) : (
            <div key={p.label} title={p.hint} className="flex flex-col">
              <dt className="order-2 text-xs text-ink-muted">{p.label}</dt>
              <dd
                className={cx(
                  'order-1 text-xl font-bold leading-tight tabular-nums',
                  p.n > 0 ? p.tone : 'text-ink-muted',
                )}
              >
                {p.n}
              </dd>
            </div>
          );
        })}
      </dl>
      {allRuns && (
        <>
          <p className="mt-1 text-sm">
            <span className="text-ink-muted">Win rate </span>
            <span className="font-semibold tabular-nums">
              {rate === null ? '—' : `${formatPct(rate)} (${allRuns.wins} of ${allRuns.completed})`}
            </span>
            <span className="text-ink-muted"> · Realized P/L (all runs) </span>
            <span className={cx('font-semibold tabular-nums', signTone(allRuns.realizedPnl))}>
              {formatSignedMoney(allRuns.realizedPnl)}
            </span>
          </p>
          <p className="text-xs text-ink-muted">
            Completed, rejected, win rate and realized P/L count every run of the strategy
            {allRuns.runs > 1 ? ` (${allRuns.runs} runs)` : ''}; active and entering are this
            run&apos;s.
          </p>
        </>
      )}
    </div>
  );
}
