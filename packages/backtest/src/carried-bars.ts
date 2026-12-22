import { isLongGap, LAB_LONG_GAP_SESSIONS, nyDate, type Bar } from '@tm/domain';
import type { InstrumentRef } from './data';

/**
 * Bars a feed carries where nothing traded (N801; ADR 0217 item 7).
 *
 * Between two owners of a ticker, or after its last one, Alpaca can answer with a bar a day at
 * the last price and no volume: SE has 165 of them between Spectra Energy and Sea Limited. Read
 * as prices, they hide that the stock's bars stopped. More than 20 sessions of them in a row are
 * therefore no bars. A shorter stretch stays: a thin stock or a halt can have a day without a trade.
 */
export function withoutCarriedBars(bars: Bar[]): Bar[] {
  // A feed that never reports volume says nothing about which bars traded.
  if (!bars.some((b) => b.volume.isZero()) || !bars.some((b) => b.volume.gt(0))) return bars;
  const out: Bar[] = [];
  for (let i = 0; i < bars.length;) {
    const bar = bars[i] as Bar;
    if (!bar.volume.isZero()) {
      out.push(bar);
      i++;
      continue;
    }
    let next = i;
    while (bars[next]?.volume.isZero()) next++;
    const before = bars[i - 1];
    const after = bars[next];
    const long =
      next - i > LAB_LONG_GAP_SESSIONS ||
      (!!before && !!after && isLongGap(nyDate(before.start), nyDate(after.start)));
    if (!long) out.push(...bars.slice(i, next));
    i = next;
  }
  return out.length === bars.length ? bars : out;
}

/** The run's series with those bars left out of the daily bars of stocks and funds. */
export function realSeries(
  series: ReadonlyMap<string, Bar[]>,
  instruments: ReadonlyMap<string, InstrumentRef>,
  watchOnly: ReadonlySet<string>,
): ReadonlyMap<string, Bar[]> {
  const out = new Map(series);
  for (const [key, bars] of series) {
    const [id = '', interval] = key.split('|');
    const kind = instruments.get(id)?.assetClass;
    if (interval !== '1d' || watchOnly.has(id) || !kind || kind === 'option') continue;
    out.set(key, withoutCarriedBars(bars));
  }
  return out;
}
