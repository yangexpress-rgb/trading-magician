/**
 * Execution › Strategies with any status (N617): every strategy that has ever
 * run. Its active runs as they are, then, for each strategy with no active run,
 * its latest stopped run (the stopped list comes newest first), so a stopped
 * strategy's number still opens its execution page. Undefined until the active
 * runs have loaded; the stopped ones join when they arrive.
 */
export function withStoppedStrategies<
  T extends { id: string; strategyId: string | null; status: string },
>(active: readonly T[] | undefined, stopped: readonly T[] | undefined): T[] | undefined {
  if (!active) return undefined;
  if (!stopped) return [...active];
  const seen = new Set(active.map((r) => r.strategyId ?? `run:${r.id}`));
  const ids = new Set(active.map((r) => r.id));
  const out = [...active];
  for (const r of stopped) {
    const key = r.strategyId ?? `run:${r.id}`;
    if (seen.has(key) || ids.has(r.id)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}
