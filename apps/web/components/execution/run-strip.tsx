'use client';

import { ApiError } from '@tm/contracts';
import {
  DISPLAY_STATUS_LABELS,
  formatDateTime,
  type DisplayPreferences,
  type DisplayStatus,
} from '@tm/domain';
import { Button } from '@tm/ui';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { AccountLabel } from '@/components/accounts/account-label';
import { useDisplayPrefs } from '@/components/display-prefs';
import { PauseButton, PauseStatus } from '@/components/strategy/pause-control';
import { StopDialog } from '@/components/strategy/stop-dialog';
import { apiClient } from '@/lib/api-client';

export interface StripRun {
  runtimeId: string;
  accountName: string;
  accountMode: 'paper' | 'live';
  status: 'running' | 'paused';
  awaitingConfirmation: boolean;
  /** ISO time the run started. */
  startedAt: string;
  /** N671: ISO time a person paused it, or null. */
  pausedByYouAt: string | null;
  pauseReason: string | null;
  /** The app's own pause lifts itself (N283, N301). */
  autoResumes: boolean;
}

function since(iso: string, prefs: DisplayPreferences): string {
  return formatDateTime(iso, prefs, { month: 'short', day: 'numeric', year: 'numeric' });
}

/**
 * The run strip at the top of a strategy's execution page (N666; Yong
 * 2026-12-09): each active run's account, Paper or Live, since when and its
 * status, with that run's Stop execution right beside it, so a run can be
 * stopped without scrolling. Stop opens the same confirmation as the Strategy
 * Lab run card (one run alone stops the strategy; with several runs each
 * button stops only its own); it never stops in one click. With no active run
 * the strip shows the status only.
 */
export function RunStrip({
  strategyId,
  rowVersion,
  runs,
  displayStatus,
  wheel,
}: {
  strategyId: string;
  rowVersion: number;
  runs: readonly StripRun[];
  displayStatus: DisplayStatus;
  /** An options process: the dialog says what stopping means for its book (O280). */
  wheel: boolean;
}) {
  const router = useRouter();
  const prefs = useDisplayPrefs();
  const [stopRun, setStopRun] = useState<StripRun | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Runs stopped here, hidden at once while the page reloads its data. */
  const [stopped, setStopped] = useState<ReadonlySet<string>>(new Set());
  const several = runs.length > 1;
  const shown = runs.filter((r) => !stopped.has(r.runtimeId));

  return (
    <section
      aria-label="Runs"
      className="mb-4 rounded-md border border-line bg-surface text-sm"
      data-testid="run-strip"
    >
      {shown.length === 0 ? (
        <p className="px-3 py-2 text-ink-muted">
          Not running now · Status:{' '}
          <span className="font-medium text-ink">
            {stopped.size > 0 ? DISPLAY_STATUS_LABELS.off : DISPLAY_STATUS_LABELS[displayStatus]}
          </span>
        </p>
      ) : (
        <ul className="divide-y divide-line">
          {shown.map((r) => (
            <li
              key={r.runtimeId}
              className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2"
              aria-label={`Run on ${r.accountName}`}
            >
              <AccountLabel name={r.accountName} mode={r.accountMode} className="font-medium" />
              {r.status !== 'paused' && (
                <span
                  className={
                    r.awaitingConfirmation ? 'font-medium text-info' : 'font-medium text-ok'
                  }
                >
                  {r.awaitingConfirmation ? DISPLAY_STATUS_LABELS.awaiting_confirmation : 'Running'}
                </span>
              )}
              <span className="text-ink-muted">
                {r.status === 'paused' ? 'started' : 'since'} {since(r.startedAt, prefs)}
              </span>
              {/* N671: Pause (or Unpause) beside Stop, which stays available while paused. */}
              {!r.awaitingConfirmation && (
                <PauseButton run={r} className="ml-auto phone:min-h-11" />
              )}
              <Button
                size="sm"
                variant="danger"
                className={r.awaitingConfirmation ? 'ml-auto phone:min-h-11' : 'phone:min-h-11'}
                disabled={busy}
                onClick={() => {
                  setError(null);
                  setStopRun(r);
                }}
              >
                Stop execution
              </Button>
              {/* N671: who paused it, since when, and whether it resumes on its own. */}
              <PauseStatus run={r} />
            </li>
          ))}
        </ul>
      )}
      {stopRun && (
        <StopDialog
          open
          onClose={() => setStopRun(null)}
          busy={busy}
          error={error}
          accountName={several ? stopRun.accountName : undefined}
          runtimeIds={several ? [stopRun.runtimeId] : runs.map((r) => r.runtimeId)}
          wheel={wheel}
          onConfirm={({ reason, ...choices }) => {
            setBusy(true);
            setError(null);
            apiClient.strategies
              .stop(strategyId, {
                rowVersion,
                ...choices,
                ...(reason ? { reason } : {}),
                ...(several ? { runtimeId: stopRun.runtimeId } : {}),
              })
              .then(
                () => {
                  setStopped(
                    (prev) =>
                      new Set([
                        ...prev,
                        ...(several ? [stopRun.runtimeId] : runs.map((r) => r.runtimeId)),
                      ]),
                  );
                  setStopRun(null);
                  setBusy(false);
                  router.refresh();
                },
                (e: unknown) => {
                  setError(
                    e instanceof ApiError
                      ? e.code === 'conflict'
                        ? 'This strategy changed since the page loaded. Reload the page and try again.'
                        : e.message
                      : 'Could not stop it. Try again.',
                  );
                  setBusy(false);
                },
              );
          }}
        />
      )}
    </section>
  );
}
