import {
  labHostState,
  type LabHostState,
  type MarketStoreActivity,
  type MarketStoreDatasetCoverage,
  type MarketStoreGap,
  type MarketStoreMemberStay,
  type MarketStorePriceCheck,
  type MarketStorePriceCount,
  type MarketStorePriceDifference,
} from '@tm/domain';

/**
 * Words for Admin › Market data store (ADR 0223, spec rule L4, N816): the
 * Studio's contact line, gaps, and whether a dataset is behind the store.
 */

/** The Studio says hello like any companion (every 15 minutes); 35 minutes of silence reads offline. */
export function studioContact(seenAt: string | null, now: Date): LabHostState {
  return labHostState(seenAt ? new Date(seenAt) : null, now);
}

export const CONTACT_LABEL: Record<LabHostState, string> = {
  online: 'Online',
  offline: 'Offline',
  never: 'Never said hello',
};

/** "1,312" */
export const count = (n: number) => n.toLocaleString('en-US');

/** "No gaps", "1 gap", "12 gaps". */
export function gapsText(gapCount: number): string {
  if (gapCount === 0) return 'No gaps';
  return `${count(gapCount)} ${gapCount === 1 ? 'gap' : 'gaps'}`;
}

/** One sampled gap: "XYZ 2019-03-04 to 2019-03-05 (2 days)", or the whole dataset's. */
export function gapText(gap: MarketStoreGap): string {
  const span = gap.from === gap.to ? gap.from : `${gap.from} to ${gap.to}`;
  const days = gap.days ? ` (${count(gap.days)} ${gap.days === 1 ? 'day' : 'days'})` : '';
  return `${gap.symbol ?? 'All symbols'} ${span}${days}`;
}

/** What the known events of a dataset mean for whoever reads its own factors (N835). */
export function knownText(d: Pick<MarketStoreDatasetCoverage, 'known' | 'knownCount'>): string {
  const listed = d.known ?? [];
  const all = Math.max(d.knownCount ?? 0, listed.length);
  const changing = listed.filter((k) => k.affectsBars).length;
  const events = `${count(all)} corporate-action ${all === 1 ? 'event has' : 'events have'}`;
  const bars =
    changing === 0
      ? 'None of them changes a bar the store holds.'
      : `${count(changing)} of them ${changing === 1 ? 'changes' : 'change'} bars the store holds, so anything that reads the store’s own factors, such as the ML readers, is off before those dates.`;
  const cut = listed.length < all ? ` The first ${count(listed.length)} are listed.` : '';
  return `${events} no price in the store to compute an adjustment factor from. ${bars}${cut}`;
}

/** "SIP via Alpaca" style source line: vendor, then feed when there is one. */
export function sourceText(vendor: string, feed: string | null): string {
  return feed ? `${vendor} · ${feed}` : vendor;
}

/** A dataset complete through an earlier day than the store as a whole is behind. */
export function isBehind(dataThrough: string | null, storeThrough: string | null): boolean {
  if (!storeThrough) return false;
  return dataThrough === null || dataThrough < storeThrough;
}

/** A running download reports every 15 minutes; 45 minutes without a word and it may have stopped. */
const ACTIVITY_SILENT_MS = 45 * 60_000;

/** How far a download on the store is, and what it means for back tests meanwhile (N850). */
export function activityText(
  a: MarketStoreActivity,
  receivedAt: string,
  now: Date,
): { running: boolean; text: string } {
  const share = a.total > 0 ? Math.floor((a.done / a.total) * 100) : 100;
  const far = `${share}% done (${count(a.done)} of ${count(a.total)} parts)`;
  if (now.getTime() - new Date(receivedAt).getTime() > ACTIVITY_SILENT_MS)
    return {
      running: false,
      text: `Downloading ${a.what} was ${far} at the last report, and nothing has been heard for more than 45 minutes: it may have stopped. What it stored is kept, and it carries on from there when it is started again.`,
    };
  return {
    running: true,
    text: `Downloading ${a.what}: ${far}. Back tests on the Studio run as usual when the store holds their data; one that needs more goes to Railway, and its page says so.`,
  };
}

/** "5,560 of 5,560 bars the same, 200 stocks" */
export function priceCountText(c: MarketStorePriceCount): string {
  return `${count(c.reproduced)} of ${count(c.bars)} bars the same, ${count(c.stocks)} ${c.stocks === 1 ? 'stock' : 'stocks'} (${count(c.adjustedBars)} bars changed by a split or dividend)`;
}

/** What the 5-minute half of the check did, or why it did nothing (N849). */
export function fiveMinuteCheckText(p: MarketStorePriceCheck): string {
  if (p.fiveMinute) return priceCountText(p.fiveMinute);
  return p.failed ? 'Not compared' : 'Not compared: the store has no 1-minute history yet';
}

/** "NVDA · 5-minute bars, split-adjusted: 12 bars, the first on 2026-11-19" */
export function differenceText(d: MarketStorePriceDifference): string {
  const size = d.series === '5m' ? '5-minute bars' : 'daily bars';
  const how = d.adjustment === 'all' ? 'split and dividend adjusted' : 'split-adjusted';
  return `${d.symbol} · ${size}, ${how}: ${count(d.bars)} ${d.bars === 1 ? 'bar' : 'bars'}, the first on ${d.first.slice(0, 10)}${
    d.cause
      ? `. Alpaca re-adjusted it for a ${d.cause.event} on ${d.cause.day}; the store follows with its next update`
      : ''
  }`;
}

/** "PARA, a member 2022-02-17 to 2025-08-06: 869 days with another company's bars or none" (N879) */
export function memberStayText(s: MarketStoreMemberStay): string {
  return `${s.symbol}, a member ${s.from} to ${s.to}: ${count(s.days)} ${s.days === 1 ? 'day' : 'days'} with another company’s bars or none`;
}

/** What the check of index members did (N879). */
export function membersCheckText(m: NonNullable<MarketStorePriceCheck['members']>): string {
  if (m.failed) return `Not finished: ${m.failed}`;
  const off = m.differing.length + m.known.length;
  return `${count(m.stays - off)} of ${count(m.stays)} stays in the S&P 500 and the Nasdaq-100 since 2016 hold the right company’s bars`;
}

const FALSE_KINDS = {
  close: 'close off the exchange’s closing price',
  high: 'high above every trade of the day',
  low: 'low below every trade of the day',
  dividend: 'dividend taken off twice',
  jump: 'jump made by the adjusting',
} as const;

/** The last days' prices that Alpaca itself has wrong (N923). */
export function falsePricesCheckText(f: NonNullable<MarketStorePriceCheck['falsePrices']>): string {
  if (f.failed) return `Not finished: ${f.failed}`;
  return f.count === 0
    ? `None from ${f.from} to ${f.to}`
    : `${count(f.count)} from ${f.from} to ${f.to}, to be corrected by hand`;
}

/** "NFX on 2026-12-21: close off the exchange’s closing price by 3.1%" */
export function falsePriceText(
  f: NonNullable<MarketStorePriceCheck['falsePrices']>['found'][number],
): string {
  const by = f.kind === 'dividend' ? f.off : Math.abs(f.off - 1);
  return `${f.symbol} on ${f.day}: ${FALSE_KINDS[f.kind]}${f.kind === 'dividend' ? ',' : ' by'} ${(by * 100).toFixed(1)}%${f.member ? ' (index member)' : ''}`;
}

/** What differs for a known reason and raises no alert, one line each (N865). */
export function knownDifferenceTexts(p: MarketStorePriceCheck): string[] {
  const { ties = 0, accepted = [] } = p.known ?? {};
  return [
    ...(ties > 0
      ? [
          `${count(ties)} ${ties === 1 ? 'bar' : 'bars'} with a price exactly between two values, which Alpaca rounded the other way`,
        ]
      : []),
    ...accepted.map((a) => `${a.symbol} on ${a.day}: ${a.why}`),
    ...(p.members?.known ?? []).map((s) => `${memberStayText(s)}. ${s.why}`),
    ...toleranceTexts(p),
  ];
}

/** N884: bars the same within the tolerance, those the pass rule allows, and a drift note. */
function toleranceTexts(p: MarketStorePriceCheck): string[] {
  const t = p.known?.tolerance;
  if (!t) return [];
  return [
    ...(t.within > 0
      ? [
          `${count(t.within)} ${t.within === 1 ? 'bar' : 'bars'} the same within the tolerance (a price within $0.01 or 0.1%, a volume within 1%)`,
        ]
      : []),
    ...(t.allowed > 0
      ? [
          `${count(t.allowed)} ${t.allowed === 1 ? 'bar' : 'bars'} beyond it that the pass rule allows (no stock over five, 99.99% the same)`,
        ]
      : []),
    ...(t.drift ? [t.drift] : []),
  ];
}
