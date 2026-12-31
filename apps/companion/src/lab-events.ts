import {
  labEventBacktestEntries,
  markLabEvents,
  type InstrumentRef,
  type LabEventMarkInput,
} from '@tm/backtest';
import {
  CONTEXT_INSTRUMENT_ID,
  LAB_EVENT_INDEX,
  LAB_EVENT_LEVERAGED,
  LAB_EVENT_LIST_MAX,
  LAB_SVXY_FROM,
  labEventInstrumentIds,
  labEventMinimum,
  labEventWithIds,
  labEventWatchWords,
  labWinBars,
  longGapsAhead,
  type LabWin,
  nyDate,
  regularSession,
  type Bar,
  type LabEventRunResult,
  type LabEventSource,
  type LabRunSpec,
} from '@tm/domain';
import Decimal from 'decimal.js';
import type postgres from 'postgres';
import { LAB_GROUP, loadSeries } from './lab';
import {
  apartEvents,
  keepPeriod,
  LabBasket,
  scoreEachStock,
  scoreSeries,
  screenVerdict,
  vixThirds,
  watchedFigures,
  type LabEachStock,
} from './lab-event-score';
import type { LabRunReporter } from './lab-runs';

/**
 * "After an event I choose" runs on the ML host (design v3 step 1, N968): the event is worked
 * out by the app's own condition code (`markLabEvents` in @tm/backtest, the back test's market
 * view and trigger) on Pattern Lab's daily bars, then counted at the run's start, with the list
 * of events. Only bars up to the end of the search period are read, so no lockbox price is seen.
 * What happened after the events comes with step 2.
 */

export const LAB_EVENT_ENGINE = 'lab-event 2';

interface LabInstrument {
  id: string;
  symbol: string;
  assetClass: string;
}

/** The ML host's series for a ticker: SPY, QQQ, the VIX, the context ETFs, or an index member. */
export async function labInstrumentFor(
  sql: postgres.Sql,
  symbol: string,
): Promise<LabInstrument | undefined> {
  const [row] = await sql<{ id: string; asset_class: string }[]>`
    select id, asset_class from (
      select i.id::text as id, i.asset_class, 0 as pick from companion.instrument i
       where i.symbol = ${symbol} and i.asset_class in ('stock', 'etf', 'index')
         and exists (select 1 from lab.bar b where b.instrument_id = i.id and b.bar_size = '1d')
      union all
      select c.instrument_id::text, 'etf', 1 from lab.context_symbol c where c.symbol = ${symbol}
      union all
      select p.instrument_id::text, 'stock', 2 from lab.pattern_membership p
       where p.group_id = ${LAB_GROUP} and p.symbol = ${symbol} and p.instrument_id is not null
    ) x order by pick limit 1`;
  if (!row) return undefined;
  return {
    id: row.id,
    symbol,
    assetClass: symbol === LAB_EVENT_INDEX ? 'index' : row.asset_class,
  };
}

/** Daily bars of one series through `to`, as the back test reads them; SVXY from 2018-03-01. */
async function barsOf(sql: postgres.Sql, inst: LabInstrument, to: string): Promise<Bar[]> {
  const s = await loadSeries(sql, inst.id, to);
  const out: Bar[] = [];
  for (let i = 0; i < s.days.length; i++) {
    const d = s.days[i] as string;
    if (inst.symbol === 'SVXY' && d < LAB_SVXY_FROM) continue;
    const session = regularSession(d);
    if (!session) continue;
    out.push({
      start: session.open,
      end: session.close,
      open: new Decimal(s.open[i] as number),
      high: new Decimal(s.high[i] as number),
      low: new Decimal(s.low[i] as number),
      close: new Decimal(s.close[i] as number),
      volume: new Decimal(s.volume[i] as number),
    });
  }
  return out;
}

export type LabEventPeriod = 'day' | '1h';

/** Hourly bars of one series through `to` (lab.bar_1h): 9:30 to 10:00, then on the hour (N971). */
async function hoursOf(sql: postgres.Sql, inst: LabInstrument, to: string): Promise<Bar[]> {
  const rows = await sql<
    { ts: Date; slot: number; o: number; h: number; l: number; c: number; v: number }[]
  >`
    select ts, slot, open as o, high as h, low as l, close as c, volume as v
      from lab.bar_1h where instrument_id = ${inst.id}::uuid and day <= ${to}::date order by ts`.catch(
    () => [],
  );
  return rows.map((r) => {
    const start = new Date(r.ts).getTime();
    return {
      start: new Date(start).toISOString(),
      end: new Date(start + (r.slot === 0 ? 30 : 60) * 60_000).toISOString(),
      open: new Decimal(r.o),
      high: new Decimal(r.h),
      low: new Decimal(r.l),
      close: new Decimal(r.c),
      volume: new Decimal(r.v),
    };
  });
}

/** A series' bars at the run's period; the VIX is read for its daily values only. */
function barsAt(
  sql: postgres.Sql,
  inst: LabInstrument,
  to: string,
  period: LabEventPeriod,
): Promise<Bar[]> {
  return period === '1h' && inst.symbol !== LAB_EVENT_INDEX
    ? hoursOf(sql, inst, to)
    : barsOf(sql, inst, to);
}

/** The S&P 500's members during the search period, with their member periods. */
async function membersOf(
  sql: postgres.Sql,
  from: string,
  to: string,
): Promise<Map<string, { inst: LabInstrument; periods: { from: string; to: string | null }[] }>> {
  const rows = await sql<{ id: string; symbol: string; from: string; to: string | null }[]>`
    select p.instrument_id::text as id, p.symbol, p.from_date::text as "from", p.to_date::text as "to"
      from lab.pattern_membership p
     where p.group_id = ${LAB_GROUP} and p.instrument_id is not null
       and p.from_date <= ${to}::date and (p.to_date is null or p.to_date > ${from}::date)
     order by p.instrument_id, p.from_date`;
  const out = new Map<
    string,
    { inst: LabInstrument; periods: { from: string; to: string | null }[] }
  >();
  for (const r of rows) {
    const m = out.get(r.id) ?? {
      inst: { id: r.id, symbol: r.symbol, assetClass: 'stock' },
      periods: [],
    };
    // The latest ticker names the stock.
    m.inst.symbol = r.symbol;
    m.periods.push({ from: r.from, to: r.to });
    out.set(r.id, m);
  }
  return out;
}

export interface LabEventCountInput {
  /** Per instrument: its ticker, the bar ends it was counted on and its own clock. */
  marked: {
    symbol: string;
    marks: number[];
    clock: number[];
    steps: number;
    trueSteps: number;
    unknownSteps: number;
  }[];
  window: number;
  minimum: { events: number; years: number };
  /** How a bar is named in the list: its day, or on intraday bars its day and time. */
  keyOf?: (t: number) => string;
}

const dayOf = (t: number) => nyDate(new Date(t - 1));
const NY_TIME = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
/** An intraday bar by the New York day and time its bar ends: "2019-03-04 10:00". */
const hourOf = (t: number) => `${dayOf(t)} ${NY_TIME.format(new Date(t))}`;
const keyFor = (period: LabEventPeriod) => (period === 'day' ? dayOf : hourOf);

/** The count at the run's start and the event list (v3 §3, §4.2): pure, so it is tested alone. */
export function countLabEvents(
  input: LabEventCountInput,
): Pick<LabEventRunResult, 'count' | 'list'> & { listedAll: boolean } {
  const all: { symbol: string; day: string; entryDay: string | null }[] = [];
  let apart = 0;
  let bars = 0;
  let trueBars = 0;
  let unknownBars = 0;
  for (const m of input.marked) {
    bars += m.steps;
    trueBars += m.trueSteps;
    unknownBars += m.unknownSteps;
    let last = -Infinity;
    for (const t of m.marks) {
      const i = m.clock.indexOf(t);
      if (i - last > input.window) {
        apart += 1;
        last = i;
      }
      const next = m.clock[i + 1];
      const key = input.keyOf ?? dayOf;
      all.push({ symbol: m.symbol, day: key(t), entryDay: next ? key(next) : null });
    }
  }
  all.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.symbol < b.symbol ? -1 : 1));
  const years = new Set(all.map((e) => e.day.slice(0, 4))).size;
  return {
    count: {
      events: all.length,
      apart,
      years,
      firstDay: all[0]?.day ?? null,
      lastDay: all.at(-1)?.day ?? null,
      instruments: input.marked.length,
      bars,
      trueBars,
      unknownBars,
      minimum: input.minimum,
      enough: apart >= input.minimum.events && years >= input.minimum.years,
    },
    list: all.slice(0, LAB_EVENT_LIST_MAX),
    listedAll: all.length <= LAB_EVENT_LIST_MAX,
  };
}

const n = (x: number) => x.toLocaleString('en-US');

/** The verdict at step 1: too few events, or counted (v3 §4.1, the run stops at once when too few). */
export function labEventVerdict(
  count: LabEventRunResult['count'],
  named: boolean,
): LabEventRunResult['verdict'] {
  const what = named ? 'separate events' : 'events';
  const have = named ? count.apart : count.events;
  if (!count.enough)
    return {
      code: 'too_few',
      text: `Too few events, no verdict: ${n(have)} ${what} in ${count.years} year${count.years === 1 ? '' : 's'}; at least ${n(count.minimum.events)} in at least ${count.minimum.years} years are needed.`,
    };
  return {
    code: 'counted',
    text: `Counted: ${n(have)} ${what} in ${count.years} years. What happened after them is worked out from the next step of the build.`,
  };
}

/** The data notes of an event run (v3 §4): leveraged ETFs, SVXY, bars it could not work out. */
function notesOf(
  source: LabEventSource,
  symbols: readonly string[],
  count: LabEventRunResult['count'],
  listedAll: boolean,
): string[] {
  const notes: string[] = [];
  for (const s of new Set(symbols)) {
    const lev = LAB_EVENT_LEVERAGED[s];
    if (lev) notes.push(lev);
    if (s === 'SVXY')
      notes.push(
        'SVXY is read from 1 March 2018 only: its leverage changed in February 2018, so earlier bars are another fund’s.',
      );
  }
  if (count.unknownBars > 0)
    notes.push(
      `The event could not be worked out on ${n(count.unknownBars)} of ${n(count.bars)} bars (too little history before them, or a missing bar), as a back test reads them.`,
    );
  if (source.count === 'every')
    notes.push(
      `Counted on every bar the event is true (${n(count.trueBars)} of ${n(count.bars)} bars); ${n(count.apart)} of the events are at least a window apart.`,
    );
  if (!listedAll) notes.push(`The list shows the first ${n(LAB_EVENT_LIST_MAX)} events.`);
  return notes;
}

type LabEventInput = LabEventMarkInput & {
  symbol: string;
  periods?: { from: string; to: string | null }[];
};

/**
 * The event's inputs, one instrument at a time (each stock's bars are read, used and let go, so
 * the whole universe never sits in memory): also used by the parity check.
 */
export async function* labEventInputs(
  sql: postgres.Sql,
  source: LabEventSource,
  from: string,
  to: string,
  report?: Pick<LabRunReporter, 'progress' | 'signal'>,
  period: LabEventPeriod = 'day',
): AsyncGenerator<LabEventInput, void, undefined> {
  const ids = labEventInstrumentIds(source.event);
  const named = new Map<string, LabInstrument>();
  const want = new Set(ids.map((i) => source.symbols[i]).filter((s): s is string => !!s));
  if (source.on.kind === 'named') want.add(source.on.symbol);
  for (const s of want) {
    const inst = await labInstrumentFor(sql, s);
    if (!inst) throw new Error(`Pattern Lab holds no daily bars for ${s} yet.`);
    named.set(s, inst);
  }
  const labId = (builderId: string) => {
    const s = source.symbols[builderId];
    const inst = s ? named.get(s) : undefined;
    if (!inst) throw new Error('The event names an instrument the run does not know.');
    return inst.id;
  };
  const shared = new Map<string, Bar[]>();
  const refs = new Map<string, InstrumentRef>();
  const intervals = new Map<string, '1d' | '1h'>();
  const hourly = (id: string, inst: LabInstrument) => {
    if (period === '1h' && inst.symbol !== LAB_EVENT_INDEX) intervals.set(id, '1h');
  };
  for (const inst of named.values()) {
    shared.set(inst.id, await barsAt(sql, inst, to, period));
    refs.set(inst.id, { symbol: inst.symbol, assetClass: inst.assetClass, lotSize: '1' });
    hourly(inst.id, inst);
  }
  const { cooldown, count } = source;
  if (source.on.kind === 'named') {
    const target = named.get(source.on.symbol) as LabInstrument;
    yield {
      event: labEventWithIds(source.event, labId, target.id),
      target: target.id,
      bars: shared,
      instruments: refs,
      intervals,
      from,
      to,
      count,
      cooldown,
      symbol: target.symbol,
    };
    return;
  }
  const members = await membersOf(sql, from, to);
  let done = 0;
  for (const m of members.values()) {
    if (report?.signal.aborted) throw report.signal.reason ?? new Error('cancelled');
    done += 1;
    if (report && done % 25 === 0)
      await report.progress(done, members.size, 'Working the event out on every stock');
    const own = await barsAt(sql, m.inst, to, period);
    if (own.length === 0) continue;
    const bars = new Map(shared);
    bars.set(m.inst.id, own);
    const mine = new Map(intervals);
    if (period === '1h') mine.set(m.inst.id, '1h');
    const instruments = new Map(refs);
    instruments.set(m.inst.id, { symbol: m.inst.symbol, assetClass: 'stock', lotSize: '1' });
    yield {
      event: labEventWithIds(source.event, labId, m.inst.id),
      target: m.inst.id,
      bars,
      instruments,
      intervals: mine,
      from,
      to,
      count,
      cooldown,
      symbol: m.inst.symbol,
      periods: m.periods,
    };
  }
}

/** The tickers an event names, and the one it is looked for on. */
function namedSymbols(source: LabEventSource): string[] {
  const out = new Set(
    labEventInstrumentIds(source.event)
      .map((i) => source.symbols[i])
      .filter((s): s is string => !!s),
  );
  if (source.on.kind === 'named') out.add(source.on.symbol);
  if (source.watch.kind === 'named') out.add(source.watch.symbol);
  return [...out];
}

const member = (day: string, periods?: { from: string; to: string | null }[]) =>
  !periods || periods.some((p) => p.from <= day && (p.to === null || day < p.to));

/** Runs an event run and returns its result (step 1: the count and the list). */
export async function runLabEvent(
  sql: postgres.Sql,
  spec: LabRunSpec,
  report: LabRunReporter,
  now: () => number = Date.now,
): Promise<LabEventRunResult> {
  const started = now();
  const source = spec.objective.source;
  if (source?.kind !== 'event') throw new Error('Not an event run');
  const { searchFrom: from, searchTo: to } = spec.objective;
  const period: LabEventPeriod = spec.objective.period === '1h' ? '1h' : 'day';
  await report.stage('labelling', 'Working the event out with the app’s condition code');
  const marked: LabEventCountInput['marked'] = [];
  // Each stock's prices and event bars, kept for the scorer (numbers only).
  const kept: {
    symbol: string;
    series: Numbers;
    events: number[];
    periods?: LabInput['periods'];
  }[] = [];
  let loaded: number | undefined;
  for await (const input of labEventInputs(sql, source, from, to, report, period)) {
    loaded ??= now();
    const m = markLabEvents(input);
    // For each stock, only days it was a member count (the engine's rows are member days).
    const marks = m.marks.filter((t) => member(dayOf(t), input.periods));
    marked.push({ symbol: input.symbol, ...m, marks });
    const series = numbersOf(input.bars.get(input.target) ?? [], period);
    const at = new Map(series.ends.map((e, i) => [e, i]));
    kept.push({
      symbol: input.symbol,
      series,
      events: marks.map((t) => at.get(t)).filter((i): i is number => i !== undefined),
      ...(input.periods ? { periods: input.periods } : {}),
    });
  }
  loaded ??= now();
  const symbols = namedSymbols(source);
  const window = labWinBars(spec.objective.win);
  const { count, list, listedAll } = countLabEvents({
    marked,
    window,
    minimum: labEventMinimum(source.on),
    keyOf: keyFor(period),
  });
  const notes = notesOf(source, symbols, count, listedAll);
  const base = {
    kind: 'event' as const,
    runId: spec.id,
    engine: LAB_EVENT_ENGINE,
    count,
    list,
  };
  const seconds = () => ({
    load: Math.round(((loaded as number) - started) / 100) / 10,
    total: Math.round((now() - started) / 100) / 10,
  });
  if (!count.enough) {
    await report.stage('reporting', 'Counting the events');
    return {
      ...base,
      seconds: seconds(),
      verdict: labEventVerdict(count, source.on.kind === 'named'),
      notes,
    };
  }
  await report.stage('validating', 'Working out what happened after the events');
  const win = spec.objective.win;
  const slippage = spec.objective.costs.slippageBps;
  const vix = await vixByDay(sql, to);
  const words = labEventWatchWords(source.on, source.watch);
  let screen;
  let watched: string;
  const groups = (n: Pick<Numbers, 'keys' | 'days'>) => groupsOf(n, vix, period);
  const night = { crossed: 0, events: 0 };
  /** The figures of a series, kept to the search period (and its session, when asked). */
  const figuresOf = (n: Numbers, events: readonly number[] = []) => {
    const f = watchedFigures(n, window, spikeOf(win), slippage);
    keepPeriod(f, n.days, from, to);
    if (period !== 'day')
      for (let t = 0; t < n.days.length; t++) {
        const crosses = n.days[t + window] !== n.days[t];
        if (crosses && source.sessionOnly) f.move[t] = NaN;
      }
    if (period !== 'day')
      for (const t of events) {
        if (!Number.isFinite(f.move[t] as number) && !source.sessionOnly) continue;
        night.events++;
        if (n.days[t + window] !== n.days[t]) night.crossed++;
      }
    return f;
  };
  if (source.on.kind === 'each') {
    watched = 'the stock';
    const keys = [
      ...new Set(
        kept.flatMap((k) => k.series.keys.filter((_, i) => inPeriod(k.series.days[i], from, to))),
      ),
    ].sort();
    const index = new Map(keys.map((d, i) => [d, i]));
    const dates = keys.map((k) => k.slice(0, 10));
    const stocks: LabEachStock[] = kept.map((k) => ({
      f: figuresOf(k.series, k.events),
      dayIndex: Int32Array.from(k.series.keys, (d) => index.get(d) ?? -1),
      member: Uint8Array.from(k.series.keys, (d, i) => {
        const day = k.series.days[i] as string;
        return inPeriod(day, from, to) && index.has(d) && member(day, k.periods) ? 1 : 0;
      }),
      events: k.events,
    }));
    kept.length = 0;
    screen = scoreEachStock({
      stocks,
      days: keys,
      thirds: groups({ keys, days: dates }),
      window,
      seed: seedOf(spec.id),
    });
  } else {
    const on = kept[0] as (typeof kept)[number];
    const onKeys = on.events.map((i) => on.series.keys[i] as string);
    let series: Pick<Numbers, 'keys' | 'days'>;
    let f;
    if (source.watch.kind === 'every') {
      watched = 'the average S&P 500 stock';
      ({ series, f } = await basketOf(
        sql,
        from,
        to,
        window,
        spikeOf(win),
        slippage,
        period,
        report,
      ));
    } else {
      const symbol = source.watch.kind === 'named' ? source.watch.symbol : source.on.symbol;
      watched = symbol;
      const inst = await labInstrumentFor(sql, symbol);
      if (!inst) throw new Error(`Pattern Lab holds no daily bars for ${symbol} yet.`);
      const n =
        symbol === on.symbol ? on.series : numbersOf(await barsAt(sql, inst, to, period), period);
      series = n;
      const index = new Map(n.keys.map((d, i) => [d, i]));
      f = figuresOf(
        n,
        onKeys.map((d) => index.get(d)).filter((i): i is number => i !== undefined),
      );
    }
    const index = new Map(series.keys.map((d, i) => [d, i]));
    const events = apartEvents(
      onKeys.map((d) => index.get(d)).filter((i): i is number => i !== undefined),
      window,
    );
    screen = scoreSeries({
      f,
      days: series.keys,
      thirds: groups(series),
      events,
      window,
      seed: seedOf(spec.id),
    });
  }
  const paths =
    source.watch.kind === 'named'
      ? source.watch.symbol === LAB_EVENT_INDEX
      : source.on.kind === 'named' &&
        source.on.symbol === LAB_EVENT_INDEX &&
        source.watch.kind === 'same';
  const verdict = screenVerdict(screen, watched, paths);
  await report.stage('reporting', 'Writing the first screen');
  const nightNote =
    period === 'day'
      ? []
      : source.sessionOnly
        ? ['Inside one session only: windows that would cross a night are left out.']
        : [
            `${n(night.crossed)} of ${n(night.events)} events’ windows crossed a night (the matched days keep to the same part of the session).`,
          ];
  return {
    ...base,
    seconds: seconds(),
    verdict,
    notes: [
      ...notes,
      ...nightNote,
      `Judged on the move over the window, from the next bar's open to the close of its ${window}${window === 1 ? 'st' : 'th'} bar, ${words}; costs cancel in a difference. The average trade after costs (the app's hold of the window, ${slippage} bps a side) is shown on its own.`,
    ].slice(0, 20),
    screen,
  };
}

const inPeriod = (day: string | undefined, from: string, to: string) =>
  day !== undefined && day >= from && day <= to;

/** A series' bars as numbers: each bar's key (its day, or day and time), its NY day and end. */
interface Numbers {
  keys: string[];
  days: string[];
  ends: number[];
  open: Float64Array;
  high: Float64Array;
  low: Float64Array;
  close: Float64Array;
  gaps: Int32Array;
}

function numbersOf(bars: readonly Bar[], period: LabEventPeriod = 'day'): Numbers {
  const ends = bars.map((b) => Date.parse(b.end));
  const days = ends.map(dayOf);
  return {
    keys: period === 'day' ? days : ends.map(hourOf),
    days,
    ends,
    open: Float64Array.from(bars, (b) => b.open.toNumber()),
    high: Float64Array.from(bars, (b) => b.high.toNumber()),
    low: Float64Array.from(bars, (b) => b.low.toNumber()),
    close: Float64Array.from(bars, (b) => b.close.toNumber()),
    gaps: longGapsAhead(days),
  };
}

/**
 * Each bar's group for the shuffles and the matched yardstick: its VIX third (on intraday bars,
 * from the day before's close, the last one known), and on intraday bars the part of the session
 * too: first hour, middle, last hour (v3 §5).
 */
function groupsOf(
  n: Pick<Numbers, 'keys' | 'days'>,
  vix: ReadonlyMap<string, number>,
  period: LabEventPeriod,
): Int8Array {
  const vixDays = [...vix.keys()].sort();
  const before = (day: string) => {
    let lo = 0;
    let hi = vixDays.length - 1;
    let at = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if ((vixDays[mid] as string) < day) {
        at = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return at >= 0 ? (vix.get(vixDays[at] as string) ?? NaN) : NaN;
  };
  const thirds = vixThirds(n.days.map((d) => (period === 'day' ? (vix.get(d) ?? NaN) : before(d))));
  if (period === 'day') return thirds;
  return Int8Array.from(thirds, (t, i) => {
    if (t < 0) return -1;
    const time = (n.keys[i] as string).slice(11);
    const part = time <= '11:00' ? 0 : time >= '16:00' ? 2 : 1;
    return t * 3 + part;
  });
}

type LabInput = LabEventInput;

/** The win's spike as the app trades it: the target of a spike or a triple barrier. */
function spikeOf(win: LabWin): number | null {
  if (win.kind === 'spike') return win.movePct;
  if (win.kind === 'triple_barrier') return win.targetPct;
  return null;
}

/** A run's shuffles start from its id, so they come out the same each time. */
function seedOf(id: string): number {
  let h = 2166136261;
  for (const c of id) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return h >>> 0;
}

async function vixByDay(sql: postgres.Sql, to: string): Promise<Map<string, number>> {
  const inst = await labInstrumentFor(sql, LAB_EVENT_INDEX);
  const out = new Map<string, number>();
  if (!inst) return out;
  for (const b of await barsOf(sql, inst, to))
    out.set(dayOf(Date.parse(b.end)), b.close.toNumber());
  return out;
}

/** The basket of every stock over the search period, one member at a time. */
async function basketOf(
  sql: postgres.Sql,
  from: string,
  to: string,
  window: number,
  spike: number | null,
  slippage: number,
  period: LabEventPeriod,
  report: Pick<LabRunReporter, 'progress' | 'signal'>,
): Promise<{ series: Pick<Numbers, 'keys' | 'days'>; f: ReturnType<LabBasket['figures']> }> {
  const members = await membersOf(sql, from, to);
  const keySet = new Set<string>();
  let done = 0;
  // The calendar needs every stock's bars first, so each stock's figures are kept until then.
  const figures: {
    f: ReturnType<typeof watchedFigures>;
    n: Numbers;
    periods: { from: string; to: string | null }[];
  }[] = [];
  for (const m of members.values()) {
    if (report.signal.aborted) throw report.signal.reason ?? new Error('cancelled');
    done += 1;
    if (done % 25 === 0)
      await report.progress(done, members.size, 'Working out every stock after the events');
    const s = numbersOf(await barsAt(sql, m.inst, to, period), period);
    if (s.days.length === 0) continue;
    s.keys.forEach((k, i) => {
      if (inPeriod(s.days[i], from, to)) keySet.add(k);
    });
    figures.push({ f: watchedFigures(s, window, spike, slippage), n: s, periods: m.periods });
  }
  const keys = [...keySet].sort();
  const index = new Map(keys.map((d, i) => [d, i]));
  const basket = new LabBasket(keys, window);
  for (const x of figures.splice(0)) {
    basket.add(x.f, (t) => {
      const d = x.n.days[t] as string;
      return inPeriod(d, from, to) && member(d, x.periods)
        ? (index.get(x.n.keys[t] as string) ?? -1)
        : -1;
    });
  }
  return { series: { keys, days: keys.map((k) => k.slice(0, 10)) }, f: basket.figures() };
}

/**
 * The step 1 gate on this computer's own bars (v3 §9): the event's marks against an app back
 * test of the same event on the same bars, instrument by instrument. Exact: every firing equal.
 */
export async function labEventParity(
  sql: postgres.Sql,
  source: LabEventSource,
  from: string,
  to: string,
  limit = Infinity,
  period: LabEventPeriod = 'day',
): Promise<{
  instruments: number;
  marks: number;
  differ: { symbol: string; ours: number; app: number }[];
}> {
  let marks = 0;
  let instruments = 0;
  const differ: { symbol: string; ours: number; app: number }[] = [];
  for await (const input of labEventInputs(
    sql,
    retimed(source, period),
    from,
    to,
    undefined,
    period,
  )) {
    if (instruments >= limit) break;
    instruments += 1;
    const ours = markLabEvents(input);
    const app = labEventBacktestEntries(input);
    marks += ours.marks.length;
    const same =
      ours.marks.length === app.entries.length &&
      ours.marks.every((t, i) => t === app.entries[i]) &&
      ours.steps === app.evaluated &&
      ours.trueSteps === app.trueBars &&
      ours.unknownSteps === app.unknownBars;
    if (!same)
      differ.push({ symbol: input.symbol, ours: ours.marks.length, app: app.entries.length });
  }
  return { instruments, marks, differ };
}

/** An event read on the run's bars: every price on them but the VIX's daily values (N971). */
export function retimed(source: LabEventSource, period: LabEventPeriod): LabEventSource {
  if (period === 'day') return source;
  const vix = new Set(
    Object.entries(source.symbols)
      .filter(([, s]) => s === LAB_EVENT_INDEX)
      .map(([id]) => id),
  );
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== 'object') return v;
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) o[k] = walk(x);
    if (typeof o.instrumentId === 'string' && typeof o.interval === 'string')
      o.interval = vix.has(o.instrumentId) ? '1d' : '1h';
    return o;
  };
  return { ...source, event: walk(source.event) as LabEventSource['event'] };
}

const PARITY_IDS = {
  QQQ: '00000000-0000-4000-8000-00000000e001',
  SPY: '00000000-0000-4000-8000-00000000e002',
  VIX: '00000000-0000-4000-8000-00000000e003',
} as const;

const daily = (instrumentId: string) =>
  ({ instrumentId, interval: '1d', adjustment: 'split_and_dividend', session: 'regular' }) as const;

const lowerThree = (instrumentId: string) => ({
  kind: 'group' as const,
  id: 'g',
  op: 'and' as const,
  negate: false,
  children: [
    {
      kind: 'comparison' as const,
      id: 'c1',
      left: {
        kind: 'indicator' as const,
        id: 'e1',
        name: 'STREAK',
        params: { direction: 'down', minPct: 0 },
        field: 'close' as const,
        offset: 0,
        ...daily(instrumentId),
      },
      operator: 'gte' as const,
      right: { kind: 'constant' as const, id: 'k1', value: '3' },
    },
  ],
});

/**
 * Events the parity check on real bars works out (v3 §9 gate): the design's first runs (lower
 * three sessions in a row, on QQQ and on each stock) and one that reads SPY and the VIX.
 */
export const LAB_EVENT_PARITY_EVENTS: Record<string, LabEventSource> = {
  'QQQ lower three sessions in a row (named, cooldown 10)': {
    kind: 'event',
    event: lowerThree(PARITY_IDS.QQQ),
    symbols: { [PARITY_IDS.QQQ]: 'QQQ' },
    on: { kind: 'named', symbol: 'QQQ' },
    watch: { kind: 'same' },
    count: 'first',
    cooldown: 10,
  },
  'each stock lower three sessions in a row': {
    kind: 'event',
    event: lowerThree(CONTEXT_INSTRUMENT_ID),
    symbols: {},
    on: { kind: 'each' },
    watch: { kind: 'same' },
    count: 'first',
    cooldown: 0,
  },
  'each stock below its 50-day average while SPY is above its 200-day and the VIX above 20, every bar':
    {
      kind: 'event',
      event: {
        kind: 'group',
        id: 'g',
        op: 'and',
        negate: false,
        children: [
          {
            kind: 'comparison',
            id: 'c1',
            left: {
              kind: 'market',
              id: 'e1',
              field: 'close',
              offset: 0,
              ...daily(CONTEXT_INSTRUMENT_ID),
            },
            operator: 'lt',
            right: {
              kind: 'indicator',
              id: 'e2',
              name: 'SMA',
              params: { period: 50 },
              field: 'close',
              offset: 0,
              ...daily(CONTEXT_INSTRUMENT_ID),
            },
          },
          {
            kind: 'comparison',
            id: 'c2',
            left: { kind: 'market', id: 'e3', field: 'close', offset: 0, ...daily(PARITY_IDS.SPY) },
            operator: 'gt',
            right: {
              kind: 'indicator',
              id: 'e4',
              name: 'SMA',
              params: { period: 200 },
              field: 'close',
              offset: 0,
              ...daily(PARITY_IDS.SPY),
            },
          },
          {
            kind: 'comparison',
            id: 'c3',
            left: { kind: 'market', id: 'e5', field: 'close', offset: 0, ...daily(PARITY_IDS.VIX) },
            operator: 'gt',
            right: { kind: 'constant', id: 'k3', value: '20' },
          },
        ],
      },
      symbols: { [PARITY_IDS.SPY]: 'SPY', [PARITY_IDS.VIX]: 'VIX' },
      on: { kind: 'each' },
      watch: { kind: 'same' },
      count: 'every',
      cooldown: 0,
    },
};
