import { describe, expect, it } from 'vitest';
import {
  alignAsOf,
  crossRanks,
  dailyBarProblems,
  labColumns,
  labDataLine,
  labFeatureLine,
  labHostState,
  LabStatusPush,
  LAB_HOST_OFFLINE_AFTER_MS,
  missingSessions,
  rowDifferences,
  sameBasis,
  type LabBarSeries,
  labMlLine,
  type LabMlStore,
  ML_ROW_DROP_ALERT_PCT,
  mlRowDrop,
} from './index';

describe('Pattern Lab feature library (N739)', () => {
  const columns = labColumns();
  it('has unique keys, every ranked and market column resolving to an own feature', () => {
    expect(new Set(columns.map((c) => c.key)).size).toBe(columns.length);
    expect(columns.filter((c) => c.kind === 'rank')).toHaveLength(11);
    expect(columns.filter((c) => c.kind === 'market')).toHaveLength(9);
    expect(columns.length).toBeGreaterThan(80);
  });
  it('names the app measure for most own columns (F4)', () => {
    const own = columns.filter((c) => c.kind === 'own');
    expect(own.filter((c) => c.app).length / own.length).toBeGreaterThan(0.7);
    expect(columns.find((c) => c.key === 'rsi[n=2]')?.app).toEqual({
      metric: 'rsi',
      params: { period: 2, interval: '1d' },
    });
    expect(columns.find((c) => c.key === 'ret[n=252]')?.app).toEqual({
      metric: 'return',
      params: { lookbackMonths: '12', skipMonths: '0' },
    });
  });
});

describe('crossRanks', () => {
  it('ranks 0..1 with ties averaged and NaN kept', () => {
    const r = crossRanks([3, NaN, 1, 3, 2], 2);
    expect(r[2]).toBe(0);
    expect(r[4]).toBeCloseTo(1 / 3);
    expect(r[0]).toBeCloseTo((2 / 3 + 1) / 2);
    expect(r[0]).toBe(r[3]);
    expect(Number.isNaN(r[1]!)).toBe(true);
  });
  it('leaves a day with too few values unranked', () => {
    expect(crossRanks([1, 2, 3], 20).every(Number.isNaN)).toBe(true);
  });
});

describe('alignAsOf', () => {
  it('reads the latest value on or before each day', () => {
    const out = alignAsOf(['2026-01-05', '2026-01-06', '2026-01-07'], {
      days: ['2026-01-02', '2026-01-06'],
      values: Float64Array.from([10, 12]),
    });
    expect([...out]).toEqual([10, 12, 12]);
  });
});

describe('data checks (N741)', () => {
  const series = (days: string[], low = 1): LabBarSeries => {
    const f = (v: number) => Float64Array.from(days.map(() => v));
    return {
      days,
      open: f(2),
      high: f(3),
      low: f(low),
      close: f(2),
      volume: f(100),
      closeRaw: f(2),
      volumeRaw: f(100),
    };
  };
  it('finds weekend, repeated, impossible and future bars', () => {
    const p = dailyBarProblems(
      series(['2026-12-11', '2026-12-12', '2026-12-12', '2026-12-17']),
      '2026-12-16',
    );
    expect(p.offSession).toEqual(['2026-12-12', '2026-12-12']);
    expect(p.disorder).toEqual(['2026-12-12']);
    expect(p.future).toEqual(['2026-12-17']);
    expect(dailyBarProblems(series(['2026-12-11'], 2.5), '2026-12-16').impossible).toEqual([
      '2026-12-11',
    ]);
  });
  it('lists missing sessions inside a span', () => {
    expect(
      missingSessions(
        new Set(['2026-12-14']),
        ['2026-12-14', '2026-12-15', '2026-12-16'],
        '2026-12-14',
        '2026-12-15',
      ),
    ).toEqual(['2026-12-15']);
  });
  it('compares rows and detects a re-based adjusted history', () => {
    expect(rowDifferences([1, NaN, 3], [1, NaN, 3.1])).toEqual([2]);
    expect(sameBasis(new Map([['2026-12-15', 100]]), [{ day: '2026-12-15', close: 100 }])).toBe(
      true,
    );
    expect(sameBasis(new Map([['2026-12-15', 100]]), [{ day: '2026-12-15', close: 99.5 }])).toBe(
      false,
    );
  });
});

describe('status lines (N740)', () => {
  const status: LabStatusPush = LabStatusPush.parse({
    madeAt: '2026-12-17T01:00:00.000Z',
    host: { version: '0.4.0', platform: 'darwin-arm64', dataBytes: 1_000 },
    libraryVersion: 1,
    universe: {
      id: 'sp500',
      label: 'S&P 500',
      from: '2016-01-04',
      periods: 900,
      symbols: 812,
      resolved: 700,
      priced: 690,
      membersLastDay: 503,
      pricedLastDay: 503,
      unpriced: ['ABC'],
    },
    bars: {
      barSize: '1d',
      symbols: 693,
      rows: 1_500_000,
      firstDay: '2016-01-04',
      lastDay: '2026-12-16',
      expectedLastDay: '2026-12-16',
      behind: 0,
      gaps: [{ symbol: 'XYZ', missing: 3, first: '2020-03-02' }],
      pending: 0,
    },
    features: {
      columns: 90,
      families: [],
      rows: 1_500_000,
      firstDay: '2016-01-04',
      lastDay: '2026-12-16',
      pending: 0,
      rankedTo: '2026-12-16',
    },
    market: [{ symbol: 'SPY', lastDay: '2026-12-16' }],
    checks: [{ id: 'truncation', label: 'No look-ahead', passed: true, detail: 'ok', checked: 5 }],
  });
  it('says what the lake covers in one line', () => {
    expect(labDataLine(status)).toBe(
      'S&P 500, point in time: 690 of 812 members since Jan 4, 2016 priced · daily bars to Dec 16, 2026 · 1 member with gaps · all 1 point-in-time checks passed.',
    );
    expect(labFeatureLine(status)).toBe(
      'Feature library v1: 90 features per bar, computed to Dec 16, 2026, ranked across the universe to Dec 16, 2026.',
    );
  });
  it('reads the host offline after 35 minutes without a check-in', () => {
    const now = new Date('2026-12-17T02:00:00Z');
    expect(labHostState(null, now)).toBe('never');
    expect(labHostState(new Date(now.getTime() - 60_000), now)).toBe('online');
    expect(labHostState(new Date(now.getTime() - LAB_HOST_OFFLINE_AFTER_MS), now)).toBe('offline');
  });
});

describe('ML feature store status row (spec §11, N762)', () => {
  it('measures the drop from the day before', () => {
    expect(mlRowDrop({ '2026-12-16': 600, '2026-12-17': 540 })).toEqual({
      last: 540,
      before: 600,
      dropPct: 10,
    });
    expect(mlRowDrop({ '2026-12-17': 540 })).toEqual({ last: 540, before: null, dropPct: null });
    expect(mlRowDrop({})).toEqual({ last: null, before: null, dropPct: null });
    expect(mlRowDrop({ '2026-12-16': 590, '2026-12-17': 600 }).dropPct).toBeCloseTo(-1.69, 2);
  });

  it('says it in one line, naming a drop over the alert level', () => {
    const m: LabMlStore = {
      version: 'ml_v1',
      ok: true,
      ranAt: '2026-12-17T22:00:00.000Z',
      through: '2026-12-17',
      seconds: 85,
      error: null,
      rowsLastDay: 540,
      rowsDayBefore: 600,
      rowDropPct: 10,
      labelsThrough: '2026-12-03',
      carriedDays: ['2026-12-17'],
      rankFailures: [],
      nan: [],
    };
    expect(ML_ROW_DROP_ALERT_PCT).toBe(5);
    expect(labMlLine(m)).toBe(
      'ML feature store ml_v1: files to Dec 17, 2026 · 540 rows that day · 10.00% fewer than the day before · labels to Dec 3, 2026 · market context carried on 1 day.',
    );
    expect(labMlLine({ ...m, rowDropPct: 2 })).not.toMatch(/fewer/);
    expect(labMlLine({ ...m, ok: false })).toMatch(/last build failed/);
  });
});
