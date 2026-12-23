'use client';

import { Button } from '@tm/ui';
import { useActionState } from 'react';
import { requestBenchmarkAction, type BenchmarkRunState } from '../../actions';

/** An admin repeats a finished run to time or check the ML host (N807). */
export function BenchmarkRunButton({ runId }: { runId: string }) {
  const [state, action, pending] = useActionState<BenchmarkRunState, FormData>(
    requestBenchmarkAction,
    {},
  );
  return (
    <form action={action} className="flex flex-col items-start gap-1">
      <input type="hidden" name="runId" value={runId} />
      <Button type="submit" variant="secondary" disabled={pending}>
        Run again as a benchmark
      </Button>
      <span className="text-xs text-ink-muted">
        Times the ML host on this run&rsquo;s own seed, settings and saved labels. It isn&rsquo;t a
        new discovery attempt, and it never opens the lockbox.
      </span>
      {state.error && (
        <span role="alert" className="text-xs text-danger">
          {state.error}
        </span>
      )}
    </form>
  );
}
