import { describe, expect, it } from 'vitest';
import { adjustBars, type StoredBar } from './adjust';
import {
  computeFactors,
  factorChanges,
  factorDigest,
  multipliers,
  type FactorAction,
  type RawClose,
} from './factors';

/**
 * Factor math against real splits (dates and ratios as Alpaca lists them;
 * closes are the published closes rounded to the cent, used here only as
 * inputs to the arithmetic).
 */

const split = (id: string, exDate: string, oldRate: string, newRate: string): FactorAction => ({
  id,
  kind: 'forward_split',
  exDate,
  oldRate,
  newRate,
  cashRate: null,
});
const dividend = (id: string, exDate: string, cash: string): FactorAction => ({
  id,
  kind: 'cash_dividend',
  exDate,
  oldRate: null,
  newRate: null,
  cashRate: cash,
});
const bar = (day: string, c: string, v = '1000'): StoredBar => ({
  day,
  t: `${day}T04:00:00Z`,
  o: c,
  h: c,
  l: c,
  c,
  v,
  n: '10',
  vw: c,
});
const closes = (bars: StoredBar[]): RawClose[] => bars.map((b) => ({ day: b.day, c: b.c }));
const events = (rows: ReturnType<typeof computeFactors>) =>
  rows.map((r) => ({
    exDate: r.exDate,
    splitRatio: r.splitRatio,
    dividendFactor: r.dividendFactor,
    spinoffFactor: r.spinoffFactor,
    status: r.status,
  }));
const full = { priceDecimals: null, roundVolume: false };

describe('splits', () => {
  it.each([
    // symbol, ex-date, old, new, close before, close on ex-date, expected adjusted close before
    ['NVDA', '2024-06-10', '1', '10', '1208.88', '121.79', 120.888],
    ['AVGO', '2024-07-15', '1', '10', '1703.86', '169.63', 170.386],
    ['CMG', '2024-06-26', '1', '50', '3255.5', '65.12', 65.11],
    ['WMT', '2024-02-26', '1', '3', '175.56', '58.39', 58.52],
  ])('%s %s:%s-for-%s', (_sym, exDate, oldRate, newRate, before, after, expected) => {
    const prev = new Date(Date.parse(`${exDate}T12:00:00Z`) - 3 * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const bars = [bar(prev, before, '1000000'), bar(exDate, after, '9000000')];
    const rows = computeFactors(
      closes(bars),
      [split('s1', exDate, oldRate, newRate)],
      '2026-12-24',
    );
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!.splitRatio)).toBe(Number(oldRate) / Number(newRate));
    expect(rows[0]!.status).toBe('ok');
    for (const adj of ['split', 'all'] as const) {
      const out = adjustBars(bars, events(rows), adj, '2026-12-24', full);
      expect(out[0]!.c).toBeCloseTo(expected, 10);
      // On and after the ex-date nothing moves.
      expect(out[1]!.c).toBe(Number(after));
      // Volume is in today's shares.
      expect(out[0]!.v).toBe(1_000_000 * (Number(newRate) / Number(oldRate)));
      expect(out[1]!.v).toBe(9_000_000);
    }
    // Raw is untouched.
    expect(adjustBars(bars, events(rows), 'raw', '2026-12-24', full)[0]!.c).toBe(Number(before));
  });

  it('a reverse split multiplies earlier prices (GE 1-for-8, 2021-08-02)', () => {
    const bars = [bar('2021-07-30', '12.95', '8000'), bar('2021-08-02', '104.32')];
    const rows = computeFactors(
      closes(bars),
      [{ ...split('r', '2021-08-02', '8', '1'), kind: 'reverse_split' }],
      '2026-12-24',
    );
    const out = adjustBars(bars, events(rows), 'split', '2026-12-24', full);
    expect(out[0]!.c).toBeCloseTo(103.6, 10);
    expect(out[0]!.v).toBe(1000);
  });

  it('two splits compound (TSLA 5:1 2020-08-31, 3:1 2022-08-25)', () => {
    const bars = [
      bar('2020-08-28', '2213.40'),
      bar('2020-08-31', '498.32'),
      bar('2022-08-24', '891.29'),
      bar('2022-08-25', '296.07'),
    ];
    const rows = computeFactors(
      closes(bars),
      [split('a', '2020-08-31', '1', '5'), split('b', '2022-08-25', '1', '3')],
      '2026-12-24',
    );
    const out = adjustBars(bars, events(rows), 'split', '2026-12-24', full);
    expect(out.map((b) => b.c)).toEqual(
      [2213.4 / 15, 498.32 / 3, 891.29 / 3, 296.07].map((x) => expect.closeTo(x, 9)),
    );
    // 40 significant digits: 1/3 × 1/5 carries the 1/3's last digit.
    expect(rows.map((r) => r.cumSplit)).toEqual([
      '0.06666666666666666666666666666666666666666',
      '0.3333333333333333333333333333333333333333',
    ]);
  });
});

describe('dividends (KO)', () => {
  const bars = [
    bar('2024-03-13', '59.89'),
    bar('2024-03-14', '59.80'),
    bar('2024-06-13', '62.83'),
    bar('2024-06-14', '62.40'),
  ];
  const actions = [dividend('d1', '2024-03-14', '0.485'), dividend('d2', '2024-06-14', '0.485')];

  it('factor is 1 − cash / previous raw close, applied to every earlier bar', () => {
    const rows = computeFactors(closes(bars), actions, '2026-12-24');
    expect(rows.map((r) => r.prevClose)).toEqual(['59.89', '62.83']);
    const f1 = 1 - 0.485 / 59.89;
    const f2 = 1 - 0.485 / 62.83;
    expect(Number(rows[0]!.dividendFactor)).toBeCloseTo(f1, 14);
    expect(Number(rows[1]!.dividendFactor)).toBeCloseTo(f2, 14);
    const all = adjustBars(bars, events(rows), 'all', '2026-12-24', full);
    expect(all[0]!.c).toBeCloseTo(59.89 * f1 * f2, 10);
    expect(all[1]!.c).toBeCloseTo(59.8 * f2, 10);
    expect(all[2]!.c).toBeCloseTo(62.83 * f2, 10);
    expect(all[3]!.c).toBe(62.4);
    // Dividends never touch split-only bars or volume.
    const s = adjustBars(bars, events(rows), 'split', '2026-12-24', full);
    expect(s.map((b) => b.c)).toEqual([59.89, 59.8, 62.83, 62.4]);
    expect(all.map((b) => b.v)).toEqual([1000, 1000, 1000, 1000]);
  });

  it('keeps full precision until a bar is shown, then rounds as told', () => {
    const rows = computeFactors(closes(bars), actions, '2026-12-24');
    expect(rows[0]!.dividendFactor.length).toBeGreaterThan(30);
    const four = adjustBars(bars, events(rows), 'all', '2026-12-24', {
      priceDecimals: 4,
      roundVolume: true,
    });
    expect(four[0]!.c).toBe(Number((59.89 * (1 - 0.485 / 59.89) * (1 - 0.485 / 62.83)).toFixed(4)));
  });

  it('a split and a dividend on one ex-date put the previous close on the new share basis', () => {
    // NVDA: 10-for-1 on 2024-06-10, then $0.01 ex 2024-06-11 (post-split); and a same-day case.
    const b = [bar('2024-06-07', '1208.88'), bar('2024-06-10', '121.79')];
    const rows = computeFactors(
      closes(b),
      [split('s', '2024-06-10', '1', '10'), dividend('d', '2024-06-10', '0.01')],
      '2026-12-24',
    );
    expect(Number(rows[0]!.dividendFactor)).toBeCloseTo(1 - 0.01 / 120.888, 14);
  });

  it('a dividend with no earlier bar is unpriced and moves nothing', () => {
    const rows = computeFactors([bar('2024-03-14', '59.80')], [actions[0]!], '2026-12-24');
    expect(rows[0]!.status).toBe('unpriced');
    expect(rows[0]!.dividendFactor).toBe('1');
  });
});

describe('dates', () => {
  it('an ex-date after asOf is pending and not applied', () => {
    const b = [bar('2024-06-07', '1208.88'), bar('2024-06-10', '121.79')];
    const rows = computeFactors(closes(b), [split('s', '2024-06-10', '1', '10')], '2024-06-07');
    expect(rows[0]!.status).toBe('pending');
    expect(rows[0]!.cumSplit).toBe('1');
    const out = adjustBars(b, events(rows), 'split', '2024-06-07', full);
    expect(out[0]!.c).toBe(1208.88);
  });

  it('multipliers apply strictly before each ex-date', () => {
    const m = multipliers(
      ['2024-06-07', '2024-06-10', '2024-06-11'],
      [
        {
          exDate: '2024-06-10',
          splitRatio: '0.1',
          dividendFactor: '1',
          spinoffFactor: '1',
          status: 'ok',
        },
      ],
      '2026-12-24',
    );
    expect(m.map((x) => x.split.toString())).toEqual(['0.1', '1', '1']);
  });

  it('ignores actions that do not move prices', () => {
    const rows = computeFactors(
      [bar('2022-06-08', '196.64')],
      [{ ...split('n', '2022-06-09', '1', '1'), kind: 'name_change' }],
      '2026-12-24',
    );
    expect(rows).toEqual([]);
  });
});

describe('spin-offs', () => {
  it('uses the spun-off company’s ex-date close (MMM → SOLV 2024-04-01, 1 for 4)', () => {
    const b = [bar('2024-03-28', '106.07'), bar('2024-04-01', '91.68')];
    const rows = computeFactors(
      closes(b),
      [
        {
          id: 'sp',
          kind: 'spin_off',
          exDate: '2024-04-01',
          oldRate: '4',
          newRate: '1',
          cashRate: null,
          childClose: '69.08',
        },
      ],
      '2026-12-24',
    );
    expect(Number(rows[0]!.spinoffFactor)).toBeCloseTo(1 - (0.25 * 69.08) / 106.07, 14);
    expect(rows[0]!.status).toBe('ok');
  });

  it('is unpriced without the child’s price', () => {
    const rows = computeFactors(
      [bar('2024-03-28', '106.07')],
      [
        {
          id: 'sp',
          kind: 'spin_off',
          exDate: '2024-04-01',
          oldRate: '4',
          newRate: '1',
          cashRate: null,
        },
      ],
      '2026-12-24',
    );
    expect(rows[0]!.status).toBe('unpriced');
    expect(rows[0]!.spinoffFactor).toBe('1');
  });
});

describe('factor sets', () => {
  it('digests change exactly when factors do, and changes name the ex-dates', () => {
    const b = [bar('2024-03-13', '59.89'), bar('2024-06-13', '62.83')];
    const one = computeFactors(closes(b), [dividend('d1', '2024-03-14', '0.485')], '2026-12-24');
    const same = computeFactors(closes(b), [dividend('d1', '2024-03-14', '0.485')], '2026-12-24');
    const two = computeFactors(
      closes(b),
      [dividend('d1', '2024-03-14', '0.485'), dividend('d2', '2024-06-14', '0.485')],
      '2026-12-24',
    );
    expect(factorDigest(one)).toBe(factorDigest(same));
    expect(factorDigest(one)).not.toBe(factorDigest(two));
    expect(factorChanges(one, two)).toEqual({
      added: ['2024-06-14'],
      removed: [],
      changed: [],
      affectsBefore: '2024-06-14',
    });
  });
});
