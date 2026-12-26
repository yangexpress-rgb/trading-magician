import { addDays, nextTradingDay } from '@tm/domain';
import { alpacaPrice, wholeShares } from './adjust';
import { FactorDecimal, type FactorAction, type FactorRow, type ServedMove } from './factors';

/**
 * The factors Alpaca itself applied (N838, N852), read off the adjusted daily bars the store keeps
 * as served (`store.bar_1d_adj`).
 *
 * The store works a factor out from Alpaca's list of splits and dividends and from raw closes, and
 * that is right for nearly every event. It is not for all: the list lacks events, names some that
 * Alpaca never applied, gives a stock dividend's rate in more than one way, and a dividend or a
 * spin-off is sometimes priced at another close than the one the store holds. What decides is what
 * Alpaca did to its own bars, because those are the bars the store has to reproduce.
 *
 * Between two ex-dates an adjusted price is raw × one constant, rounded (`alpacaPrice`). So every
 * served price allows a small range for the constant, and the constant is where the ranges of a
 * whole stretch overlap. One price tells it to a cent's worth; the thousands of prices before an
 * event tell its factor to about one part in ten million.
 *
 * 1. Walking from the newest bar back, each stretch is compared with the constant the known events
 *    give. Where it fits, the store's own arithmetic stands. Where it does not, or where the
 *    constant moves on a day without an event, the event's factor is open.
 * 2. An open factor is read from all bars before it. A value that arithmetic can explain (another
 *    close in cents, one of two dividends, a plain split ratio) is taken when it lies in the range,
 *    since it is then exact; else the simplest number in the range.
 *
 * Single days that fit nothing around them (a bar corrected on one side only) move no factor, and
 * the result is used only when it reproduces more of Alpaca's prices than the arithmetic did.
 *
 * 3. Last, the ties (`settleTies`, N865). The arithmetic can be right to one part in ten million and
 *    still put a price on the wrong side of a half cent. So each stretch where a figure is left over
 *    takes the constant that gives them all, volumes included.
 */

type Dec = InstanceType<typeof FactorDecimal>;
const ONE = new FactorDecimal(1);

export interface ServedDay {
  day: string;
  /** Open, high, low, close: raw, Alpaca's split-adjusted, and split-and-dividend. */
  raw: readonly number[];
  split: readonly number[];
  all: readonly number[];
  /** Raw volume and Alpaca's adjusted one, which follows splits alone. */
  volume?: readonly [number, number];
}

/** One day's prices of one adjustment. */
export interface PriceDay {
  day: string;
  raw: readonly number[];
  served: readonly number[];
}

export interface KnownMove {
  exDate: string;
  /** What the store's own arithmetic says the event multiplies earlier prices by. */
  factor: Dec;
  /** Values arithmetic could explain within a range, the likeliest first. */
  explain?: (lo: number, hi: number) => Dec[];
  /** The factor an earlier reading took; kept while the bars still agree with it. */
  held?: Dec;
}

export interface MovesRead {
  /** Factors that differ from the known ones, by ex-date, and those of moves nobody listed. */
  moves: Map<string, Dec>;
  /** Known events with served bars before them, so that the bars confirm or correct their factor. */
  checked: Set<string>;
  /** Prices compared, reproduced by the known factors, and by the factors read. */
  prices: number;
  before: number;
  after: number;
}

export interface Range {
  lo: number;
  hi: number;
}
export interface Overlap extends Range {
  /** How many of the ranges hold at the best point. */
  count: number;
}

const EPS = 1e-12;
/** Days read at once where a whole stretch does not agree on one constant. */
const WINDOWS = [20, 10, 5, 3, 2, 1];
/** The share of prices that must agree for a stretch, or a window, to be one constant. */
const WHOLE_AGREE = 0.97;
const WINDOW_AGREE = 0.85;
/** A move no list names must hold for at least this many days. */
const UNLISTED_DAYS = 3;
/** Prices that may miss a value before it counts as wrong, for a stretch and for the last word. */
const slackOf = (n: number, share: number) => Math.max(1, Math.ceil(n * share));
const STRETCH_SLACK = 0.005;
const FINAL_SLACK = 0.001;
/** A stock without a bar for this many days has ended; Alpaca may have adjusted it since. */
const ENDED_DAYS = 7;
/** An unlisted move found earlier gives way to a listed event this close. */
export const UNLISTED_NEAR_DAYS = 10;

/** The constants one served price allows: half a unit of its last decimal either way. */
export function priceRanges(d: PriceDay): Range[] {
  const out: Range[] = [];
  d.raw.forEach((raw, i) => {
    const served = d.served[i] as number;
    if (!(raw > 0) || !(served > 0)) return;
    const half = served >= 10 ? 0.005 : served >= 1 ? 0.0005 : 0.00005;
    out.push({
      lo: ((served - half) / raw) * (1 - EPS),
      hi: ((served + half) / raw) * (1 + EPS),
    });
  });
  return out;
}

/** Where most ranges overlap, widened to where at most `slack` fewer do; within `within` only. */
export function overlap(ranges: readonly Range[], slack: number, within?: Range): Overlap | null {
  const los: number[] = [];
  const his: number[] = [];
  for (const r of ranges) {
    const lo = within ? Math.max(r.lo, within.lo) : r.lo;
    const hi = within ? Math.min(r.hi, within.hi) : r.hi;
    if (lo > hi) continue;
    los.push(lo);
    his.push(hi);
  }
  if (!los.length) return null;
  const a = Float64Array.from(los).sort();
  const b = Float64Array.from(his).sort();
  // The steps of the count along the line: from xs[k] to xs[k + 1] it is counts[k].
  const xs: number[] = [];
  const counts: number[] = [];
  let i = 0;
  let j = 0;
  let n = 0;
  let best = 0;
  let at = 0;
  while (j < b.length) {
    const opens = i < a.length && (a[i] as number) <= (b[j] as number);
    xs.push(opens ? (a[i++] as number) : (b[j++] as number));
    n += opens ? 1 : -1;
    counts.push(n);
    if (n > best) {
      best = n;
      at = counts.length - 1;
    }
  }
  let left = at;
  while (left > 0 && (counts[left - 1] as number) >= best - slack) left -= 1;
  let right = at;
  while (right + 1 < counts.length && (counts[right + 1] as number) >= best - slack) right += 1;
  return {
    lo: xs[left] as number,
    hi: xs[Math.min(right + 1, xs.length - 1)] as number,
    count: best,
  };
}

const holds = (ranges: readonly Range[], x: number) => {
  let n = 0;
  for (const r of ranges) if (x >= r.lo && x <= r.hi) n += 1;
  return n;
};

/** The number with the fewest decimals in a range (its middle, when none of up to 14 fits). */
function plainest(lo: number, hi: number): Dec {
  const mid = new FactorDecimal(lo).plus(hi).div(2);
  for (let places = 2; places <= 14; places++) {
    const x = mid.toDecimalPlaces(places);
    if (x.gte(lo) && x.lte(hi)) return x;
  }
  return mid;
}

/** The fraction with the smallest terms in a range (Stern–Brocot), or null beyond `max`. */
export function simplestFraction(lo: number, hi: number, max: number): [number, number] | null {
  let [a, b, c, d] = [0, 1, 1, 0];
  for (;;) {
    const p = a + c;
    const q = b + d;
    if (p > max || q > max) return null;
    if (p / q < lo) [a, b] = [p, q];
    else if (p / q > hi) [c, d] = [p, q];
    else return [p, q];
  }
}

/** How many prices the events' factors reproduce, and how many there are. */
function score(
  days: readonly PriceDay[],
  events: readonly { exDate: string; factor: number }[],
  base: number,
): { prices: number; reproduced: number } {
  const newest = [...events].sort((x, y) => (x.exDate < y.exDate ? 1 : -1));
  let k = 0;
  let cum = base;
  let prices = 0;
  let reproduced = 0;
  for (let i = days.length - 1; i >= 0; i--) {
    const d = days[i] as PriceDay;
    while (k < newest.length && (newest[k]?.exDate ?? '') > d.day)
      cum *= (newest[k++] as { factor: number }).factor;
    const ranges = priceRanges(d);
    prices += ranges.length;
    reproduced += holds(ranges, cum);
  }
  return { prices, reproduced };
}

/** A place where the constant may move: the first day (counted from the newest) it holds on. */
interface Anchor {
  from: number;
  exDate: string | null;
  known: KnownMove | null;
}

/**
 * The factors of one adjustment's events, as the served bars show them. `days` ascending. `base`
 * is what the bars after the last day here are already multiplied by (a ticker's later company).
 */
export function readMoves(
  days: readonly PriceDay[],
  known: readonly KnownMove[],
  input: { asOf: string; base?: number; split?: boolean },
): MovesRead {
  const base = input.base ?? 1;
  const out: MovesRead = { moves: new Map(), checked: new Set(), prices: 0, before: 0, after: 0 };
  const list = [...days].reverse();
  const last = list[0]?.day;
  if (!last) return out;
  const byNewest = [...known].sort((a, b) => (a.exDate < b.exDate ? 1 : -1));
  // Events after the newest bar: Alpaca applied them to the bars held, or had not yet when they
  // were read. Either way the bars say nothing against their factor, unless the stock has ended.
  const after = byNewest.filter((k) => k.exDate > last);
  const within = byNewest.filter((k) => k.exDate <= last);
  const applied = after.reduce((p, k) => p * k.factor.toNumber(), base);
  const newestDays = list.filter((d) => d.day >= (within[0]?.exDate ?? ''));
  const newest = (newestDays.length ? newestDays : list.slice(0, 1)).flatMap((d) => priceRanges(d));
  const asApplied = holds(newest, applied) >= holds(newest, base);
  // N859: an ended stock's bars are final, so they decide those events too. One that Alpaca left
  // out (a last dividend, a split of the company that took the ticker over) counts for nothing.
  const ended = addDays(last, ENDED_DAYS) < input.asOf;
  const tail = asApplied ? after : after.map((k) => ({ ...k, factor: ONE }));
  if (ended && !asApplied) for (const k of after) if (!k.factor.eq(1)) out.moves.set(k.exDate, ONE);
  const events = ended ? [...tail, ...within] : within;
  const later = ended ? [] : after;
  const start = !ended && asApplied ? applied : base;

  const scored = events.map((k) => ({ exDate: k.exDate, factor: k.factor.toNumber() }));
  const first = score(days, scored, start);
  out.prices = first.prices;
  out.before = out.after = first.reproduced;
  for (const k of events) if ((list.at(-1)?.day ?? last) < k.exDate) out.checked.add(k.exDate);
  if (asApplied) for (const k of later) out.checked.add(k.exDate);
  if (first.reproduced === first.prices) return out;

  // 1. Where the constant is not what the known events say.
  const ranges = list.map((d) => priceRanges(d));
  const anchors: Anchor[] = [];
  let region: Range = { lo: start, hi: start };
  let at = 0;
  for (let s = 0; s <= events.length; s++) {
    const event = s === 0 ? null : (events[s - 1] as KnownMove);
    if (event) {
      const f = event.factor.toNumber();
      region = { lo: region.lo * f, hi: region.hi * f };
    }
    const until = events[s]?.exDate ?? '';
    const begin = at;
    while (at < list.length && (list[at] as PriceDay).day >= until) at += 1;
    const end = at;
    let i = begin;
    while (i < end) {
      const { size, best, n } = settle(ranges, i, end);
      if (!best) {
        i += size;
        continue;
      }
      const slack = slackOf(n, STRETCH_SLACK);
      const fit = overlap(ranges.slice(i, i + size).flat(), slack, region);
      if (fit && fit.count >= best.count - slack) region = { lo: fit.lo, hi: fit.hi };
      else if (i === begin && event) {
        anchors.push({ from: i, exDate: event.exDate, known: event });
        region = best;
      } else if (size >= UNLISTED_DAYS) {
        anchors.push({
          from: i,
          exDate: i > 0 ? (list[i - 1] as PriceDay).day : ended ? nextTradingDay(last) : null,
          known: null,
        });
        region = best;
      } else {
        i += 1;
        continue;
      }
      i += size;
      while (i < end) {
        const day = ranges[i] as Range[];
        if (day.length && (overlap(day, 0, region)?.count ?? 0) < day.length) break;
        i += 1;
      }
    }
  }
  if (!anchors.length) return out;

  // 2. The open factors, the newest first, each from every bar before it up to the next open one.
  const factors = new Map(events.map((k) => [k.exDate, k.factor]));
  let cum = start;
  let e = 0;
  const pass = (day: string, skip: string | null) => {
    while (e < events.length && (events[e] as KnownMove).exDate > day) {
      const k = events[e++] as KnownMove;
      if (k.exDate !== skip) cum *= k.factor.toNumber();
    }
  };
  for (const [k, a] of anchors.entries()) {
    pass((list[a.from] as PriceDay).day, a.known?.exDate ?? null);
    const newer = cum;
    const mine: Range[] = [];
    const resume = e;
    const to = anchors[k + 1]?.from ?? list.length;
    for (let i = a.from; i < to; i++) {
      pass((list[i] as PriceDay).day, null);
      for (const r of ranges[i] as Range[]) mine.push({ lo: r.lo / cum, hi: r.hi / cum });
    }
    const slack = slackOf(mine.length, FINAL_SLACK);
    const wide = overlap(mine, slack) as Overlap;
    const agrees = (x: Dec) => holds(mine, x.toNumber()) >= wide.count - slack;
    let factor = [a.known ? a.known.factor : ONE, a.known?.held].find((x) => x && agrees(x));
    if (!factor) {
      const tried = [
        ...(a.known?.explain?.(wide.lo, wide.hi) ?? []),
        ...(input.split ? ratioIn(wide) : []),
      ];
      let most = 0;
      for (const x of tried) {
        const n = holds(mine, x.toNumber());
        if (n > most && agrees(x)) [most, factor] = [n, x];
      }
    }
    if (!factor) {
      const tight = overlap(mine, 0) as Overlap;
      factor = plainest(tight.lo, tight.hi);
    }
    if (a.exDate) {
      if (a.known || !factor.eq(1)) factors.set(a.exDate, factor);
    }
    // The events between this one and the next open one were counted while reading; count again.
    e = resume;
    cum = newer * factor.toNumber();
  }

  const read = [...factors].map(([exDate, f]) => ({ exDate, factor: f.toNumber() }));
  const again = score(days, read, start);
  if (again.reproduced <= first.reproduced) return out;
  out.after = again.reproduced;
  const was = new Map(events.map((k) => [k.exDate, k.factor]));
  for (const [exDate, f] of factors) if (!was.get(exDate)?.eq(f)) out.moves.set(exDate, f);
  return out;
}

const ratioIn = (r: Range): Dec[] => {
  const f = simplestFraction(r.lo, r.hi, 1_000);
  return f ? [new FactorDecimal(f[0]).div(f[1])] : [];
};

/** The longest stretch from day `i` whose prices agree on one constant. */
function settle(
  ranges: readonly Range[][],
  i: number,
  end: number,
): { size: number; best: Overlap | null; n: number } {
  const left = end - i;
  for (const size of [left, ...WINDOWS.filter((w) => w < left)]) {
    const mine = ranges.slice(i, i + size).flat();
    const best = overlap(mine, slackOf(mine.length, STRETCH_SLACK));
    const need = size === left && left > (WINDOWS[0] as number) ? WHOLE_AGREE : WINDOW_AGREE;
    if (size === 1 || (best && best.count >= need * mine.length))
      return { size, best, n: mine.length };
  }
  return { size: 1, best: null, n: 0 };
}

// ---------------------------------------------------------------------------
// What arithmetic can explain

const dec = (v: string | null | undefined) =>
  v === null || v === undefined || v === '' ? null : new FactorDecimal(v);

/** Every multiple of `step` in a range, or none when there are more than `max`. */
function stepsIn(lo: Dec, hi: Dec, step: string, max: number): Dec[] {
  const from = lo.div(step).ceil();
  const n = hi.div(step).floor().minus(from).toNumber() + 1;
  if (!(n >= 1) || n > max) return [];
  return Array.from({ length: n }, (_, k) => from.plus(k).times(step));
}

/** The split ratios a day's own actions could mean: each alone, and none. */
export function splitReadings(actions: readonly FactorAction[]): Dec[] {
  const out: Dec[] = [ONE];
  for (const a of actions) {
    const from = dec(a.oldRate);
    const to = dec(a.newRate);
    if (a.kind === 'forward_split' || a.kind === 'reverse_split') {
      if (from && to?.gt(0)) out.push(from.div(to));
    } else if (a.kind === 'stock_dividend') {
      const r = dec(a.cashRate) ?? to;
      // The rate is the shares paid per share, or that plus the share itself.
      if (r?.gt(0)) out.push(ONE.div(r.plus(1)), ONE.div(r));
    }
  }
  return out;
}

/**
 * What a day's dividends and spin-offs together could be within a range: nothing; one of the
 * dividends alone; a dividend over another close, or another amount over the store's close; a
 * spun-off company at another price.
 */
export function restReadings(
  row: Pick<FactorRow, 'splitRatio' | 'dividendFactor' | 'prevClose'>,
  actions: readonly FactorAction[],
  lo: number,
  hi: number,
): Dec[] {
  const out: Dec[] = [ONE];
  const split = new FactorDecimal(row.splitRatio);
  const close = dec(row.prevClose);
  const prev = close?.times(split) ?? null;
  const cash = actions
    .filter((a) => a.kind === 'cash_dividend')
    .map((a) => dec(a.cashRate))
    .filter((c): c is Dec => c !== null && c.gt(0));
  const near = (list: Dec[], to: Dec | null) =>
    to ? list.sort((a, b) => a.minus(to).abs().cmp(b.minus(to).abs())) : list;
  const spin = actions.filter((a) => a.kind === 'spin_off');
  if (!spin.length) {
    const amounts = [...new Set([FactorDecimal.sum(0, ...cash).toString(), ...cash.map(String)])]
      .map((c) => new FactorDecimal(c))
      .filter((c) => c.gt(0));
    if (prev) for (const c of amounts) if (c.lt(prev)) out.push(ONE.minus(c.div(prev)));
    if (hi < 1) {
      for (const c of amounts) {
        const closes = stepsIn(
          c.div(ONE.minus(lo)).div(split),
          c.div(ONE.minus(hi)).div(split),
          '0.01',
          40,
        );
        for (const p of near(closes, close)) out.push(ONE.minus(c.div(p.times(split))));
      }
      if (prev)
        for (const c of near(
          stepsIn(ONE.minus(hi).times(prev), ONE.minus(lo).times(prev), '0.0001', 20),
          amounts[0] ?? null,
        ))
          out.push(ONE.minus(c.div(prev)));
    }
    return out;
  }
  const dv = new FactorDecimal(row.dividendFactor);
  if (!dv.eq(1)) out.push(dv);
  const [only] = spin;
  const source = dec(only?.oldRate);
  const got = dec(only?.newRate);
  if (spin.length === 1 && prev?.gt(0) && source?.gt(0) && got?.gt(0)) {
    const child = (f: number) => ONE.minus(dv.pow(-1).times(f)).times(prev).times(source).div(got);
    const prices = stepsIn(child(hi), child(lo), '0.01', 40).filter((c) => c.gt(0));
    for (const c of near(prices, dec(only?.childClose)))
      out.push(dv.times(ONE.minus(got.div(source).times(c).div(prev))));
  }
  return out;
}

const pricesOf = (days: readonly ServedDay[], series: 'split' | 'all'): PriceDay[] =>
  days.map((d) => ({ day: d.day, raw: d.raw, served: d[series] }));

export interface ServedInput {
  days: readonly ServedDay[];
  /** The factor rows for these moves (`computeFactors`), pending events included. */
  rowsWith: (served: ReadonlyMap<string, ServedMove>) => FactorRow[];
  actions: readonly FactorAction[];
  /** The rows of the current factor set. */
  current: readonly FactorRow[];
  asOf: string;
  /** What a ticker's later company already multiplies these bars by. */
  base?: { split: number; all: number };
}

export interface ServedRead {
  rows: FactorRow[];
  /** Prices of the split-and-dividend bars: compared, and reproduced by these rows. */
  prices: number;
  after: number;
  /** Whether the bars changed a factor. */
  corrected: boolean;
}

/**
 * An instrument's factor rows with every factor as Alpaca applied it: first the splits, from the
 * split-adjusted bars, then dividends and spin-offs, from the split-and-dividend bars.
 */
export function rowsAsServed(input: ServedInput): ServedRead {
  const { days, rowsWith, actions, current, asOf } = input;
  const byDate = new Map<string, FactorAction[]>();
  for (const a of actions) if (a.exDate) byDate.set(a.exDate, [...(byDate.get(a.exDate) ?? []), a]);
  const heldRows = new Map(
    current.filter((r) => r.status === 'vendor_adjusted').map((r) => [r.exDate, r]),
  );
  // What an earlier reading found and no list names, unless a listed event has come close to it.
  const listed = rowsWith(new Map()).map((r) => r.exDate);
  const found = [...heldRows.values()].filter(
    (r) =>
      r.actionIds.length === 0 &&
      !listed.some(
        (d) =>
          d >= addDays(r.exDate, -UNLISTED_NEAR_DAYS) && d <= addDays(r.exDate, UNLISTED_NEAR_DAYS),
      ),
  );
  const moves = new Map<string, ServedMove>();
  const edit = (exDate: string, change: ServedMove) =>
    moves.set(exDate, { ...moves.get(exDate), ...change });
  for (const r of found)
    edit(r.exDate, {
      split: new FactorDecimal(r.splitRatio),
      rest: new FactorDecimal(r.dividendFactor).times(r.spinoffFactor),
    });

  const live = () => rowsWith(moves).filter((r) => r.status !== 'pending');
  const splits = readMoves(
    pricesOf(days, 'split'),
    live().map((r) => {
      const held = heldRows.get(r.exDate);
      return {
        exDate: r.exDate,
        factor: new FactorDecimal(r.splitRatio),
        explain: () => splitReadings(byDate.get(r.exDate) ?? []),
        ...(held ? { held: new FactorDecimal(held.splitRatio) } : {}),
      };
    }),
    { asOf, base: input.base?.split ?? 1, split: true },
  );
  for (const [exDate, split] of splits.moves) edit(exDate, { split });

  const rows = live();
  const ratio = new Map(rows.map((r) => [r.exDate, new FactorDecimal(r.splitRatio)]));
  const all = readMoves(
    pricesOf(days, 'all'),
    rows.map((r) => {
      const split = ratio.get(r.exDate) as Dec;
      const s = split.toNumber();
      const held = heldRows.get(r.exDate);
      return {
        exDate: r.exDate,
        factor: split.times(r.dividendFactor).times(r.spinoffFactor),
        explain: (lo: number, hi: number) =>
          restReadings(r, byDate.get(r.exDate) ?? [], lo / s, hi / s).map((x) => x.times(split)),
        ...(held ? { held: split.times(held.dividendFactor).times(held.spinoffFactor) } : {}),
      };
    }),
    { asOf, base: input.base?.all ?? 1 },
  );
  for (const [exDate, f] of all.moves) edit(exDate, { rest: f.div(ratio.get(exDate) ?? ONE) });
  for (const exDate of all.checked) edit(exDate, { checked: true });
  let ties = 0;
  let left = 0;
  for (const series of ['split', 'all'] as const) {
    const settled = settleTies(days, live(), series, input.base ?? { split: 1, all: 1 }, heldRows);
    for (const [exDate, f] of settled.moves)
      edit(exDate, series === 'split' ? { split: f } : { rest: f });
    ties += settled.moves.size;
    left = settled.left;
  }
  return {
    rows: rowsWith(moves),
    prices: all.prices,
    after: all.prices - left,
    corrected: splits.moves.size + all.moves.size + ties > 0,
  };
}

// ---------------------------------------------------------------------------
// The last ties (N865)

/** How far a tie may move a factor, as a part of it. The largest needed on 2026-12-25 was 2.7e-5. */
const TIE_MOVE = 1e-4;
/** Closer to a half unit than this (in units), the exact rule decides, not binary arithmetic. */
const NEAR_HALF = 1e-6;

const unitOf = (x: number) => (x >= 10 ? 100 : x >= 1 ? 1_000 : 10_000);

/** What one share became over these splits, as `multipliers` multiplies it (N859). */
type Shares = number | null;
const withSplit = (shares: Shares, split: Dec): Shares =>
  split.eq(1) ? shares : (shares ?? 1) * ONE.div(split).toNumber();

/** Whether the store gives Alpaca's price; the exact rule is asked only where it is close. */
function givesPrice(raw: number, served: number, split: Dec, all: Dec, near: number, s: Shares) {
  // Nothing applied to the bar: it keeps its own decimals, as `adjustBars` leaves them.
  if (s === null && all.eq(1)) return raw === served;
  const x = raw * near;
  const unit = unitOf(served);
  const off = Math.abs(x * unit - served * unit);
  if (unitOf(x * 0.998) === unit && unitOf(x * 1.002) === unit) {
    if (off < 0.5 - NEAR_HALF) return true;
    if (off > 0.5 + NEAR_HALF) return false;
  }
  return Math.abs(alpacaPrice(raw, split, all, s) - served) < 1e-9;
}

/** The constants one served volume allows: the fraction of raw ÷ ratio is cut off (`wholeShares`). */
function volumeRange([raw, served]: readonly [number, number]): Range[] {
  if (!(raw > 0) || !(served > 0)) return [];
  return [{ lo: (raw / (served + 1 - 1e-6)) * (1 + EPS), hi: raw / (served - 1e-6) }];
}

/**
 * The factors that settle what is left over. Between two ex-dates every figure of Alpaca's is raw ×
 * one constant; where the store's constant misses one of them and another within `TIE_MOVE` gives
 * more, the event after those days takes it. The next older event is then measured from there, and
 * takes the difference back where its own days need the old constant. A factor taken before is kept
 * while none does better, so a set of factors doesn't change from night to night.
 */
export function settleTies(
  days: readonly ServedDay[],
  rows: readonly FactorRow[],
  series: 'split' | 'all',
  base: { split: number; all: number },
  held: ReadonlyMap<string, FactorRow>,
): { moves: Map<string, Dec>; left: number } {
  const moves = new Map<string, Dec>();
  /** Figures no constant near the store's gives. */
  let left = 0;
  const events = [...rows].sort((a, b) => (a.exDate < b.exDate ? 1 : -1));
  const factorOf = (r: FactorRow) =>
    series === 'split'
      ? new FactorDecimal(r.splitRatio)
      : new FactorDecimal(r.dividendFactor).times(r.spinoffFactor);
  let at = days.length - 1;
  let split = new FactorDecimal(base.split);
  let shares: Shares = split.eq(1) ? null : ONE.div(split).toNumber();
  const newest = new FactorDecimal(base[series]);
  for (; at >= 0 && (days[at] as ServedDay).day >= (events[0]?.exDate ?? ''); at--) {
    const d = days[at] as ServedDay;
    left += d.raw.filter((r, i) => {
      const served = d[series][i] as number;
      return newest.eq(1) && shares === null
        ? r !== served
        : !givesPrice(r, served, split, newest, newest.toNumber(), shares);
    }).length;
  }
  /** The constant of the days just after, and what it was before any tie was settled. */
  let newer = newest;
  let before = newer;
  for (const [k, e] of events.entries()) {
    const own = new FactorDecimal(e.splitRatio);
    const f = factorOf(e);
    const sharesBefore = shares;
    split = split.times(own);
    // As `multipliers` has it: a move that undoes the later splits left the bars as they were (N870).
    shares =
      !own.eq(1) && e.status === 'vendor_adjusted' && split.eq(1) ? null : withSplit(shares, own);
    // The splits are settled when dividends are looked at: they belong to the constant as they are.
    const from = series === 'all' ? newer.times(own) : newer;
    before = (series === 'all' ? before.times(own) : before).times(f);
    const mine: ServedDay[] = [];
    const until = events[k + 1]?.exDate ?? '';
    for (; at >= 0 && (days[at] as ServedDay).day >= until; at--) mine.push(days[at] as ServedDay);

    const given = (x: Dec): number => {
      const all = from.times(x);
      const near = all.toNumber();
      if (series === 'all')
        return mine.reduce(
          (n, d) =>
            n +
            d.raw.filter((r, i) => givesPrice(r, d.all[i] as number, split, all, near, shares))
              .length,
          0,
        );
      const s = withSplit(sharesBefore, x);
      return mine.reduce((n, d) => {
        const v = d.volume;
        const volume = v && v[0] > 0 && wholeShares(new FactorDecimal(v[0]).div(all)).eq(v[1]);
        return (
          n +
          d.raw.filter((r, i) => givesPrice(r, d.split[i] as number, all, all, near, s)).length +
          (volume ? 1 : 0)
        );
      }, 0);
    };
    const untouched = from.times(f);
    let factor = f;
    if (mine.length && !(series === 'split' && untouched.eq(1))) {
      const ranges = mine.flatMap((d) => [
        ...priceRanges({ day: d.day, raw: d.raw, served: d[series] }),
        ...(series === 'split' && d.volume ? volumeRange(d.volume) : []),
      ]);
      const now = given(f);
      let most = now;
      if (now < ranges.length) {
        const c = untouched.toNumber();
        const best = overlap(ranges, 0, { lo: c * (1 - TIE_MOVE), hi: c * (1 + TIE_MOVE) });
        const tried: Dec[] = [];
        const old = held.get(e.exDate);
        if (old) tried.push(factorOf(old));
        tried.push(before.div(from));
        if (best) {
          // Away from the edges of the range, where the next price lies on its half.
          const [lo, hi] = [from.pow(-1).times(best.lo), from.pow(-1).times(best.hi)];
          const room = hi.minus(lo).div(10);
          tried.push(plainest(lo.plus(room).toNumber(), hi.minus(room).toNumber()));
        }
        for (const x of tried) {
          if (from.times(x).div(untouched).minus(1).abs().gt(TIE_MOVE)) continue;
          const n = given(x);
          if (n > most) [most, factor] = [n, x];
        }
      }
      left += ranges.length - most;
    }
    if (!factor.eq(f)) {
      moves.set(e.exDate, factor);
      if (series === 'split') {
        split = split.div(own).times(factor);
        shares = withSplit(sharesBefore, factor);
      }
    }
    newer = from.times(factor);
  }
  return { moves, left };
}
