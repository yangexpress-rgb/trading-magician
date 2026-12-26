import Decimal from 'decimal.js';
import { adjustBars, type Adjustment, type Rounding, type StoredBar } from './adjust';
import { computeFactors, type EventFactors, type FactorAction } from './factors';
import { MIGRATIONS } from './migrations';

/**
 * Fixtures for the ML readers (apps/ml-trainer/lab/bars, N819), generated from this app's own
 * code so the Python side is tested against the store as it is:
 *
 * - `goldenCases()`: inputs from real factor arithmetic (computeFactors) and the expected bars
 *   from adjustBars; the Python port of the adjustment must reproduce them exactly.
 * - `storeSchemaSql()`: the statements of migrations 1 (the daily store), 3 and 4 (Alpaca adjusted bars) and 6 (a reused ticker's
 *   owners), which are never edited once applied: the Python reader tests build their throwaway
 *   store from them.
 *
 * `ml-fixtures.test.ts` holds the committed files equal to this code. Regenerate after a
 * deliberate change (from apps/market-store):
 * `pnpm exec tsx src/ml-fixtures.ts golden > ../ml-trainer/tests/fixtures/market_store_adjust_golden.json`
 * `pnpm exec tsx src/ml-fixtures.ts schema > ../ml-trainer/tests/fixtures/market_store_schema.sql`
 */

export interface GoldenCase {
  name: string;
  asOf: string;
  adjustment: Adjustment;
  rounding: { priceDecimals: number | null; roundVolume: boolean; mode: 'half_up' | 'half_even' };
  bars: StoredBar[];
  events: EventFactors[];
  expected: unknown[];
}

const MODES = { half_up: Decimal.ROUND_HALF_UP, half_even: Decimal.ROUND_HALF_EVEN } as const;

function bar(day: string, c: string, extra: Partial<StoredBar> = {}): StoredBar {
  return {
    day,
    t: `${day}T05:00:00Z`,
    o: c,
    h: new Decimal(c).times('1.0137').toFixed(4),
    l: new Decimal(c).times('0.9871').toFixed(4),
    c,
    v: '1234567',
    n: '8910',
    vw: new Decimal(c).times('1.00021').toFixed(5),
    ...extra,
  };
}

function events(closes: StoredBar[], actions: FactorAction[], asOf: string): EventFactors[] {
  return computeFactors(
    closes.map((b) => ({ day: b.day, c: b.c })),
    actions,
    asOf,
  ).map((r) => ({
    exDate: r.exDate,
    splitRatio: r.splitRatio,
    dividendFactor: r.dividendFactor,
    spinoffFactor: r.spinoffFactor,
    status: r.status,
  }));
}

export function goldenCases(): GoldenCase[] {
  const bars = [
    bar('2024-03-01', '187.33'),
    bar('2024-03-04', '190.10005', { n: null, vw: null }),
    bar('2024-03-05', '191.55555'),
    bar('2024-06-10', '1208.88', { v: '33333' }),
    bar('2024-06-11', '120.91'),
    bar('2024-08-01', '118.44'),
    bar('2024-08-02', '112.07'),
    bar('2024-11-20', '0.73', { v: '7' }),
    bar('2025-02-03', '131.00005'),
    bar('2025-02-04', '129.5'),
    bar('2026-12-21', '140.25'),
  ];
  const actions: FactorAction[] = [
    {
      id: 'd1',
      kind: 'cash_dividend',
      exDate: '2024-03-04',
      oldRate: null,
      newRate: null,
      cashRate: '0.24',
    },
    {
      id: 'd2',
      kind: 'cash_dividend',
      exDate: '2024-03-04',
      oldRate: null,
      newRate: null,
      cashRate: '0.0137',
    },
    {
      id: 's1',
      kind: 'forward_split',
      exDate: '2024-06-11',
      oldRate: '1',
      newRate: '10',
      cashRate: null,
    },
    {
      id: 'p1',
      kind: 'spin_off',
      exDate: '2024-08-02',
      oldRate: '3',
      newRate: '1',
      cashRate: null,
      childClose: '17.21',
    },
    {
      id: 'r1',
      kind: 'reverse_split',
      exDate: '2025-02-03',
      oldRate: '3',
      newRate: '1',
      cashRate: null,
    },
    {
      id: 'u1',
      kind: 'cash_dividend',
      exDate: '2025-02-04',
      oldRate: null,
      newRate: null,
      cashRate: '999',
    },
    {
      id: 'f1',
      kind: 'cash_dividend',
      exDate: '2027-01-04',
      oldRate: null,
      newRate: null,
      cashRate: '0.5',
    },
  ];
  const out: GoldenCase[] = [];
  const add = (
    name: string,
    asOf: string,
    adjustment: Adjustment,
    rounding: GoldenCase['rounding'],
    ev: EventFactors[],
  ) => {
    const r: Rounding = {
      priceDecimals: rounding.priceDecimals,
      roundVolume: rounding.roundVolume,
      mode: MODES[rounding.mode],
    };
    out.push({
      name,
      asOf,
      adjustment,
      rounding,
      bars,
      events: ev,
      expected: adjustBars(bars, ev, adjustment, asOf, r),
    });
  };
  const now = events(bars, actions, '2026-12-23');
  const before = events(bars, actions, '2024-07-01');
  const std = { priceDecimals: 4, roundVolume: true, mode: 'half_up' } as const;
  add('all, store default rounding', '2026-12-23', 'all', std, now);
  add('split only', '2026-12-23', 'split', std, now);
  add('raw', '2026-12-23', 'raw', std, now);
  add(
    'full precision, volume unrounded',
    '2026-12-23',
    'all',
    { priceDecimals: null, roundVolume: false, mode: 'half_up' },
    now,
  );
  add(
    'half even, 2 decimals',
    '2026-12-23',
    'all',
    { priceDecimals: 2, roundVolume: true, mode: 'half_even' },
    now,
  );
  add('factor set as of mid-2024 (later actions pending)', '2024-07-01', 'all', std, before);
  add('current set read as of mid-2024', '2024-07-01', 'all', std, now);
  return out;
}

/** Migrations 1, 3, 4 and 6 as one SQL script, one statement per `;`-terminated block. */
export function storeSchemaSql(): string {
  const wanted = MIGRATIONS.filter((m) => [1, 3, 4, 6].includes(m.id));
  if (wanted.length !== 4) throw new Error('migration 1, 3, 4 or 6 is missing');
  return `${wanted.flatMap((m) => m.statements.map((s) => `${s.trim()};`)).join('\n\n')}\n`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const what = process.argv[2];
  if (what === 'golden') process.stdout.write(`${JSON.stringify(goldenCases(), null, 1)}\n`);
  else if (what === 'schema') process.stdout.write(storeSchemaSql());
  else throw new Error('usage: tsx src/ml-fixtures.ts golden|schema');
}
