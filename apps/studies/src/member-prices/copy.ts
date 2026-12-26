import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { BarSource, InstrumentRef } from '@tm/backtest';
import { nyDate, type Bar, type MembershipSpan } from '@tm/domain';
import type { CopiedBar, CopiedMember, MembersCopy } from '@tm/market-store';
import Decimal from 'decimal.js';

/**
 * The index members' bars that `tm-store sources --copy` wrote: as back tests read them now,
 * and with every company under its own symbol. Nothing here signs in to a store or asks for data.
 */

export type Side = 'before' | 'after';

export interface GroupMembers {
  instruments: Map<string, InstrumentRef>;
  members: string[];
  memberSpans: Map<string, MembershipSpan[]>;
}

export const readCopy = async (dir: string): Promise<MembersCopy> =>
  JSON.parse(await readFile(join(dir, 'members.json'), 'utf8')) as MembersCopy;

/** A group's members over a run's days, as the app's worker resolves them; none without a group. */
export function membersOf(
  copy: MembersCopy,
  side: Side,
  group: string | null,
  range: { from: string; to: string },
  also: readonly string[],
): GroupMembers {
  const byId = new Map(copy.instruments.map((i) => [i.id, i]));
  const out: GroupMembers = { instruments: new Map(), members: [], memberSpans: new Map() };
  for (const id of also) {
    const i = byId.get(id);
    if (!i) throw new Error(`The copy has no instrument ${id}`);
    out.instruments.set(id, { symbol: i.symbol, assetClass: i.assetClass, lotSize: '1' });
  }
  for (const m of copy[side]) {
    if (m.group !== group || !m.instrumentId || !m.priced) continue;
    if (m.from > range.to || (m.to !== null && m.to <= range.from)) continue;
    const assetClass = byId.get(m.instrumentId)?.assetClass ?? 'stock';
    out.instruments.set(m.instrumentId, { symbol: m.priced, assetClass, lotSize: '1' });
    const spans = out.memberSpans.get(m.instrumentId) ?? [];
    out.memberSpans.set(m.instrumentId, [...spans, { from: m.from, to: m.to }]);
  }
  out.members = [...out.memberSpans.keys()].sort();
  return out;
}

const unpacked = ([start, end, o, h, l, c, v]: CopiedBar): Bar => ({
  start,
  end,
  open: new Decimal(o),
  high: new Decimal(h),
  low: new Decimal(l),
  close: new Decimal(c),
  volume: new Decimal(v),
});

/** The copy as a run's source of bars. A corrected symbol is read from its corrected file. */
export function copiedBars(dir: string, copy: MembersCopy, side: Side): BarSource {
  const fetched = new Set(copy.fetched);
  const read = new Map<string, Promise<Bar[]>>();
  const barsOf = (symbol: string, interval: string) => {
    const key = `${symbol}|${interval}`;
    const known = read.get(key);
    if (known) return known;
    const folder =
      interval === '5m' ? '5m' : side === 'after' && fetched.has(symbol) ? 'corrected' : 'store';
    const got = readFile(join(dir, folder, `${symbol}.json.gz`)).then((bytes) =>
      (JSON.parse(gunzipSync(bytes).toString('utf8')) as CopiedBar[]).map(unpacked),
    );
    read.set(key, got);
    return got;
  };
  return {
    async getBars(r) {
      const five =
        r.interval === '5m' &&
        copy.fiveMinute !== undefined &&
        copy.fiveMinute.symbols.includes(r.symbol) &&
        r.from >= copy.fiveMinute.from;
      if (
        (r.interval !== '1d' && !five) ||
        r.adjustment !== 'split_and_dividend' ||
        r.session !== 'regular'
      )
        throw new Error(`The copy holds no ${r.interval} ${r.adjustment} ${r.session} bars`);
      if (r.to > copy.to) throw new Error(`The copy ends on ${copy.to}`);
      const bars = (await barsOf(r.symbol, r.interval)).filter((b) => {
        const day = nyDate(b.start);
        return day >= r.from && day <= r.to;
      });
      return { bars, dataVersion: `copy:${side}`, warnings: [] };
    },
  };
}

/** The ticker the index's list gave a company on a day, for reading the output. */
export function listedAs(
  members: readonly CopiedMember[],
  group: string | null,
  instrumentId: string,
  day: string,
): string | null {
  const of = members.filter((m) => m.group === group && m.instrumentId === instrumentId);
  const on = of.find((m) => m.from <= day && (m.to === null || day < m.to));
  return on?.symbol ?? of.at(-1)?.symbol ?? null;
}
