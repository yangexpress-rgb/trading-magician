import type { EquityPoint, ProcessTimelineHolding, ProcessTimelineRow } from '@tm/backtest';

/**
 * Positions rows at their own date's close (N459): a back test report reads
 * on one date basis, so each row's holdings are valued at the close the
 * equity curve values that date at, not at the close the engine had when the
 * fill happened (for a fill at the open, the day before's). Runs since N459
 * carry the date's close on each holding; older rules and state-machine runs
 * rebuild it from the equity curve where that date's book held one stock.
 * Nothing stored changes: this is how the same run is shown.
 */

export interface MarkedHolding extends ProcessTimelineHolding {
  /** The mark shown: the row date's close where known. */
  shownMark: string | null;
  /** The value shown, at `shownMark`; '' when not known. */
  shownValue: string;
  /**
   * Set when the mark shown is not the row date's close: the date of the close
   * it is, or 'fill' for the close the engine had when the fill happened.
   */
  markFrom?: string | 'fill';
}

export interface MarkedRow extends ProcessTimelineRow {
  holdingsShown: MarkedHolding[];
  /** Cash + holdings at the marks shown. */
  equityShown: string;
  exposureShown: string;
  /** Whether every holding is at the row date's close. */
  atDateClose: boolean;
}

const nyDay = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** The New York date (`YYYY-MM-DD`) of an ISO time. */
export function marketDay(iso: string): string {
  return nyDay.format(new Date(iso));
}

const cents = (n: number) => n.toFixed(2);

/**
 * Marks the rows for display. `equity` is a rules or state-machine run's
 * equity curve, for older runs; a process run passes none, its marks being
 * the date's close already. `complete` says every row of the run is in `rows`, so the last row of
 * each date is known.
 */
export function markRows(
  rows: readonly ProcessTimelineRow[],
  equity: readonly EquityPoint[] | undefined,
  complete: boolean,
): MarkedRow[] {
  // Older runs: each date's last equity point, and the book that ended the date.
  const dayEnd = new Map<string, EquityPoint>();
  for (const p of equity ?? []) dayEnd.set(marketDay(p.time), p);
  const lastRowOf = new Map<string, ProcessTimelineRow>();
  for (const r of rows) lastRowOf.set(r.on, r);
  const lastOn = rows.at(-1)?.on;
  const derivedClose = (on: string, sym: string): number | undefined => {
    // The date's last row must be known: a later row exists or every row is loaded.
    if (!complete && on === lastOn) return undefined;
    const end = dayEnd.get(on);
    const book = lastRowOf.get(on)?.after.holdings ?? [];
    const only = book.length === 1 ? book[0] : undefined;
    if (!end || !only || only.symbol !== sym || only.qty === 0) return undefined;
    if (!only.label.endsWith(' shares')) return undefined;
    return Number(end.netExposure) / only.qty;
  };

  return rows.map((r) => {
    let atDateClose = true;
    let gross = 0;
    const holdingsShown = r.after.holdings.map((h): MarkedHolding => {
      if (h.dayMark !== undefined) {
        if (h.dayMark === null || h.dayMarkOn) atDateClose = false;
        gross += Math.abs(Number(h.dayValue ?? 0));
        return {
          ...h,
          shownMark: h.dayMark,
          shownValue: h.dayMark === null ? '' : (h.dayValue ?? ''),
          ...(h.dayMarkOn ? { markFrom: h.dayMarkOn } : {}),
        };
      }
      // A process run's marks are already the date's close (N451).
      if (!equity) {
        gross += Math.abs(Number(h.value));
        return { ...h, shownMark: h.mark, shownValue: h.value };
      }
      const close = derivedClose(r.on, h.symbol);
      if (close === undefined || !Number.isFinite(close)) {
        atDateClose = false;
        gross += Math.abs(Number(h.value));
        return { ...h, shownMark: h.mark, shownValue: h.value, markFrom: 'fill' };
      }
      const value = Math.round(h.qty * close * 100) / 100;
      gross += Math.abs(value);
      return { ...h, shownMark: close.toFixed(4), shownValue: cents(value) };
    });
    const stored = r.after.dayEquity !== undefined;
    const equityShown = stored
      ? (r.after.dayEquity as string)
      : !equity
        ? r.after.equity
        : cents(
            Number(r.after.cash) +
              holdingsShown.reduce((s, h) => s + Number(h.shownValue === '' ? 0 : h.shownValue), 0),
          );
    return {
      ...r,
      holdingsShown,
      equityShown,
      exposureShown: stored
        ? (r.after.dayExposure ?? r.after.exposure)
        : equity
          ? cents(gross)
          : r.after.exposure,
      atDateClose,
    };
  });
}
