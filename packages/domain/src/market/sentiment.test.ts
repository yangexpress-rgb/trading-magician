import { describe, expect, it } from 'vitest';
import { findIndexListing, indexListingBySymbol, isPlatformIndex } from './indices';
import {
  finalDays,
  fngAlignmentProblems,
  fngBars,
  fngFreshEnough,
  fngFreshness,
  fngKnownAt,
  fngPublishInstant,
  fngRatingOf,
  FngShapeError,
  isFngStale,
  latestExpectedFngDay,
  parseFng,
  FNG_COMPONENT_KEYS,
} from './sentiment';

const DAY = 86_400_000;
const mid = (date: string) => Date.parse(`${date}T00:00:00Z`);

/** A payload shaped like the spike's (2026-12-01, 10:40 New York). */
function payload(over: Record<string, unknown> = {}) {
  const days: [string, number][] = [
    ['2026-11-23', 14.8805860805861],
    ['2026-11-24', 10.9613019891501],
    ['2026-11-25', 20.9142857142857],
    // Thanksgiving: CNN lists it, the NYSE was closed.
    ['2026-11-26', 21.3428571428571],
    ['2026-11-27', 29.4571428571429],
    ['2026-11-30', 30.0285714285714],
    // Today's moving value.
    ['2026-12-01', 34.5142857142857],
  ];
  // Pad to a year of trading-day-like points so the history is not "thin".
  const pad: { x: number; y: number; rating: string }[] = [];
  for (let t = mid('2025-12-01'); t < mid('2026-11-23'); t += DAY) {
    const dow = new Date(t).getUTCDay();
    if (dow === 0 || dow === 6) continue;
    pad.push({ x: t, y: t === mid('2025-12-01') ? 22.085714285714285 : 40, rating: 'fear' });
  }
  const data = [
    ...pad,
    ...days.map(([d, y]) => ({ x: mid(d), y, rating: fngRatingOf(y) })),
    { x: Date.parse('2026-12-01T15:40:18Z'), y: 34.5142857142857, rating: 'fear' },
  ];
  const body: Record<string, unknown> = {
    fear_and_greed: {
      score: 34.5142857142857,
      rating: 'fear',
      timestamp: '2026-12-01T15:40:18+00:00',
      previous_close: 29.0857142857143,
      previous_1_week: 10.9613019891501,
      previous_1_month: 40,
      previous_1_year: 22.085714285714285,
    },
    fear_and_greed_historical: { timestamp: 1796139618000, score: 34.51, rating: 'fear', data },
  };
  for (const k of FNG_COMPONENT_KEYS)
    body[k] = { timestamp: 1796139030000, score: 11.8, rating: 'extreme fear', data: [] };
  return { ...body, ...over };
}

const NOW = new Date('2026-12-01T15:40:30Z'); // 10:40 New York

describe('FNG listing and search (N498)', () => {
  it('is an indicator-only platform index with an age limit, found by "fear"', () => {
    const l = indexListingBySymbol('FNG');
    expect(l).toMatchObject({
      provider: 'cnn',
      venue: 'CNN',
      platform: true,
      maxAgeTradingDays: 3,
    });
    expect(l?.terms.reviewed).toBe(false);
    expect(findIndexListing('fear')?.symbol).toBe('FNG');
    expect(findIndexListing('Fear & Greed')?.symbol).toBe('FNG');
    expect(findIndexListing('greed')?.symbol).toBe('FNG');
    expect(findIndexListing('fng')?.symbol).toBe('FNG');
    // The VIX still finds itself, and nothing else finds FNG.
    expect(findIndexListing('volatility')?.symbol).toBe('VIX');
    expect(findIndexListing('CNN')).toBeUndefined();
    expect(isPlatformIndex('index', 'FNG')).toBe(true);
    expect(isPlatformIndex('index', 'VIX')).toBe(false);
    expect(isPlatformIndex('stock', 'FNG')).toBe(false);
  });
});

describe('parseFng (spike findings)', () => {
  it('keys days by the UTC date of x, drops NYSE holidays and the live last point', () => {
    const p = parseFng(payload(), NOW);
    expect(p.droppedDates).toContain('2026-11-26');
    expect(p.days.some((d) => d.date === '2026-11-26')).toBe(false);
    const last = p.days.slice(-3);
    expect(last.map((d) => d.date)).toEqual(['2026-11-27', '2026-11-30', '2026-12-01']);
    expect(p.days.find((d) => d.date === '2026-11-30')?.score).toBe(30.0285714285714);
    expect(p.reading.components.junk_bond_demand?.score).toBe(11.8);
    expect(Object.keys(p.reading.components)).toHaveLength(9);
  });

  it('stores only final days: today waits for 18:00 New York', () => {
    const p = parseFng(payload(), NOW);
    expect(finalDays(p.days, NOW).at(-1)?.date).toBe('2026-11-30');
    const evening = new Date(fngPublishInstant('2026-12-01'));
    expect(finalDays(p.days, evening).at(-1)?.date).toBe('2026-12-01');
  });

  it('aligns week, month and year comparisons with listed days, not previous_close', () => {
    const p = parseFng(payload(), NOW);
    expect(fngAlignmentProblems(p)).toEqual([]);
    expect(p.days.some((d) => d.score === p.reading.previousClose)).toBe(false);
  });

  it('accepts a score of 0 and refuses anything outside 0 to 100', () => {
    const zero = payload();
    (zero.fear_and_greed as Record<string, unknown>).previous_1_week = 0;
    expect(parseFng(zero, NOW).reading.previous1Week).toBe(0);
    const bad = payload();
    (bad.fear_and_greed as Record<string, unknown>).score = 101;
    expect(() => parseFng(bad, NOW)).toThrow(FngShapeError);
  });

  it('refuses the whole payload when its shape changes', () => {
    expect(() => parseFng({}, NOW)).toThrow(/fear_and_greed is missing/);
    expect(() => parseFng(payload({ junk_bond_demand: undefined }), NOW)).toThrow(
      /junk_bond_demand is missing/,
    );
    expect(() => parseFng(payload({ fear_and_greed_historical: { data: 'nope' } }), NOW)).toThrow(
      /historical/,
    );
    const thin = payload();
    (thin.fear_and_greed_historical as { data: unknown[] }).data = [
      { x: mid('2026-11-30'), y: 30 },
      { x: mid('2026-12-01'), y: 31 },
      { x: NOW.getTime(), y: 31 },
    ];
    expect(() => parseFng(thin, NOW)).toThrow(/too few/);
    const odd = payload();
    const data = (odd.fear_and_greed_historical as { data: { x: number }[] }).data;
    (data[3] as { x: number }).x += 3_600_000;
    expect(() => parseFng(odd, NOW)).toThrow(/midnight UTC/);
  });

  it('rates by the standard bands when CNN gives no word', () => {
    expect([0, 24.9, 25, 44.9, 45, 55, 55.1, 74.9, 75, 100].map(fngRatingOf)).toEqual([
      'extreme fear',
      'extreme fear',
      'fear',
      'fear',
      'neutral',
      'neutral',
      'greed',
      'greed',
      'extreme greed',
      'extreme greed',
    ]);
  });
});

describe('publication time and bars (brief v0.2 §3)', () => {
  it('publishes at 18:00 New York, in winter and summer', () => {
    expect(fngPublishInstant('2026-12-01')).toBe('2026-12-01T23:00:00.000Z');
    expect(fngPublishInstant('2026-07-01')).toBe('2026-07-01T22:00:00.000Z');
  });

  it('a backfilled day is known at its publication time; a late poll at its fetch time', () => {
    expect(fngKnownAt('2026-11-30', new Date('2026-12-01T16:00:00Z'), true)).toBe(
      '2026-11-30T23:00:00.000Z',
    );
    // The 08:00 retry after a failed evening poll.
    expect(fngKnownAt('2026-11-30', new Date('2026-12-01T13:00:05Z'), false)).toBe(
      '2026-12-01T13:00:05.000Z',
    );
    // An evening poll a few seconds after 18:00.
    expect(fngKnownAt('2026-11-30', new Date('2026-11-30T23:00:04Z'), false)).toBe(
      '2026-11-30T23:00:04.000Z',
    );
  });

  it('bars span the session for charts but end when the value became known', () => {
    const days = [
      { date: '2026-11-27', score: '29.4571', rating: 'fear', knownAt: '2026-11-27T23:00:00.000Z' },
      { date: '2026-11-30', score: '30.0286', rating: 'fear', knownAt: '2026-11-30T23:00:00.000Z' },
    ];
    const bars = fngBars(days, '2026-11-01', '2026-12-31', new Date('2026-11-30T21:00:00Z'));
    // At 16:00 New York on Nov 30, only Nov 27 is known.
    expect(bars.map((b) => b.close.toString())).toEqual(['29.4571']);
    expect(bars[0]?.start).toBe('2026-11-27T14:30:00.000Z');
    expect(bars[0]?.end).toBe('2026-11-27T23:00:00.000Z');
    expect(bars[0]?.high.toString()).toBe('29.4571');
    const later = fngBars(days, '2026-11-01', '2026-12-31', new Date('2026-11-30T23:00:00Z'));
    expect(later).toHaveLength(2);
  });
});

describe('staleness and age (brief v0.2 §5, §6)', () => {
  it('expects the previous trading day before 18:00 and today after it', () => {
    expect(latestExpectedFngDay(new Date('2026-12-01T15:00:00Z'))).toBe('2026-11-30');
    expect(latestExpectedFngDay(new Date('2026-12-01T23:30:00Z'))).toBe('2026-12-01');
    // Monday morning expects Friday; the Friday after Thanksgiving counts.
    expect(latestExpectedFngDay(new Date('2026-11-30T14:00:00Z'))).toBe('2026-11-27');
    // Thanksgiving evening expects Wednesday.
    expect(latestExpectedFngDay(new Date('2026-11-26T23:30:00Z'))).toBe('2026-11-25');
  });

  it('is not stale before 18:00 with the previous day in; stale once a day is missed', () => {
    expect(isFngStale('2026-11-30', new Date('2026-12-01T22:59:00Z'))).toBe(false);
    expect(isFngStale('2026-11-30', new Date('2026-12-01T23:01:00Z'))).toBe(true);
    expect(isFngStale('2026-11-27', new Date('2026-12-01T15:00:00Z'))).toBe(true);
    expect(isFngStale(undefined, NOW)).toBe(true);
  });

  it('reads a value up to 3 trading days old, not 4', () => {
    expect(fngFreshEnough('2026-11-25', '2026-11-27')).toBe(true); // 1 (Thanksgiving skipped)
    expect(fngFreshEnough('2026-11-24', '2026-11-30')).toBe(true); // 3
    expect(fngFreshEnough('2026-11-23', '2026-11-30')).toBe(false); // 4
  });
});

describe('freshness on the Sentiment tab (mood chart brief v0.2 §4, N505)', () => {
  it('is current until the evening poll is due, with a grace for its lag', () => {
    // Wed Dec 2: publication 18:00 New York = 23:00Z.
    expect(fngFreshness('2026-12-01', new Date('2026-12-02T22:59:00Z'))).toBe('current');
    expect(fngFreshness('2026-12-01', new Date('2026-12-02T23:01:00Z'))).toBe('current');
    expect(fngFreshness('2026-12-02', new Date('2026-12-02T23:01:00Z'))).toBe('current');
  });

  it('is behind once a day is missed, and too old past 3 trading days', () => {
    expect(fngFreshness('2026-12-01', new Date('2026-12-02T23:20:00Z'))).toBe('behind');
    // Fri Dec 4 is 3 trading days after Tue Dec 1: still usable.
    expect(fngFreshness('2026-12-01', new Date('2026-12-04T15:00:00Z'))).toBe('behind');
    // Mon Dec 7 is 4.
    expect(fngFreshness('2026-12-01', new Date('2026-12-07T15:00:00Z'))).toBe('too_old');
    // Thanksgiving is not a trading day: Wed Nov 25 is current on the holiday evening.
    expect(fngFreshness('2026-11-25', new Date('2026-11-26T23:30:00Z'))).toBe('current');
    expect(fngFreshness(undefined, new Date('2026-12-02T15:00:00Z'))).toBe('none');
  });
});
