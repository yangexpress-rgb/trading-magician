'use client';

import type { SimChecklistRunDto } from '@tm/contracts';
import { Alert, Badge, Button } from '@tm/ui';
import { useCallback, useEffect, useState } from 'react';
import { apiClient } from '@/lib/api-client';

const OUTCOME: Record<
  SimChecklistRunDto['results'][number]['outcome'],
  { label: string; tone: 'ok' | 'danger' | 'info' | 'neutral' }
> = {
  pass: { label: 'Pass', tone: 'ok' },
  fail: { label: 'Fail', tone: 'danger' },
  answered: { label: 'Answer', tone: 'info' },
  skipped: { label: 'Not run', tone: 'neutral' },
};

const STATE: Record<SimChecklistRunDto['state'], string> = {
  waiting: 'Waiting for the regular session (it starts by 3:45 PM New York at the latest)',
  running: 'Running…',
  done: 'Done',
  failed: 'Stopped',
};

/**
 * N965 (ADR 0247): the simulator test checklist that v5 requires before any
 * live order. It places one-share SPY orders on this platform's SIM account in
 * the regular session and sells back what it bought.
 */
export function SimChecklist({ platformId }: { platformId: string }) {
  const [runs, setRuns] = useState<SimChecklistRunDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setRuns((await apiClient.brokers.simChecklists(platformId)).runs);
    } catch {
      setRuns([]);
    }
  }, [platformId]);
  useEffect(() => {
    void load();
  }, [load]);
  const latest = runs?.[0];
  const open = latest && (latest.state === 'waiting' || latest.state === 'running');
  useEffect(() => {
    if (!open) return;
    const timer = setInterval(() => void load(), 10_000);
    return () => clearInterval(timer);
  }, [open, load]);

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      await apiClient.brokers.runSimChecklist(platformId);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not start the checklist.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="SIM test checklist" className="mt-3 space-y-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">SIM test checklist</span>
        <Button size="sm" disabled={busy || !!open} onClick={() => void run()}>
          {open ? 'Checklist asked for' : 'Run the SIM checklist'}
        </Button>
      </div>
      <p className="text-ink-muted">
        Places one-share SPY orders on this SIM account in the regular session, then sells back what
        it bought. Needed once before any live order. Simulated fills (instant).
      </p>
      {error && <Alert>{error}</Alert>}
      {latest && (
        <div>
          <p>
            {STATE[latest.state]}
            {latest.finishedAt ? ` · ${new Date(latest.finishedAt).toLocaleString()}` : ''}
            {latest.message ? ` · ${latest.message}` : ''}
          </p>
          {latest.results.length > 0 && (
            <ul className="mt-2 space-y-1">
              {latest.results.map((r) => (
                <li key={r.item} className="flex flex-wrap items-baseline gap-2">
                  <Badge tone={OUTCOME[r.outcome].tone}>{OUTCOME[r.outcome].label}</Badge>
                  <span className="font-medium">{r.question}</span>
                  <span className="text-content">{r.detail}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
