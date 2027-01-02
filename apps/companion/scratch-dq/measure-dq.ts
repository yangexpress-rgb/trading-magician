/**
 * Hourly data-completeness measurement, 2016–2024 (Yong, 2 Jan 2027, 14:51: read-only, data
 * completeness statistics only; no strategies, trades, returns or parameters).
 *
 * For every S&P 500 member, for the days it was a member (point in time), it reads the store's
 * 30-minute regular-session bars (built from the stored minutes) and checks each expected
 * hourly slot: 9:30–10:00 is one part, every later clock hour two (the last hour of a 13:00 early
 * close included). A slot is complete with all its parts, incomplete with some, missing with none.
 * Days inside membership but before the stock's first stored bar, or after its last, are
 * outside its history, not missing. Nothing is written to the store: `ensure` is never called.
 *
 *   node --import tsx measure-dq.ts <storeModule> <outFile.json>
 */
import { writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import {
  currentSymbolFor,
  regularSession,
  spanCovers,
  SP500_PERIODS,
  tradingDays,
  type Bar,
} from '@tm/domain';
import { loadBarStore } from '../src/backtest-store';

const [storeModule, outFile] = process.argv.slice(2);
if (!storeModule || !outFile) throw new Error('usage: measure-dq.ts <storeModule> <out.json>');
const FROM = '2016-01-04';
const TO = '2024-12-31'; // the sealed years are never read
const HALF = 30 * 60_000;
const HOUR = 60 * 60_000;

type State = 'complete' | 'incomplete' | 'missing';
interface Slot {
  day: string;
  start: number;
  parts: number[]; // expected half-hour starts
  label: string; // New York start, e.g. 09:30, 10:00
}

const nyHm = (ms: number) =>
  new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(ms));

const slotCache = new Map<string, Slot[]>();
function slotsOf(day: string): Slot[] {
  const hit = slotCache.get(day);
  if (hit) return hit;
  const s = regularSession(day);
  const out: Slot[] = [];
  if (s) {
    const open = Date.parse(s.open);
    const close = Date.parse(s.close);
    let from = open;
    while (from < close) {
      const to = Math.min(Math.floor(from / HOUR) * HOUR + HOUR, close);
      const parts: number[] = [];
      for (let t = from; t < to; t += HALF) parts.push(t);
      out.push({
        day,
        start: from,
        parts,
        label: nyHm(from) + (s.earlyClose ? ' (early close)' : ''),
      });
      from = to;
    }
  }
  slotCache.set(day, out);
  return out;
}

const WINDOW = 14;
const LOW_BARS = 4;
const years = new Map<string, Record<State, number> & { duplicates: number; outside: number }>();
const bySlot = new Map<string, Record<State, number>>();
const byInstrument: {
  symbol: string;
  slots: number;
  missing: number;
  incomplete: number;
  outsideDays: number;
}[] = [];
const windows = { eligible: 0, defects: [0, 0, 0, 0] as number[], low4Complete: 0 };
const windowsByYear = new Map<string, { eligible: number; defects: number[]; low4: number }>();
const joinEdge = { slots: 0, defects: 0 }; // first 20 sessions of each membership span
const rest = { slots: 0, defects: 0 };
const notHeld: string[] = [];
const errors: { symbol: string; message: string }[] = [];

const year = (y: string) => {
  let r = years.get(y);
  if (!r) years.set(y, (r = { complete: 0, incomplete: 0, missing: 0, duplicates: 0, outside: 0 }));
  return r;
};

// Point-in-time members, by symbol, with their spans clipped to 2016–2024.
const bySymbol = new Map<string, { from: string; to: string | null }[]>();
for (const p of SP500_PERIODS) {
  if (p.from > TO || (p.to !== null && p.to <= FROM)) continue;
  // Priced under the company's ticker now (renames, reused tickers), as back tests read them.
  const priced = currentSymbolFor(p);
  bySymbol.set(priced, [...(bySymbol.get(priced) ?? []), { from: p.from, to: p.to }]);
}

const open = await loadBarStore(storeModule);
const store = await open();
const started = Date.now();
let done = 0;
for (const [symbol, spans] of [...bySymbol].sort(([a], [b]) => a.localeCompare(b))) {
  const days = tradingDays(FROM, TO).filter((d) => spans.some((s) => spanCovers(s, d)));
  if (days.length === 0) continue;
  let bars: Bar[] = [];
  try {
    const series = await store.bars.getBars({
      instrumentId: randomUUID(),
      symbol,
      assetClass: 'stock',
      interval: '30m',
      from: days[0] as string,
      to: days.at(-1) as string,
      adjustment: 'split_and_dividend',
      session: 'regular',
    });
    bars = series.bars;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (/not (held|in the store)|does not hold/i.test(message)) notHeld.push(symbol);
    else errors.push({ symbol, message: message.slice(0, 200) });
    continue;
  }
  const count = new Map<number, number>();
  for (const b of bars) {
    const t = Date.parse(b.start);
    count.set(t, (count.get(t) ?? 0) + 1);
  }
  const first = bars[0] ? bars[0].start.slice(0, 10) : undefined;
  const last = bars.at(-1)?.start.slice(0, 10);
  const inst = { symbol, slots: 0, missing: 0, incomplete: 0, outsideDays: 0 };
  // Each span's run of consecutive slots: windows never reach across a gap in membership.
  const spanStarts = new Set(
    days.filter((d, i) => i === 0 || !spans.some((s) => spanCovers(s, days[i - 1] as string))),
  );
  let run: State[] = [];
  let sessionInSpan = 0;
  for (const day of days) {
    if (spanStarts.has(day)) {
      run = [];
      sessionInSpan = 0;
    }
    sessionInSpan += 1;
    if (!first || day < first || (last && day > last)) {
      inst.outsideDays += 1;
      year(day.slice(0, 4)).outside += 1;
      run = [];
      continue;
    }
    for (const slot of slotsOf(day)) {
      const have = slot.parts.filter((t) => (count.get(t) ?? 0) > 0).length;
      const dup = slot.parts.some((t) => (count.get(t) ?? 0) > 1);
      const state: State =
        have === slot.parts.length ? 'complete' : have === 0 ? 'missing' : 'incomplete';
      const y = year(day.slice(0, 4));
      y[state] += 1;
      if (dup) y.duplicates += 1;
      const bs = bySlot.get(slot.label) ?? { complete: 0, incomplete: 0, missing: 0 };
      bs[state] += 1;
      bySlot.set(slot.label, bs);
      inst.slots += 1;
      if (state === 'missing') inst.missing += 1;
      if (state === 'incomplete') inst.incomplete += 1;
      const edge = sessionInSpan <= 20 ? joinEdge : rest;
      edge.slots += 1;
      if (state !== 'complete') edge.defects += 1;
      run.push(state);
      // An eligible window: one ending at a complete slot (a bar that could confirm a signal),
      // with 14 expected slots of membership and stored history behind it.
      if (state === 'complete' && run.length >= WINDOW) {
        windows.eligible += 1;
        const w = run.slice(-WINDOW);
        const defects = w.filter((s) => s !== 'complete').length;
        windows.defects[Math.min(defects, 3)] = (windows.defects[Math.min(defects, 3)] ?? 0) + 1;
        const low4 = run.slice(-LOW_BARS).every((s) => s === 'complete');
        if (low4) windows.low4Complete += 1;
        const wy = windowsByYear.get(day.slice(0, 4)) ?? {
          eligible: 0,
          defects: [0, 0, 0, 0],
          low4: 0,
        };
        wy.eligible += 1;
        wy.defects[Math.min(defects, 3)] = (wy.defects[Math.min(defects, 3)] ?? 0) + 1;
        if (low4) wy.low4 += 1;
        windowsByYear.set(day.slice(0, 4), wy);
      }
      if (run.length > WINDOW) run.shift();
    }
  }
  byInstrument.push(inst);
  done += 1;
  if (done % 50 === 0)
    console.error(
      `${done}/${bySymbol.size} symbols, ${Math.round((Date.now() - started) / 1000)} s`,
    );
}
await store.close().catch(() => undefined);

const pct = (n: number, d: number) => (d === 0 ? 0 : Math.round((n / d) * 1e6) / 1e4);
const e = windows.eligible;
const d = windows.defects;
const rate = (i: (typeof byInstrument)[number]) =>
  (i.missing + i.incomplete) / Math.max(i.slots, 1);
const sorted = [...byInstrument].sort((a, b) => rate(b) - rate(a));
const out = {
  measured: new Date().toISOString(),
  range: [FROM, TO],
  store: await (async () => {
    try {
      const again = await (await loadBarStore(storeModule))();
      const v = await again.version();
      await again.close();
      return v;
    } catch {
      return null;
    }
  })(),
  symbols: bySymbol.size,
  measuredSymbols: byInstrument.length,
  notHeld,
  errors,
  byYear: Object.fromEntries([...years].sort()),
  bySlot: Object.fromEntries([...bySlot].sort()),
  windows: {
    eligible: e,
    defects0: pct(d[0] ?? 0, e),
    defects1: pct(d[1] ?? 0, e),
    defects2: pct(d[2] ?? 0, e),
    defects3plus: pct(d[3] ?? 0, e),
    coverage14of14: pct(d[0] ?? 0, e),
    coverage13of14: pct((d[0] ?? 0) + (d[1] ?? 0), e),
    coverage12of14: pct((d[0] ?? 0) + (d[1] ?? 0) + (d[2] ?? 0), e),
    low4Consecutive: pct(windows.low4Complete, e),
  },
  windowsByYear: Object.fromEntries(
    [...windowsByYear].sort().map(([y, w]) => [
      y,
      {
        eligible: w.eligible,
        coverage14of14: pct(w.defects[0] ?? 0, w.eligible),
        coverage13of14: pct((w.defects[0] ?? 0) + (w.defects[1] ?? 0), w.eligible),
        coverage12of14: pct(
          (w.defects[0] ?? 0) + (w.defects[1] ?? 0) + (w.defects[2] ?? 0),
          w.eligible,
        ),
        low4Consecutive: pct(w.low4, w.eligible),
      },
    ]),
  ),
  membershipEdge: {
    first20Sessions: { ...joinEdge, pct: pct(joinEdge.defects, joinEdge.slots) },
    later: { ...rest, pct: pct(rest.defects, rest.slots) },
  },
  instruments: {
    histogram: {
      none: byInstrument.filter((i) => rate(i) === 0).length,
      under0_1pct: byInstrument.filter((i) => rate(i) > 0 && rate(i) < 0.001).length,
      under1pct: byInstrument.filter((i) => rate(i) >= 0.001 && rate(i) < 0.01).length,
      under5pct: byInstrument.filter((i) => rate(i) >= 0.01 && rate(i) < 0.05).length,
      atLeast5pct: byInstrument.filter((i) => rate(i) >= 0.05).length,
    },
    over1pct: byInstrument.filter((i) => rate(i) > 0.01).length,
    over5pct: byInstrument.filter((i) => rate(i) > 0.05).length,
    worst25: sorted
      .slice(0, 25)
      .map((i) => ({ ...i, defectPct: pct(i.missing + i.incomplete, i.slots) })),
    median: pct(
      (() => {
        const r = byInstrument.map(rate).sort((a, b) => a - b);
        return r[Math.floor(r.length / 2)] ?? 0;
      })(),
      1,
    ),
  },
  seconds: Math.round((Date.now() - started) / 1000),
};
writeFileSync(outFile, JSON.stringify(out, null, 2));
console.log(
  JSON.stringify({ ok: true, outFile, seconds: out.seconds, symbols: out.measuredSymbols }),
);
process.exit(0);
