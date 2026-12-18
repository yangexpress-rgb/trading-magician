/**
 * N785 (spec Dec 18 P2-6): why a failed back test failed, and whether it was retried, from
 * what the run already stores (its error text and how many attempts it took), so runs that
 * failed before this existed read the same way.
 */
export const FAILURE_CAUSES = ['stopped_responding', 'data', 'engine'] as const;
export type FailureCause = (typeof FAILURE_CAUSES)[number];

export interface RunFailure {
  cause: FailureCause;
  /** The cause in words, for the run page and the connector. */
  causeText: string;
  /** Attempts the run took, 1 when it was never retried. */
  attempts: number;
  retried: boolean;
  /** Whether it was retried, in words. */
  retryText: string;
}

/** The text the queue writes when a run's worker stopped sending its heartbeat (Core 0007). */
export const STOPPED_RESPONDING_TEXT = 'The back test stopped responding';
/** The start of the text the worker writes for an error inside the engine. */
export const ENGINE_FAILURE_TEXT = 'The back test could not be completed.';

const CAUSE_TEXT: Record<FailureCause, string> = {
  stopped_responding:
    'Timed out: the worker running it stopped responding (no heartbeat for 3 minutes)',
  data: 'Data: the bars or data it needs could not be loaded, or the strategy asks for data the back tester does not have',
  engine: 'Engine error: the simulation itself failed',
};

export function runFailure(error: string | null, attempts: number): RunFailure {
  const text = error ?? '';
  const cause: FailureCause = text.startsWith(STOPPED_RESPONDING_TEXT)
    ? 'stopped_responding'
    : text.startsWith(ENGINE_FAILURE_TEXT) || text === ''
      ? 'engine'
      : 'data';
  const n = Math.max(1, attempts);
  const retried = n > 1;
  const retryText = retried
    ? cause === 'stopped_responding'
      ? `Retried ${n - 1 === 1 ? 'once' : `${n - 1} times`}; every attempt stopped responding, so it was given up after ${n} attempts`
      : `Retried ${n - 1 === 1 ? 'once' : `${n - 1} times`} after an earlier attempt stopped responding; attempt ${n} failed as above`
    : cause === 'stopped_responding'
      ? 'Not retried'
      : 'Not retried: the same inputs would fail the same way';
  return { cause, causeText: CAUSE_TEXT[cause], attempts: n, retried, retryText };
}
