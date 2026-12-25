import {
  labHostState,
  type LabHostState,
  type MarketStoreDatasetCoverage,
  type MarketStoreGap,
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
