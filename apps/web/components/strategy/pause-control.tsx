'use client';

import { ApiError } from '@tm/contracts';
import { formatDateTime, type DisplayPreferences } from '@tm/domain';
import { Alert, Button, Dialog } from '@tm/ui';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { useDisplayPrefs } from '@/components/display-prefs';
import { apiClient } from '@/lib/api-client';

function errorMessage(e: unknown, fallback: string): string {
  return e instanceof ApiError ? e.message : fallback;
}

/** The fields of a run the Pause control reads (N671). */
export interface PauseRun {
  runtimeId: string;
  status: 'running' | 'paused';
  /** ISO time a person paused it by hand, or null. */
  pausedByYouAt?: string | null | undefined;
  pauseReason?: string | null | undefined;
  /** The app's own pause lifts itself (N283, N301) unless it gave up. */
  autoResumes?: boolean | undefined;
}

/** "Dec 9, 8:01 AM PST" (N671), in the Profile time zone (N676). */
export function pausedSince(iso: string, prefs: DisplayPreferences): string {
  return formatDateTime(iso, prefs, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

/** "3 h 12 min", "4 min", "less than a minute", "2 d 1 h" (N671). */
export function pausedFor(fromIso: string, now: number): string {
  const mins = Math.max(0, Math.floor((now - Date.parse(fromIso)) / 60_000));
  if (mins < 1) return 'less than a minute';
  const d = Math.floor(mins / 1440);
  const h = Math.floor((mins % 1440) / 60);
  const m = mins % 60;
  if (d > 0) return h > 0 ? `${d} d ${h} h` : `${d} d`;
  if (h > 0) return m > 0 ? `${h} h ${m} min` : `${h} h`;
  return `${m} min`;
}

/** The clock for the elapsed time, refreshed each minute. */
function useMinuteClock(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);
  return now;
}

/**
 * How a paused run reads (N671, Yong 2026-12-09): a person's pause says so,
 * since when and for how long, and that nothing is checked; the app's own
 * pause keeps its reason and says it resumes automatically, so the two kinds
 * are never confused.
 */
export function PauseStatus({ run }: { run: PauseRun }) {
  const now = useMinuteClock();
  const prefs = useDisplayPrefs();
  if (run.status !== 'paused') return null;
  if (run.pausedByYouAt) {
    return (
      <span className="basis-full text-sm" data-testid="paused-by-you">
        <span className="font-medium text-warn">Paused by you</span>
        <span className="text-ink-muted">
          {' '}
          · since {pausedSince(run.pausedByYouAt, prefs)} · for {pausedFor(run.pausedByYouAt, now)}
        </span>
        <span className="block text-ink-muted">
          While paused, the app is not checking this strategy&rsquo;s entries or exits.
        </span>
      </span>
    );
  }
  return (
    <span className="basis-full text-sm" data-testid="paused-by-app">
      <span className="font-medium text-warn">Paused by the app</span>
      <span className="text-ink-muted">
        {' '}
        — {run.pauseReason ?? 'no reason was recorded'}
        {run.autoResumes ? ' · resumes automatically' : ''}
      </span>
    </span>
  );
}

/**
 * Pause and Unpause for one run (N671, ADR 0185). Pause asks once, saying how
 * many working orders it cancels and that positions stay; Unpause is one tap.
 * On a run the app paused, Keep paused turns it into a pause by hand, which
 * no longer resumes on its own. Stop stays beside it either way.
 */
export function PauseButton({
  run,
  className,
  onDone,
}: {
  run: PauseRun;
  className?: string;
  /** After the change, e.g. to reload the page's data. */
  onDone?: () => void;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [working, setWorking] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const done = () => {
    setBusy(false);
    setOpen(false);
    if (onDone) onDone();
    router.refresh();
  };
  const fail = (fallback: string) => (e: unknown) => {
    setError(errorMessage(e, fallback));
    setBusy(false);
  };

  if (run.status === 'paused' && run.pausedByYouAt) {
    return (
      <>
        <Button
          size="sm"
          variant="primary"
          className={className}
          disabled={busy}
          onClick={() => {
            setBusy(true);
            setError(null);
            apiClient.execution
              .unpause(run.runtimeId)
              .then(done, fail('Could not unpause it. Try again.'));
          }}
        >
          {busy ? 'Unpausing…' : 'Unpause'}
        </Button>
        {error && (
          <span className="basis-full">
            <Alert>{error}</Alert>
          </span>
        )}
      </>
    );
  }

  const appPaused = run.status === 'paused';
  return (
    <>
      <Button
        size="sm"
        className={className}
        disabled={busy}
        onClick={() => {
          setError(null);
          setWorking(null);
          setOpen(true);
          apiClient.execution.pauseInfo(run.runtimeId).then(
            (r) => setWorking(r.workingOrders),
            () => setWorking(null),
          );
        }}
      >
        {appPaused ? 'Keep paused' : 'Pause'}
      </Button>
      {open && (
        <Dialog
          open
          onClose={() => setOpen(false)}
          title={appPaused ? 'Keep it paused until you unpause it?' : 'Pause this strategy?'}
          description={pauseText(working)}
        >
          <p className="text-sm text-ink-muted">
            {appPaused
              ? 'It no longer resumes on its own. '
              : 'It makes no decisions and places no orders until you unpause it. '}
            Unpause carries on with the same positions and cycles from its next decision moment.
          </p>
          {error && (
            <div className="mt-3">
              <Alert>{error}</Alert>
            </div>
          )}
          <div className="mt-4 flex justify-end gap-2">
            <Button onClick={() => setOpen(false)}>Cancel</Button>
            <Button
              variant="primary"
              disabled={busy}
              onClick={() => {
                setBusy(true);
                setError(null);
                apiClient.execution
                  .pause(run.runtimeId)
                  .then(done, fail('Could not pause it. Try again.'));
              }}
            >
              {busy ? 'Pausing…' : appPaused ? 'Keep paused' : 'Pause'}
            </Button>
          </div>
        </Dialog>
      )}
    </>
  );
}

/** The confirmation's plain statement (N671). */
export function pauseText(working: number | null): string {
  const what =
    working === null
      ? "Pausing cancels this strategy's working orders."
      : working === 0
        ? 'This strategy has no working orders to cancel.'
        : `Pausing cancels this strategy's ${working} working order${working === 1 ? '' : 's'}.`;
  return `${what} Its positions stay as they are.`;
}
