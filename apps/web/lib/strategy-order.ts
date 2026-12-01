/**
 * Strategy pickers list strategies by their own S number, newest (highest)
 * first, so a number is easy to find (N482). Strategies without a number go
 * last, by name.
 */
export function strategyNumberValue(labNumber: string | null | undefined): number | null {
  const m = labNumber ? /(\d+)/.exec(labNumber) : null;
  return m ? Number(m[1]) : null;
}

export function byStrategyNumberDesc<T extends { labNumber?: string | null; name: string }>(
  a: T,
  b: T,
): number {
  const na = strategyNumberValue(a.labNumber);
  const nb = strategyNumberValue(b.labNumber);
  if (na !== null && nb !== null && na !== nb) return nb - na;
  if (na !== null && nb === null) return -1;
  if (na === null && nb !== null) return 1;
  return a.name.localeCompare(b.name);
}

export function sortByStrategyNumberDesc<T extends { labNumber?: string | null; name: string }>(
  strategies: readonly T[],
): T[] {
  return [...strategies].sort(byStrategyNumberDesc);
}
