import {
  factorStoreHasRows,
  fillPatternEventPaths,
  patternsWithoutPaths,
  type Database,
} from '@tm/db';
import type { Logger } from 'pino';
import { setupRuns } from '../setup-runs';

/**
 * Stores each pattern occurrence's event-study path (N499, ADR 0143), from the
 * factor store the Research Store holds, so the pattern pages stop reading the
 * factor store and the cloud's copy can later be dropped (on Yong's go-ahead).
 * New occurrences from the cloud's own miner are filled the same way; the
 * Local Companion sends its paths with each scan. Once nothing is left to
 * fill, a pass costs one indexed read.
 */

export interface EventPathLoop {
  stop(): Promise<void>;
}

export interface EventPathPassResult {
  patterns: number;
  occurrences: number;
  /** Patterns that still have occurrences to fill after this pass. */
  more: boolean;
  skipped?: 'no factor store';
}

/** One pass: up to `patternsPerPass` patterns, each filled until done or the time budget runs out. */
export async function fillEventPathsPass(
  research: Database,
  options: { patternsPerPass?: number; budgetMs?: number; now?: () => number } = {},
): Promise<EventPathPassResult> {
  const now = options.now ?? Date.now;
  const until = now() + (options.budgetMs ?? 60_000);
  const todo = await patternsWithoutPaths(research, options.patternsPerPass ?? 25);
  if (todo.length === 0) return { patterns: 0, occurrences: 0, more: false };
  if (!(await factorStoreHasRows(research)))
    return { patterns: 0, occurrences: 0, more: true, skipped: 'no factor store' };
  let patterns = 0;
  let occurrences = 0;
  for (const { patternId, horizon } of todo) {
    if (now() >= until) return { patterns, occurrences, more: true };
    for (;;) {
      const filled = await fillPatternEventPaths(research, patternId, horizon);
      occurrences += filled;
      if (filled === 0 || now() >= until) break;
    }
    patterns += 1;
  }
  return { patterns, occurrences, more: true };
}

export function startEventPathLoop(options: {
  research: Database;
  logger: Pick<Logger, 'info' | 'warn' | 'error'>;
  /** Between passes while there is work; idle passes wait `idleMs`. */
  pollMs?: number;
  idleMs?: number;
}): EventPathLoop {
  const pollMs = options.pollMs ?? 5_000;
  const idleMs = options.idleMs ?? 15 * 60_000;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let saidSkipped = false;

  const pass = async (): Promise<number> => {
    try {
      const result = await setupRuns.time('railway.event-paths', () =>
        fillEventPathsPass(options.research),
      );

      if (result.skipped) {
        if (!saidSkipped)
          options.logger.warn(
            'event paths: occurrences without a stored path, and no factor store here to fill them from',
          );
        saidSkipped = true;
        return idleMs;
      }
      if (result.occurrences > 0) options.logger.info(result, 'event paths filled');
      return result.more ? pollMs : idleMs;
    } catch (err) {
      options.logger.error({ err }, 'event path pass failed');
      return idleMs;
    }
  };

  const schedule = (waitMs: number) => {
    if (stopped) return;
    timer = setTimeout(() => {
      running = pass().then(schedule);
    }, waitMs);
  };
  running = pass().then(schedule);

  return {
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await running;
    },
  };
}
