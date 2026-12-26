'use client';

import type { BacktestRunnerStatus, BacktestRunsOn } from '@tm/db';
import { formatDateTime, type DisplayPreferences } from '@tm/domain';
import { Badge, Button } from '@tm/ui';
import { useState, useTransition } from 'react';
import { setBacktestRunner } from './actions';
import { studioContactText } from './backtest-runner-text';

/**
 * N817 (ADR 0223, decision 9): where back tests run, Railway or the Mac Studio. The owner
 * changes it here; everyone else sees it. Nothing switches it by itself, and while it is the
 * Mac Studio, back tests wait for it rather than run on Railway, except the kinds its store has
 * no data for (N836).
 */
export function BacktestRunnerPanel({
  status,
  canChange,
  prefs,
}: {
  status: BacktestRunnerStatus;
  canChange: boolean;
  prefs: DisplayPreferences;
}) {
  const [choice, setChoice] = useState<BacktestRunsOn>(status.runsOn);
  const [busy, start] = useTransition();
  const when = (iso: string) =>
    formatDateTime(iso, prefs, { dateStyle: 'medium', timeStyle: 'short' });
  return (
    <section aria-labelledby="backtest-runner-heading" className="mt-6 border-t border-line pt-4">
      <h3 id="backtest-runner-heading" className="text-sm font-semibold">
        Back tests run on
      </h3>
      <p className="mt-1 mb-3 text-sm text-ink-muted">
        Railway is the app&apos;s server. The Mac Studio is the computer that is the ML host; it
        reads prices only from its own market store. While this is the Mac Studio, daily, hourly and
        5-minute back tests wait for it and never move to Railway by themselves. Options back tests,
        and hourly and 5-minute ones that start before 2020, still run on Railway, because the Mac
        Studio&apos;s store doesn&apos;t have all their data yet; each run shows where it ran.
      </p>
      <fieldset className="space-y-2 text-sm" disabled={!canChange || busy}>
        <legend className="sr-only">Where back tests run</legend>
        <label className="flex items-center gap-2">
          <input
            type="radio"
            name="backtest-runs-on"
            checked={choice === 'railway'}
            onChange={() => setChoice('railway')}
          />
          <span>Railway</span>
          {status.runsOn === 'railway' && <Badge tone="info">Now</Badge>}
        </label>
        <label className="flex items-center gap-2">
          <input
            type="radio"
            name="backtest-runs-on"
            checked={choice === 'studio'}
            onChange={() => setChoice('studio')}
          />
          <span>Mac Studio</span>
          {status.runsOn === 'studio' && <Badge tone="info">Now</Badge>}
        </label>
      </fieldset>
      <p className="mt-2 text-sm" data-testid="studio-contact">
        {studioContactText(status, when)}
      </p>
      {canChange ? (
        <div className="mt-3">
          <Button
            size="sm"
            type="button"
            disabled={busy || choice === status.runsOn}
            onClick={() => start(() => setBacktestRunner(choice))}
          >
            Save
          </Button>
        </div>
      ) : (
        <p className="mt-2 text-xs text-ink-muted">Only the app&apos;s owner changes this.</p>
      )}
    </section>
  );
}
