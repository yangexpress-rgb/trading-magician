import type { BacktestInputs } from './inputs';

/**
 * Which back tests a later one replaces (N802; owner, 2026-12-22).
 *
 * The same rules over the same dates give another result once the engine or the data changes
 * (members registered later, prices re-adjusted). A completed run is superseded by the newest
 * completed run with the same rules and the same inputs. Stored runs are never rewritten: this is
 * read from the runs, so it needs no flag that could go stale.
 */
export interface SupersedableRun {
  id: string;
  status: string;
  definitionHash: string;
  inputs: BacktestInputs;
  createdAt: Date | string;
}

/**
 * What a result depends on, as one key: the rules and every input but two that only say where a
 * value came from (the look back the dates were picked with, and the capital's source).
 */
export function rerunKey(run: Pick<SupersedableRun, 'definitionHash' | 'inputs'>): string {
  const inputs = Object.entries(run.inputs)
    .filter(([k, v]) => k !== 'lookback' && k !== 'capitalSource' && v !== undefined)
    .map(([k, v]) => [k, Array.isArray(v) ? [...v].sort() : v] as const)
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify([run.definitionHash, inputs]);
}

/** For each superseded run's id, the run that replaces it. */
export function supersededRuns<T extends SupersedableRun>(runs: readonly T[]): Map<string, T> {
  const at = (r: T) => new Date(r.createdAt).getTime();
  const newest = new Map<string, T>();
  const completed = runs.filter((r) => r.status === 'completed');
  for (const r of completed) {
    const key = rerunKey(r);
    const best = newest.get(key);
    if (!best || at(r) > at(best)) newest.set(key, r);
  }
  const out = new Map<string, T>();
  for (const r of completed) {
    const best = newest.get(rerunKey(r)) as T;
    if (at(best) > at(r)) out.set(r.id, best);
  }
  return out;
}
