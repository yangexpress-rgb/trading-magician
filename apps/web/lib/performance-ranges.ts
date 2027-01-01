/**
 * Performance › Results quick date ranges (N491): 1D 1W 1M 3M 6M YTD 1Y All,
 * styled like Price charts' Range buttons. Each sets From to the same date one
 * period back (1D: today; YTD: 1 January) and clears To, so the range runs to
 * now; All clears both. Dates are calendar days in the profile's time zone.
 */

export const PERFORMANCE_RANGES = [
  { id: '1d', label: '1D', title: 'Today' },
  { id: '1w', label: '1W', title: 'Past week' },
  { id: '1m', label: '1M', title: 'Past month' },
  { id: '3m', label: '3M', title: 'Past 3 months' },
  { id: '6m', label: '6M', title: 'Past 6 months' },
  { id: 'ytd', label: 'YTD', title: 'Year to date' },
  { id: '1y', label: '1Y', title: 'Past year' },
  { id: 'all', label: 'All', title: 'All dates' },
] as const;
export type PerformanceRange = (typeof PERFORMANCE_RANGES)[number]['id'];

/** A YYYY-MM-DD date moved back by whole days or months (a short month keeps its last day). */
function back(date: string, unit: 'day' | 'month', n: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  if (unit === 'day') {
    const t = new Date(Date.UTC(y, m - 1, d - n));
    return t.toISOString().slice(0, 10);
  }
  const first = new Date(Date.UTC(y, m - 1 - n, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(d, last));
  return first.toISOString().slice(0, 10);
}

/** The From/To a quick range stands for, given today's date. */
export function rangeDates(
  range: PerformanceRange,
  today: string,
): { from: string | undefined; to: undefined } {
  const from = (() => {
    switch (range) {
      case '1d':
        return today;
      case '1w':
        return back(today, 'day', 7);
      case '1m':
        return back(today, 'month', 1);
      case '3m':
        return back(today, 'month', 3);
      case '6m':
        return back(today, 'month', 6);
      case 'ytd':
        return `${today.slice(0, 4)}-01-01`;
      case '1y':
        return back(today, 'month', 12);
      case 'all':
        return undefined;
    }
  })();
  return { from, to: undefined };
}

/**
 * The quick range a From/To matches, if any (a hand-picked range presses none).
 * Two ranges can start on the same day (1D and YTD on 1 January, 1W and YTD on
 * 8 January): the one just picked wins, else the shorter.
 */
export function rangeOf(
  dates: { from?: string | undefined; to?: string | undefined },
  today: string,
  picked?: PerformanceRange,
): PerformanceRange | undefined {
  if (dates.to) return undefined;
  if (picked && rangeDates(picked, today).from === dates.from) return picked;
  return PERFORMANCE_RANGES.find((r) => rangeDates(r.id, today).from === dates.from)?.id;
}
