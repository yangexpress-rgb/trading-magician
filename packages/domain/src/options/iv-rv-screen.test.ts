import { describe, expect, it } from 'vitest';
import {
  ivRvLimitations,
  ivRvScreenDefaults,
  ivRvScreenSettings,
  pickScreenPut,
  registryVolatility,
  runIvRvScreen,
  type IvRvSymbolInput,
  type ScreenChainRow,
} from './iv-rv-screen';

const settings = ivRvScreenDefaults({});
const day = '2026-12-04';

const put = (expiry: string, strike: number, delta: number | null, bid: number, ask: number) =>
  ({
    expiry,
    strike,
    right: 'put',
    bid,
    ask,
    deltaCalc: delta,
    delta: null,
  }) satisfies ScreenChainRow;

const goodPut = {
  found: true as const,
  expiry: '2026-12-31',
  dte: 27,
  strike: 225,
  delta: -0.31,
  bid: 3.5,
  ask: 4.5,
  spreadPct: 25,
};

const qualifier = (symbol: string, over: Partial<IvRvSymbolInput> = {}): IvRvSymbolInput => ({
  symbol,
  signal: { iv30: 0.3, ivPercentile: 90, ivRvRatio: 1.5, termStructure: 0.9, skew30d: 0.03 },
  ivDays: { recorded: 5, rebuilt: 240 },
  snapshot: true,
  rv20: 0.2,
  rv60: 0.22,
  put: goodPut,
  ...over,
});

describe('IV/RV screen settings', () => {
  it('starts from the brief’s six thresholds and the app’s 30% spread standard', () => {
    expect(settings.thresholds).toEqual({
      minIvPercentile: 70,
      minIvRvRatio: 1.3,
      maxRv20: 0.25,
      maxRv20ToRv60: 1,
      maxTermStructure: 1.1,
      maxPutSpreadPct: 30,
    });
    expect(ivRvScreenDefaults({ OPTIONS_MAX_SPREAD_PCT: '25' }).thresholds.maxPutSpreadPct).toBe(
      25,
    );
    expect(settings.minIvHistoryDays).toBe(120);
    expect(settings.top).toBe(25);
  });

  it('takes overrides from IV_RV_SCREEN and ignores what it does not know', () => {
    const s = ivRvScreenSettings({
      IV_RV_SCREEN: JSON.stringify({
        thresholds: { minIvPercentile: 60, bogus: 1, maxRv20: 'x' },
        put: { maxDte: 50 },
        top: 10,
      }),
    });
    expect(s.thresholds.minIvPercentile).toBe(60);
    expect(s.thresholds.maxRv20).toBe(0.25);
    expect(s.put.maxDte).toBe(50);
    expect(s.top).toBe(10);
    expect(ivRvScreenSettings({ IV_RV_SCREEN: '{not json' })).toEqual(settings);
  });

  it('prints the thresholds in the limitation lines', () => {
    const lines = ivRvLimitations(settings);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('term structure ≤ 1.10');
    expect(lines[0]).toContain('Check the calendar by hand');
    expect(lines[1]).toContain('under 120 days of IV history are unranked');
    expect(lines[2]).toContain('rebuilt from option bars');
  });
});

describe('registryVolatility', () => {
  it('is the sample stdev of daily returns × √252, and null without enough closes', () => {
    const closes = [100, 101, 99, 102, 100];
    const r = [101 / 100 - 1, 99 / 101 - 1, 102 / 99 - 1, 100 / 102 - 1];
    const m = r.reduce((a, b) => a + b) / 4;
    const sd = Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / 3);
    expect(registryVolatility(closes, 4)).toBeCloseTo(sd * Math.sqrt(252), 10);
    expect(registryVolatility(closes, 5)).toBeNull();
  });
});

describe('pickScreenPut', () => {
  it('takes the expiry nearest 30 days in the window and the put nearest Δ−0.30', () => {
    const rows = [
      put('2026-12-19', 100, -0.3, 1, 1.1), // 15 days: outside the window
      put('2026-12-31', 95, -0.22, 0.8, 1),
      put('2026-12-31', 100, -0.33, 2, 2.4),
      put('2026-12-31', 105, -0.45, 3, 3.2), // outside the delta window
      put('2027-01-15', 100, -0.3, 2.2, 2.3), // 42 days: further from 30 than 27
    ];
    const p = pickScreenPut(day, rows, settings.put);
    expect(p).toMatchObject({
      found: true,
      expiry: '2026-12-31',
      dte: 27,
      strike: 100,
      delta: -0.33,
    });
    if (p.found) expect(p.spreadPct).toBeCloseTo((0.4 / 2.2) * 100, 10);
  });

  it('uses the feed delta when the app has none, and needs a two-sided quote', () => {
    const rows: ScreenChainRow[] = [
      { ...put('2026-12-31', 100, null, 2, 2.2), delta: -0.29 },
      { ...put('2026-12-31', 101, -0.3, 0, 2.2) },
    ];
    expect(pickScreenPut(day, rows, settings.put)).toMatchObject({ found: true, strike: 100 });
  });

  it('says why when nothing fits', () => {
    expect(pickScreenPut(day, [put('2026-12-19', 100, -0.3, 1, 1.1)], settings.put)).toEqual({
      found: false,
      reason: 'no expiry 21–45 days out',
    });
    expect(
      pickScreenPut(day, [put('2027-01-15', 70, -0.66, 2.95, 4.4)], settings.put),
    ).toMatchObject({ found: false, expiry: '2027-01-15', dte: 42 });
  });
});

describe('runIvRvScreen', () => {
  it('ranks qualifiers by IV/RV, shows near misses with the failing test, and keeps everyone listed', () => {
    const out = runIvRvScreen(
      day,
      [
        qualifier('AAA', { signal: { ...qualifier('x').signal!, ivRvRatio: 1.4 } }),
        qualifier('BBB'),
        qualifier('CCC', { rv20: 0.3, rv60: 0.35 }), // fails RV20 only
        qualifier('DDD', { put: { found: false, reason: 'no put' } }), // fails tradeable only
        qualifier('EEE', { rv20: 0.3, rv60: 0.2 }), // fails two
        qualifier('FFF', { ivDays: { recorded: 5, rebuilt: 50 } }), // unranked
        qualifier('GGG', { signal: { ...qualifier('x').signal!, iv30: null } }),
        qualifier('HHH', { signal: null }),
        qualifier('III', { signal: null, snapshot: false, put: null }),
      ],
      settings,
    );
    expect(out.universe).toBe(9);
    expect(out.ranked).toBe(5);
    expect(out.qualifierCount).toBe(2);
    expect(out.qualifiers.map((r) => r.symbol)).toEqual(['BBB', 'AAA']);
    expect(out.nearMisses.map((r) => [r.symbol, r.failed])).toEqual([
      ['CCC', ['rv20']],
      ['DDD', ['tradeable']],
    ]);
    expect(out.unranked).toEqual([
      { symbol: 'FFF', ivDays: { recorded: 5, rebuilt: 50 }, iv30: 0.3, ivBasis: null },
    ]);
    expect(out.noReading.map((r) => [r.symbol, r.reason])).toEqual([
      ['GGG', 'chain stored and signal row derived, but IV30 is empty'],
      ['HHH', `chain stored, no signal row derived for ${day}`],
      ['III', `no chain stored for ${day}`],
    ]);
    expect(out.passCounts).toEqual({
      ivPercentile: 5,
      ivRvRatio: 5,
      rv20: 3,
      rv20VsRv60: 4,
      termStructure: 5,
      tradeable: 4,
    });
    expect(out.limitations).toHaveLength(3);
    expect(out.rvDefinition).toContain('√252');
  });

  it('applies each threshold at its edge and fails a missing value', () => {
    const t = settings.thresholds;
    const edge = qualifier('EDGE', {
      signal: { iv30: 0.3, ivPercentile: 70, ivRvRatio: 1.3, termStructure: 1.1, skew30d: null },
      rv20: 0.25,
      rv60: 0.25,
      put: { ...goodPut, spreadPct: t.maxPutSpreadPct },
    });
    expect(runIvRvScreen(day, [edge], settings).qualifiers.map((r) => r.symbol)).toEqual(['EDGE']);
    const missing = qualifier('MISS', {
      signal: { iv30: 0.3, ivPercentile: 90, ivRvRatio: 1.5, termStructure: null, skew30d: null },
    });
    expect(runIvRvScreen(day, [missing], settings).nearMisses[0]?.failed).toEqual([
      'termStructure',
    ]);
  });

  it('shows only the top N qualifiers but counts them all', () => {
    const many = Array.from({ length: 30 }, (_, i) =>
      qualifier(`S${String(i).padStart(2, '0')}`, {
        signal: { ...qualifier('x').signal!, ivRvRatio: 1.3 + i / 100 },
      }),
    );
    const out = runIvRvScreen(day, many, settings);
    expect(out.qualifierCount).toBe(30);
    expect(out.qualifiers).toHaveLength(25);
    expect(out.qualifiers[0]?.symbol).toBe('S29');
  });

  it('marks a reading that rests on the ATM fallback and counts them (N646)', () => {
    const out = runIvRvScreen(
      day,
      [
        qualifier('AAA'),
        qualifier('FBK', { signal: { ...qualifier('x').signal!, ivBasis: 'fallback' } }),
        qualifier('SHT', {
          ivDays: { recorded: 5, rebuilt: 10 },
          signal: { ...qualifier('x').signal!, ivBasis: 'fallback' },
        }),
      ],
      settings,
    );
    expect(out.fallbackCount).toBe(2);
    expect(out.qualifiers.map((r) => [r.symbol, r.ivBasis])).toEqual([
      ['AAA', null],
      ['FBK', 'fallback'],
    ]);
    expect(out.unranked[0]?.ivBasis).toBe('fallback');
  });
});
