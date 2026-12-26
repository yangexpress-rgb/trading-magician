import { overlap, priceRanges, type Overlap, type PriceDay, type Range } from '@tm/alpaca';
import { addDays } from '@tm/domain';
import { adjustBars, rawToVendor, type Adjustment, type StoredBar, type VendorBar } from './adjust';
import { checkDaily, type Mismatch } from './compare-wide';
import type { Sql } from './db';
import { FactorDecimal, multipliers, type EventFactors, type Multiplier } from './factors';
import { holderIndex, tickerOwners } from './owners';
import { tickerEvents } from './read';
import type { ScopeInstrument } from './universe';
import type { MarketDataVendor } from './vendor';

/**
 * Why a daily bar differs from Alpaca's (N861): `compare --explain`. For every differing figure the
 * wide check finds, what the store works it out from: the raw figure, the factor, the result before
 * rounding, and how far that lies from the edge where it would round to Alpaca's figure.
 *
 * Whether a one-unit difference is only a tie is decided by Alpaca's own bars. Between two ex-dates
 * every adjusted price is raw × one constant, rounded, so each served price allows a small range for
 * the constant. Where most of them overlap is how well the bars tell it: the factor's uncertainty.
 *
 * It reads the store and writes nothing to it.
 */

type Dec = InstanceType<typeof FactorDecimal>;
type Adjusted = 'split' | 'all';
const FIELDS = ['o', 'h', 'l', 'c'] as const;

/** The days that share one multiplier, and what Alpaca's bars on them say about it. */
interface Stretch {
  from: string;
  to: string;
  /** The first event after it, whose factor is the newest thing that sets these days apart. */
  event: EventFactors | null;
  /** Prices (or volumes) that tell the constant, those the store's constant gives, and the most
   * any one constant gives. */
  figures: number;
  ours: number;
  best: number;
  /** Where that most holds, relative to the store's constant: 1e-7 is a ten-millionth more. */
  low: number;
  high: number;
}

export interface Explained {
  symbol: string;
  adjustment: Adjusted;
  day: string;
  field: Mismatch['field'];
  alpaca: number;
  store: number;
  raw: number;
  /** What the raw figure is multiplied by (a volume: divided by). */
  factor: string;
  /** The result before rounding, or before the fraction of a volume is cut off. */
  unrounded: string;
  /** From there to the nearest value that rounds to Alpaca's figure, in units of its last digit. */
  distance: number;
  /** The same as a part of the factor: how much it would have to be off. */
  needed: number;
  stretch: Stretch;
}

const unitOf = (price: number) => (price >= 10 ? 0.01 : price >= 1 ? 0.001 : 0.0001);

/** The factors a served volume allows: part shares are cut off, so raw ÷ ratio is in [v, v + 1). */
function volumeRange(raw: number, served: number): Range | null {
  return raw > 0 && served > 0
    ? { lo: (raw / (served + 1)) * (1 + 1e-12), hi: raw / served }
    : null;
}

const holding = (ranges: readonly Range[], x: number) =>
  ranges.filter((r) => x >= r.lo && x <= r.hi).length;

function stretchOf(
  days: readonly { day: string; m: Multiplier }[],
  at: number,
  events: readonly EventFactors[],
  constant: Dec,
  same: (m: Multiplier) => Dec,
  rangesOn: (day: string) => Range[],
): Stretch {
  let first = at;
  let last = at;
  const on = (k: number) => same((days[k] as { m: Multiplier }).m).eq(constant);
  while (first > 0 && on(first - 1)) first -= 1;
  while (last + 1 < days.length && on(last + 1)) last += 1;
  const from = (days[first] as { day: string }).day;
  const to = (days[last] as { day: string }).day;
  const ranges = days.slice(first, last + 1).flatMap((d) => rangesOn(d.day));
  const mine = constant.toNumber();
  const best: Overlap = overlap(ranges, 0) ?? { lo: mine, hi: mine, count: 0 };
  const next = events
    .filter((e) => e.exDate > to && e.status !== 'pending')
    .sort((a, b) => (a.exDate < b.exDate ? -1 : 1))[0];
  return {
    from,
    to,
    event: next ?? null,
    figures: ranges.length,
    ours: holding(ranges, mine),
    best: best.count,
    low: best.lo / mine - 1,
    high: best.hi / mine - 1,
  };
}

/** One stock's differing daily figures, each with what it was worked out from. */
export function explainStock(
  symbol: string,
  raw: readonly StoredBar[],
  served: Record<Adjusted, readonly StoredBar[]>,
  events: readonly EventFactors[],
  asOf: string,
  mismatches: readonly Mismatch[],
): Explained[] {
  const mults = multipliers(
    raw.map((b) => b.day),
    events,
    asOf,
  );
  const days = raw.map((b, k) => ({ day: b.day, m: mults[k] as Multiplier }));
  const place = new Map(raw.map((b, k) => [Date.parse(b.t), k]));
  const rawOn = new Map(raw.map((b) => [b.day, b]));
  const servedOn = {
    split: new Map(served.split.map((b) => [b.day, b])),
    all: new Map(served.all.map((b) => [b.day, b])),
  };
  const known = new Map<string, Stretch>();
  const out: Explained[] = [];
  for (const m of mismatches) {
    const at = place.get(Date.parse(m.t));
    if (m.field === 'bar' || m.alpaca === null || m.store === null || at === undefined) continue;
    const bar = raw[at] as StoredBar;
    const mult = (days[at] as { m: Multiplier }).m;
    const volume = m.field === 'v';
    // Volume follows the share count alone, whatever the price adjustment.
    const pick = (x: Multiplier) => (volume || m.adjustment === 'split' ? x.split : x.all);
    const factor = pick(mult);
    const value = Number(bar[m.field]);
    const exact = volume
      ? new FactorDecimal(value).div(factor)
      : new FactorDecimal(value).times(factor);
    const unit = volume ? 1 : unitOf(m.alpaca);
    const low = new FactorDecimal(m.alpaca).minus(volume ? 0 : unit / 2);
    const high = new FactorDecimal(m.alpaca).plus(volume ? 1 : unit / 2);
    const edge = exact.lt(low) ? low : exact.gt(high) ? high : exact;
    const key = `${m.adjustment}|${volume}|${factor.toString()}|${mult.shares}`;
    const rangesOn = (day: string): Range[] => {
      const r = rawOn.get(day);
      const s = servedOn[m.adjustment].get(day);
      if (!r || !s) return [];
      if (volume) {
        const one = volumeRange(Number(r.v), Number(s.v));
        return one ? [one] : [];
      }
      const prices: PriceDay = {
        day,
        raw: FIELDS.map((f) => Number(r[f])),
        served: FIELDS.map((f) => Number(s[f])),
      };
      return priceRanges(prices);
    };
    const stretch = known.get(key) ?? stretchOf(days, at, events, factor, pick, rangesOn);
    known.set(key, stretch);
    out.push({
      symbol,
      adjustment: m.adjustment,
      day: bar.day,
      field: m.field,
      alpaca: m.alpaca,
      store: m.store,
      raw: value,
      factor: factor.toSignificantDigits(17).toString(),
      unrounded: exact.toSignificantDigits(17).toString(),
      distance: exact.minus(edge).abs().div(unit).toNumber(),
      needed: edge.div(exact).minus(1).toNumber() * (volume ? -1 : 1),
      stretch,
    });
  }
  return out;
}

interface HeldBars {
  raw: StoredBar[];
  split: StoredBar[];
  all: StoredBar[];
}

/** A ticker's daily bars as the wide check reads them: its former companies' days with it. */
async function heldBars(sql: Sql, id: number): Promise<{ bars: HeldBars; events: EventFactors[] }> {
  const owners = await tickerOwners(sql, [id]);
  const ids = [...holderIndex(owners, [id]).keys()];
  const rows = await sql<(StoredBar & { adjustment: Adjustment })[]>`
    SELECT 'raw' AS adjustment, day::text AS day, t, o::text AS o, h::text AS h, l::text AS l,
           c::text AS c, v::text AS v, n::text AS n, vw::text AS vw
      FROM store.bar_1d_raw WHERE instrument_id IN ${sql(ids)}
    UNION ALL
    SELECT adjustment, day::text, t, o::text, h::text, l::text, c::text, v::text, n::text, vw::text
      FROM store.bar_1d_adj WHERE instrument_id IN ${sql(ids)}
    ORDER BY day`;
  const of = (a: Adjustment) => rows.filter((r) => r.adjustment === a);
  return {
    bars: { raw: of('raw'), split: of('split'), all: of('all') },
    events: (await tickerEvents(sql, owners, [id])).get(id) ?? [],
  };
}

/** Every differing daily figure of these stocks, explained. */
export async function explainDaily(
  sql: Sql,
  instruments: readonly ScopeInstrument[],
  asOf: string,
): Promise<Explained[]> {
  const { mismatches } = await checkDaily(sql, instruments, asOf);
  const by = new Map<string, Mismatch[]>();
  for (const m of mismatches) by.set(m.symbol, [...(by.get(m.symbol) ?? []), m]);
  const out: Explained[] = [];
  for (const i of instruments) {
    const own = by.get(i.symbol);
    if (!own) continue;
    const { bars, events } = await heldBars(sql, i.instrumentId);
    out.push(...explainStock(i.symbol, bars.raw, bars, events, asOf, own));
  }
  return out;
}

/** One day's bar from one side: as the store keeps it, as it works it out, or as Alpaca has it now. */
export interface DayBar {
  symbol: string;
  day: string;
  adjustment: Adjustment;
  /** `alpaca by day`: asked for the company behind the ticker on a day (N877). */
  source: 'kept' | 'worked out' | 'alpaca now' | 'alpaca by day';
  bar: VendorBar;
}

/** A listed event near the days asked, as Alpaca's list has it, and the factor the store uses. */
export interface NearEvent {
  symbol: string;
  exDate: string;
  listed: string;
  factor: string;
}

/** Days either side of a window whose events are listed with it. */
const NEAR_DAYS = 10;

/** One stock's daily bars on a few days from every side, and the events around them. */
export async function explainDays(
  sql: Sql,
  vendor: Pick<MarketDataVendor, 'dailyBars'> | null,
  instrument: ScopeInstrument,
  window: { from: string; to: string; asOf: string; tickerOn?: string },
): Promise<{ bars: DayBar[]; events: NearEvent[] }> {
  const { symbol, instrumentId } = instrument;
  const { bars: held, events } = await heldBars(sql, instrumentId);
  const within = (day: string) => day >= window.from && day <= window.to;
  const raw = held.raw.filter((b) => within(b.day));
  const dayOf = new Map(held.raw.map((b) => [b.t, b.day]));
  const bars: DayBar[] = [];
  for (const adjustment of ['raw', 'split', 'all'] as const) {
    const add = (source: DayBar['source'], day: string, bar: VendorBar) =>
      bars.push({ symbol, day, adjustment, source, bar });
    for (const b of held[adjustment].filter((x) => within(x.day)))
      add('kept', b.day, rawToVendor(b));
    if (adjustment !== 'raw')
      adjustBars(raw, events, adjustment, window.asOf, {
        priceDecimals: null,
        roundVolume: true,
        asAlpaca: true,
      }).forEach((b, k) => add('worked out', (raw[k] as StoredBar).day, b));
    if (vendor) {
      const now = await vendor.dailyBars([symbol], window.from, window.to, adjustment);
      for (const b of now.data.get(symbol) ?? [])
        add('alpaca now', dayOf.get(b.t) ?? b.t.slice(0, 10), b);
    }
  }
  if (vendor && window.tickerOn) {
    const then = await vendor.dailyBars([symbol], window.from, window.to, 'raw', window.tickerOn);
    for (const b of then.data.get(symbol) ?? [])
      bars.push({
        symbol,
        day: dayOf.get(b.t) ?? b.t.slice(0, 10),
        adjustment: 'raw',
        source: 'alpaca by day',
        bar: b,
      });
  }
  const listed = await sql<{ ex: string; text: string }[]>`
    SELECT a.ex_date::text AS ex,
           concat_ws(' ', a.symbol, a.kind, 'cash', a.cash_rate, 'rates', a.old_rate, a.new_rate) AS text
      FROM store.corporate_action a
     WHERE (a.instrument_id = ${instrumentId} OR a.symbol = ${symbol})
       AND a.ex_date BETWEEN ${addDays(window.from, -NEAR_DAYS)} AND ${addDays(window.to, NEAR_DAYS)}
     ORDER BY a.ex_date, a.vendor_action_id`;
  const near = (day: string) =>
    day >= addDays(window.from, -NEAR_DAYS) && day <= addDays(window.to, NEAR_DAYS);
  const used = new Map(events.filter((e) => near(e.exDate)).map((e) => [e.exDate, e]));
  const days = [...new Set([...listed.map((l) => l.ex), ...used.keys()])].sort();
  return {
    bars,
    events: days.map((exDate) => {
      const e = used.get(exDate);
      return {
        symbol,
        exDate,
        listed: listed
          .filter((l) => l.ex === exDate)
          .map((l) => l.text)
          .join('; '),
        factor: e
          ? `split ${e.splitRatio}, dividend ${e.dividendFactor}, spin-off ${e.spinoffFactor} (${e.status})`
          : 'none',
      };
    }),
  };
}

const small = (x: number) => x.toExponential(3);

/** The explained figures as CSV lines, a heading first. */
export function explainedCsv(rows: readonly Explained[]): string {
  const line = (r: Explained) =>
    [
      r.symbol,
      r.adjustment,
      r.day,
      r.field,
      r.alpaca,
      r.store,
      r.raw,
      r.factor,
      r.unrounded,
      small(r.distance),
      small(r.needed),
      r.stretch.from,
      r.stretch.to,
      r.stretch.event?.exDate ?? '',
      r.stretch.event?.status ?? '',
      r.stretch.figures,
      r.stretch.ours,
      r.stretch.best,
      small(r.stretch.low),
      small(r.stretch.high),
    ].join(',');
  return `${[
    'symbol,adjustment,day,figure,alpaca,store,raw,factor,unrounded,distance_units,needed_change,' +
      'stretch_from,stretch_to,next_event,next_event_status,figures,given_by_ours,given_by_best,best_low,best_high',
    ...rows.map(line),
  ].join('\n')}\n`;
}

/** The bars of the days asked, and the events, as CSV lines. */
export function daysCsv(found: { bars: readonly DayBar[]; events: readonly NearEvent[] }): string {
  const bars = found.bars.map(({ symbol, day, adjustment, source, bar: b }) =>
    [symbol, day, adjustment, source, b.o, b.h, b.l, b.c, b.v, b.vw ?? '', b.n ?? ''].join(','),
  );
  const events = found.events.map((e) =>
    [e.symbol, e.exDate, 'event', `"${e.listed || 'not listed'}"`, `"${e.factor}"`].join(','),
  );
  return `${['symbol,day,adjustment,source,open,high,low,close,volume,vwap,trades', ...bars, ...events].join('\n')}\n`;
}

/** Whether a price is a tie: its edge lies within what Alpaca's own bars leave open. */
export const isTie = (r: Explained): boolean =>
  r.field !== 'v' && r.needed >= r.stretch.low - TIE_ROOM && r.needed <= r.stretch.high + TIE_ROOM;
/** Room for the last digits of binary arithmetic, as a part of the factor. */
const TIE_ROOM = 1e-12;

/** What the figures say in a few lines. */
export function explainedText(rows: readonly Explained[]): string[] {
  const prices = rows.filter((r) => r.field !== 'v');
  const ties = prices.filter(isTie);
  const most = (of: (r: Explained) => number) => small(Math.max(0, ...ties.map(of)));
  return [
    `${prices.length} prices and ${rows.length - prices.length} volumes differ on daily bars.`,
    `Ties: ${ties.length} of the prices. The factor that gives Alpaca's price lies within what Alpaca's ` +
      `own bars leave open; at most ${most((r) => r.distance)} of a unit and ` +
      `${most((r) => Math.abs(r.needed))} of the factor away.`,
    ...prices
      .filter((r) => !isTie(r))
      .map(
        (r) =>
          `  NOT A TIE ${r.symbol} ${r.adjustment} ${r.day} ${r.field}: Alpaca ${r.alpaca}, store ${r.store}, ` +
          `unrounded ${r.unrounded}, ${small(r.distance)} of a unit away`,
      ),
  ];
}
