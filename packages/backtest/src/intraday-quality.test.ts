import { regularSession, tradingDays, type Bar, type BarInterval } from '@tm/domain';
import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { seriesKey } from './data';
import {
  expectedSlots,
  intradayQuality,
  seriesIssues,
  type IntradaySeries,
} from './intraday-quality';
import { dataQuality } from './provenance';
import type { BacktestTrade } from './results';

/** N999 (ADR 0260): intraday bars checked against the exchange calendar, report only. */

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
const iso = (ms: number) => new Date(ms).toISOString();
const v = new Decimal(10);
const bar = (start: number, end: number, volume = 100): Bar => ({
  start: iso(start),
  end: iso(end),
  open: v,
  high: v,
  low: v,
  close: v,
  volume: new Decimal(volume),
});
/** Every bar the calendar expects, for these days. */
const fullDays = (days: string[], interval: BarInterval = '1h'): Bar[] =>
  days.flatMap((d) => expectedSlots(d, interval).map(([a, z]) => bar(a, z)));
const series = (bars: Bar[], symbol = 'AAA', instrumentId = A): IntradaySeries => ({
  symbol,
  instrumentId,
  bars,
});
const at = (day: string, hhmm: string, summer: boolean) =>
  Date.parse(`${day}T${hhmm}:00${summer ? '-04:00' : '-05:00'}`);

describe('expected bars from the calendar', () => {
  it('cuts clock hours: 9:30-10:00 first, then on the hour, 7 a day', () => {
    const slots = expectedSlots('2025-03-07', '1h');
    expect(slots).toHaveLength(7);
    expect(iso(slots[0]![0])).toBe('2025-03-07T14:30:00.000Z');
    expect(iso(slots[0]![1])).toBe('2025-03-07T15:00:00.000Z');
    expect(iso(slots[6]![0])).toBe('2025-03-07T20:00:00.000Z');
    expect(iso(slots[6]![1])).toBe('2025-03-07T21:00:00.000Z');
  });
  it('moves the UTC hour, never the count, across both daylight saving changes', () => {
    // Spring forward on Sunday 2025-03-09; fall back on Sunday 2025-11-02.
    expect(iso(expectedSlots('2025-03-10', '1h')[0]![0])).toBe('2025-03-10T13:30:00.000Z');
    expect(expectedSlots('2025-03-10', '1h')).toHaveLength(7);
    expect(iso(expectedSlots('2025-10-31', '1h')[0]![0])).toBe('2025-10-31T13:30:00.000Z');
    expect(iso(expectedSlots('2025-11-03', '1h')[0]![0])).toBe('2025-11-03T14:30:00.000Z');
    expect(expectedSlots('2025-11-03', '1h')).toHaveLength(7);
  });
  it('holds 4 hourly bars on a 13:00 close, the last one 12:00-13:00', () => {
    // The day after Thanksgiving 2025.
    const slots = expectedSlots('2025-11-28', '1h');
    expect(slots).toHaveLength(4);
    expect(iso(slots[3]![0])).toBe('2025-11-28T17:00:00.000Z');
    expect(iso(slots[3]![1])).toBe('2025-11-28T18:00:00.000Z');
  });
  it('knows the other bar sizes and closed days', () => {
    expect(expectedSlots('2025-03-07', '5m')).toHaveLength(78);
    expect(expectedSlots('2025-11-28', '5m')).toHaveLength(42);
    expect(expectedSlots('2025-03-07', '30m')).toHaveLength(13);
    expect(expectedSlots('2025-03-07', '4h')).toHaveLength(2);
    expect(expectedSlots('2025-11-28', '4h')).toHaveLength(1);
    expect(expectedSlots('2025-11-27', '1h')).toEqual([]); // Thanksgiving
    expect(expectedSlots('2025-03-08', '1h')).toEqual([]); // Saturday
    expect(expectedSlots('2025-03-07', '1d')).toEqual([]);
  });
});

describe('findings in one series', () => {
  it('finds nothing in complete bars across a DST change and a 13:00 close', () => {
    const spring = tradingDays('2025-03-05', '2025-03-12');
    const fall = tradingDays('2025-10-29', '2025-12-02');
    const q = intradayQuality(
      '1h',
      [series(fullDays(spring)), series(fullDays(fall), 'BBB', B)],
      '2025-12-02',
    );
    expect(Object.values(q.counts).every((n) => n === 0)).toBe(true);
    expect(q.earlyCloses).toEqual({ sessions: 1, days: ['2025-11-28'] });
    expect(q.dstChanges).toEqual(['2025-03-10', '2025-11-03']);
    expect(q.sessionsChecked).toBe(spring.length + fall.length);
    expect(q.expectedBars).toBe((spring.length + fall.length) * 7 - 3);
    expect(q.alignment).toMatch(/clock hours/);
  });
  it('tells a missing midday bar from a missing session', () => {
    const days = tradingDays('2025-03-03', '2025-03-07');
    const noon = at('2025-03-04', '12:00', false);
    const bars = fullDays(days).filter(
      (b) => Date.parse(b.start) !== noon && !b.start.startsWith('2025-03-05'),
    );
    const { issues } = seriesIssues(series(bars), '1h', '2025-03-07');
    expect(issues).toEqual([
      {
        symbol: 'AAA',
        kind: 'missing_bar',
        at: iso(noon),
        day: '2025-03-04',
        from: iso(noon),
        until: iso(noon + 3_600_000),
      },
      {
        symbol: 'AAA',
        kind: 'missing_session',
        at: regularSession('2025-03-05')!.open,
        day: '2025-03-05',
        from: regularSession('2025-03-05')!.open,
        until: regularSession('2025-03-05')!.close,
      },
    ]);
  });
  it('names duplicates, stale, incomplete and unexpected bars', () => {
    const day = '2025-11-28'; // 13:00 close
    const slots = expectedSlots(day, '1h');
    const ten = slots[1]!;
    const bars: Bar[] = [
      bar(slots[0]![0], slots[0]![1]),
      bar(slots[0]![0], slots[0]![1]), // duplicate
      bar(ten[0], ten[0] + 30 * 60_000), // 10:00-10:30 only: incomplete
      bar(slots[2]![0], slots[2]![1], 0), // no volume: stale
      bar(slots[3]![0], slots[3]![1]),
      bar(at(day, '13:00', false), at(day, '14:00', false)), // past the 13:00 close
      bar(at('2025-11-27', '10:00', false), at('2025-11-27', '11:00', false)), // a holiday
    ].sort((x, y) => (x.start < y.start ? -1 : 1));
    const { issues } = seriesIssues(series(bars), '1h', day);
    const kinds = issues.map((i) => `${i.kind}@${i.at.slice(11, 16)}@${i.day}`);
    expect(kinds).toEqual([
      'unexpected@15:00@2025-11-27',
      'duplicate@14:30@2025-11-28',
      'incomplete@15:00@2025-11-28',
      'stale@16:00@2025-11-28',
      'unexpected@18:00@2025-11-28',
    ]);
  });
  it('counts a bar that spans two slots, or starts before the open, as unexpected', () => {
    const day = '2025-03-07';
    const bars = [
      bar(at(day, '09:00', false), at(day, '10:00', false)), // Alpaca's own 9:00 hour
      ...fullDays([day]).slice(1, 3),
      bar(at(day, '11:30', false), at(day, '12:30', false)), // 9:30-aligned hour
      ...fullDays([day]).slice(4),
    ];
    const { issues } = seriesIssues(series(bars), '1h', day);
    expect(issues.map((i) => i.kind)).toEqual([
      'unexpected',
      'missing_bar', // 9:30-10:00
      'unexpected',
      'missing_bar', // 12:00-13:00
    ]);
  });
  it('checks only from the first bar to the last bar or the run end, whichever is earlier', () => {
    const bars = fullDays(tradingDays('2025-03-05', '2025-03-06'));
    expect(seriesIssues(series(bars), '1h', '2025-03-14').issues).toEqual([]);
    const { sessions } = seriesIssues(
      series(fullDays(tradingDays('2025-03-03', '2025-03-14'))),
      '1h',
      '2025-03-07',
    );
    expect(sessions).toEqual(tradingDays('2025-03-03', '2025-03-07'));
  });
});

describe('positions held across a finding', () => {
  const trade = (
    cycle: number,
    entryTime: string | null,
    exitTime: string | null,
    status: BacktestTrade['status'] = 'closed',
    instrumentId = A,
  ): BacktestTrade => ({
    cycle,
    status,
    entryTime,
    exitTime,
    legs: [
      {
        legId: 'l',
        legLabel: 'Buy',
        phase: 'entry',
        instrumentId,
        symbol: instrumentId === A ? 'AAA' : 'BBB',
        side: 'buy',
        quantity: '10',
        averagePrice: '10',
      },
    ],
    grossPnl: '0',
    costs: '0',
    netPnl: '0',
    returnPct: null,
  });
  it('lists trades on the same stock whose holding overlaps a finding', () => {
    const days = tradingDays('2025-03-03', '2025-03-14');
    const noon = at('2025-03-11', '12:00', true);
    const bars = fullDays(days).filter((b) => Date.parse(b.start) !== noon);
    const q = intradayQuality(
      '1h',
      [series(bars), series(fullDays(days), 'BBB', B)],
      '2025-03-14',
      [
        trade(1, '2025-03-10T14:00:00.000Z', '2025-03-12T15:00:00.000Z'), // held over it
        trade(2, '2025-03-03T15:00:00.000Z', '2025-03-05T15:00:00.000Z'), // before it
        trade(3, '2025-03-11T16:30:00.000Z', '2025-03-11T17:30:00.000Z', 'closed', B), // other stock
        trade(4, '2025-03-13T14:00:00.000Z', null, 'open'), // after it
        trade(5, '2025-03-11T16:10:00.000Z', null, 'open'), // open: held to the run's end
        trade(6, null, null, 'aborted'),
        trade(7, '2025-03-11T16:30:00.000Z', '2025-03-11T16:40:00.000Z'), // inside the missing hour
      ],
    );
    expect(q.counts.missing_bar).toBe(1);
    expect(q.affectedTradeCount).toBe(3);
    expect(q.affectedTrades.map((t) => t.cycle)).toEqual([1, 5, 7]);
    expect(q.affectedTrades[0]).toEqual({
      cycle: 1,
      symbol: 'AAA',
      entryTime: '2025-03-10T14:00:00.000Z',
      exitTime: '2025-03-12T15:00:00.000Z',
      issues: 1,
      kinds: ['missing_bar'],
      first: iso(noon),
    });
    expect(q.bySymbol).toEqual([
      {
        symbol: 'AAA',
        first: iso(noon),
        missing_bar: 1,
        missing_session: 0,
        incomplete: 0,
        duplicate: 0,
        stale: 0,
        unexpected: 0,
      },
    ]);
  });
  describe('an incomplete bar covers its whole expected slot', () => {
    // 2025-03-11, 11:00-12:00 New York (15:00-16:00 UTC): only one half arrived.
    const day = '2025-03-11';
    const days = tradingDays('2025-03-10', '2025-03-12');
    const a = at(day, '11:00', true);
    const half = a + 30 * 60_000;
    const z = a + 60 * 60_000;
    const withHour = (replacement: Bar) =>
      fullDays(days).map((b) => (Date.parse(b.start) === a ? replacement : b));
    const run = (bars: Bar[], trades: BacktestTrade[]) =>
      intradayQuality('1h', [series(bars)], '2025-03-12', trades);
    const around = [
      trade(1, iso(a - 3_600_000), iso(a + 10 * 60_000)), // left in the first half
      trade(2, iso(half + 10 * 60_000), iso(z + 3_600_000)), // came in during the second half
      trade(3, iso(a - 3_600_000), iso(a)), // left just as the slot opened
      trade(4, iso(z), iso(z + 3_600_000)), // came in just as the slot closed
    ];
    it('missing the first half: slot bounds kept, the bar as received kept apart', () => {
      const q = run(withHour(bar(half, z)), around);
      const [issue] = q.examples;
      expect(issue).toEqual({
        symbol: 'AAA',
        kind: 'incomplete',
        at: iso(half),
        day,
        from: iso(a),
        until: iso(z),
        observed: { start: iso(half), end: iso(z) },
      });
      // Cycle 1 left before the received half began but inside the slot.
      expect(q.affectedTrades.map((t) => t.cycle)).toEqual([1, 2]);
    });
    it('missing the second half: a position that came in after the received half', () => {
      const q = run(withHour(bar(a, half)), around);
      expect(q.examples[0]).toMatchObject({
        kind: 'incomplete',
        at: iso(a),
        from: iso(a),
        until: iso(z),
        observed: { start: iso(a), end: iso(half) },
      });
      expect(q.affectedTrades.map((t) => t.cycle)).toEqual([1, 2]);
    });
    it('leaves positions that end at the slot start or begin at its end', () => {
      for (const b of [bar(half, z), bar(a, half)]) {
        const q = run(withHour(b), [around[2]!, around[3]!]);
        expect(q.counts.incomplete).toBe(1);
        expect(q.affectedTradeCount).toBe(0);
      }
    });
  });
  it('counts a whole-slot joined bar that lacks a part as incomplete (N1002)', () => {
    const day = '2025-03-11';
    const days = tradingDays('2025-03-10', '2025-03-12');
    const a = at(day, '11:00', true);
    const bars = fullDays(days).map((b) =>
      Date.parse(b.start) === a ? { ...b, partsMissing: 1 } : b,
    );
    const q = intradayQuality('1h', [series(bars)], '2025-03-12', [
      trade(1, iso(a + 40 * 60_000), iso(a + 90 * 60_000)),
    ]);
    expect(q.counts.incomplete).toBe(1);
    expect(q.examples[0]).toMatchObject({
      kind: 'incomplete',
      at: iso(a),
      from: iso(a),
      until: iso(a + 3_600_000),
      observed: { start: iso(a), end: iso(a + 3_600_000), partsMissing: 1 },
    });
    expect(q.affectedTrades.map((t) => t.cycle)).toEqual([1]);
  });
  it('keeps the report bounded on a large group', () => {
    const days = tradingDays('2025-03-03', '2025-03-07');
    const many = Array.from({ length: 80 }, (_, i) =>
      series(
        fullDays(days).filter((_, j) => j !== 3),
        `S${String(i).padStart(2, '0')}`,
        `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      ),
    );
    const q = intradayQuality('1h', many, '2025-03-07');
    expect(q.counts.missing_bar).toBe(80);
    expect(q.bySymbol).toHaveLength(50);
    expect(q.moreSymbols).toBe(30);
    expect(q.examples.length).toBeLessThanOrEqual(100);
  });
});

describe('dataQuality with intraday series', () => {
  const spec = (interval: BarInterval, instrumentId = A) => ({
    instrumentId,
    interval,
    adjustment: 'split_and_dividend' as const,
    session: 'regular' as const,
  });
  it('adds one entry per intraday bar size and leaves daily-only runs as they were', () => {
    const days = tradingDays('2025-03-03', '2025-03-07');
    const hourly = fullDays(days).filter((_, j) => j !== 10);
    const daily: Bar[] = days.map((d) => {
      const s = regularSession(d)!;
      return bar(Date.parse(s.open), Date.parse(s.close));
    });
    const plans = [
      { spec: spec('1h'), from: '2025-03-03', to: '2025-03-07' },
      { spec: spec('1h'), from: '2025-03-03', to: '2025-03-07', bars: 20 }, // same series twice
      { spec: spec('1d'), from: '2025-03-03', to: '2025-03-07' },
    ];
    const q = dataQuality(
      {
        series: new Map([
          [seriesKey(spec('1h')), hourly],
          [seriesKey(spec('1d')), daily],
        ]),
      },
      plans,
      () => 'AAA',
      '2025-03-07',
    );
    expect(q.seriesChecked).toBe(1);
    expect(q.intraday).toHaveLength(1);
    expect(q.intraday![0]!.interval).toBe('1h');
    expect(q.intraday![0]!.seriesChecked).toBe(1);
    expect(q.intraday![0]!.counts.missing_bar).toBe(1);
    const dailyOnly = dataQuality(
      { series: new Map([[seriesKey(spec('1d')), daily]]) },
      [plans[2]!],
      () => 'AAA',
      '2025-03-07',
    );
    expect(dailyOnly).toEqual({ dropped: [], gaps: [], staleDays: [], seriesChecked: 1 });
  });
  it('inspects the exact series each plan read, never another session or adjustment', () => {
    const days = tradingDays('2025-03-03', '2025-03-07');
    const clean = fullDays(days);
    const gappy = clean.filter((_, j) => j !== 10 && j !== 20);
    const early = [
      bar(at('2025-03-04', '08:00', false), at('2025-03-04', '09:00', false)),
      ...clean,
    ];
    const s = (
      adjustment: 'split_and_dividend' | 'split_only' | 'none',
      session: 'regular' | 'extended',
    ) => ({
      instrumentId: A,
      interval: '1h' as const,
      adjustment,
      session,
    });
    // Same stock and bar size three times, the wrong ones first in the map.
    const series = new Map([
      [seriesKey(s('split_and_dividend', 'extended')), early],
      [seriesKey(s('none', 'regular')), gappy],
      [seriesKey(s('split_and_dividend', 'regular')), clean],
    ]);
    const run = (specs: ReturnType<typeof s>[]) =>
      dataQuality(
        { series },
        specs.map((spec) => ({ spec, from: '2025-03-03', to: '2025-03-07' })),
        () => 'AAA',
        '2025-03-07',
      ).intraday;
    const adjusted = run([s('split_and_dividend', 'regular')])!;
    expect(adjusted[0]!.seriesChecked).toBe(1);
    expect(adjusted[0]!.counts).toEqual({
      missing_bar: 0,
      missing_session: 0,
      incomplete: 0,
      duplicate: 0,
      stale: 0,
      unexpected: 0,
    });
    const raw = run([s('none', 'regular')])!;
    expect(raw[0]!.counts.missing_bar).toBe(2);
    expect(raw[0]!.counts.unexpected).toBe(0);
    // An extended-session plan is not checked against regular hours at all.
    expect(run([s('split_and_dividend', 'extended')])).toBeUndefined();
    // Both regular series read by one run are each checked once.
    const both = run([
      s('none', 'regular'),
      s('split_and_dividend', 'regular'),
      s('none', 'regular'),
    ])!;
    expect(both[0]!.seriesChecked).toBe(2);
    expect(both[0]!.counts.missing_bar).toBe(2);
  });
});
