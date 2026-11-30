/**
 * A strategy page's title, led by its own S number so each in-app tab is
 * recognisable (N444). Never a theory T number.
 */
export function strategyTitle(
  strategy: { labNumber: string | null; name: string } | null,
  suffix?: string,
): string {
  if (!strategy) return suffix ? `Strategy ${suffix}` : 'Strategy';
  const label = strategy.labNumber ? `${strategy.labNumber} ${strategy.name}` : strategy.name;
  return suffix ? `${label} · ${suffix}` : label;
}
