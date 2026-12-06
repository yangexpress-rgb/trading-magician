import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import type { Bar } from '../market/bars';
import { replayMachine } from './machine-evaluate';
import {
  barsResolver,
  machineContext,
  QQQ,
  walkDates,
  Z,
  zhikongExample,
} from './machine-fixtures';
import { validateMachine } from './machine-validate';
import { checkMetricRef, computeMetric, getMetric, metricRequirements } from './metrics';

/**
 * The three Zhikong QQQ measures (brief v0.1, 2026-12-06; N628–N630, ADR
 * 0167): double_ema_slope, stochastic_trend and days_since_high.
 *
 * §6 check 1 reads Yong's fixture file, QQQ daily bars 2015-01-02 to
 * 2025-12-05 (Yahoo, split-adjusted). Like the A3 bar files (Yong's choice
 * 2026-11-28) the bars stay out of the repository; only the expected values,
 * from his independent implementation, are here. The test runs when the file
 * is supplied and is skipped otherwise:
 *
 *   ZHIKONG_QQQ_BARS=/path/qqq_daily_fixture.csv \
 *     pnpm --filter @tm/domain exec vitest run zhikong-metrics
 *
 * The other tests run everywhere, on a seeded walk: each measure against a
 * plain recomputation written from the brief's formulas with TongDaXin
 * seeding (first value), warm-up, no lookahead, and the machine checks (§6
 * checks 2 and 3).
 */

const KP = { metric: 'double_ema_slope', params: { period: 13 } };
const TX = { metric: 'stochastic_trend', params: { window: 55 } };
const DSH = { metric: 'days_since_high', params: { window: 500 } };

interface Ohlc {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
}

const toBars = (rows: readonly Ohlc[]): Bar[] =>
  rows.map(
    (r) =>
      ({
        start: `${r.date}T14:30:00.000Z`,
        end: `${r.date}T21:00:00.000Z`,
        open: new Decimal(r.open),
        high: new Decimal(r.high),
        low: new Decimal(r.low),
        close: new Decimal(r.close),
        volume: new Decimal(1_000_000),
      }) as unknown as Bar,
  );

/** Every bar's value of a measure, as an engine reads it at each close. */
function series(bars: readonly Bar[], ref: { metric: string; params: Record<string, number> }) {
  const at = barsResolver(bars);
  return bars.map((_, i) => computeMetric(ref, QQQ, at(i)));
}

// ---------------------------------------------------------------------------
// A plain recomputation from the brief's formulas (TongDaXin seeding).

function emaTdx(xs: readonly (number | undefined)[], n: number): (number | undefined)[] {
  const a = 2 / (n + 1);
  let prev: number | undefined;
  return xs.map((x) =>
    x === undefined ? undefined : (prev = prev === undefined ? x : a * x + (1 - a) * prev),
  );
}

function smaTdx(xs: readonly (number | undefined)[], n: number): (number | undefined)[] {
  let prev: number | undefined;
  return xs.map((x) =>
    x === undefined ? undefined : (prev = prev === undefined ? x : (x + (n - 1) * prev) / n),
  );
}

function plainKp(rows: readonly Ohlc[]) {
  const d = emaTdx(
    emaTdx(
      rows.map((r) => r.close),
      13,
    ),
    13,
  );
  return d.map((v, i) => {
    const before = d[i - 1];
    return v === undefined || before === undefined ? undefined : (1000 * (v - before)) / before;
  });
}

function plainTx(rows: readonly Ohlc[]) {
  const rsv = rows.map((r, i) => {
    if (i < 54) return undefined;
    const w = rows.slice(i - 54, i + 1);
    const hh = Math.max(...w.map((x) => x.high));
    const ll = Math.min(...w.map((x) => x.low));
    return hh === ll ? 0 : ((r.close - ll) / (hh - ll)) * 100;
  });
  const k = smaTdx(rsv, 5);
  const d = smaTdx(k, 3);
  return emaTdx(
    k.map((kv, i) => (kv === undefined ? undefined : 3 * kv - 2 * (d[i] as number))),
    3,
  );
}

function plainDsh(rows: readonly Ohlc[], window = 500) {
  return rows.map((_, i) => {
    if (i < window - 1) return undefined;
    let best = -Infinity;
    let ago = 0;
    for (let back = 0; back < window; back++) {
      const h = (rows[i - back] as Ohlc).high;
      if (h > best) {
        best = h;
        ago = back;
      }
    }
    return ago;
  });
}

/** A seeded OHLC walk with trends, crashes and new highs. */
function ohlcWalk(count: number, seed = 5): Ohlc[] {
  let x = seed;
  const rand = () => (x = (x * 16807) % 2147483647) / 2147483647;
  let close = 100;
  let drift = 0.0008;
  const dates = walkDates(count);
  return dates.map((date, i) => {
    if (i % 80 === 0) drift = rand() < 0.3 ? -0.004 : 0.0015;
    const open = close * (1 + (rand() - 0.5) * 0.01);
    close = Math.max(5, open * (1 + drift + (rand() - 0.5) * 0.03));
    const round = (v: number) => Math.round(v * 100) / 100;
    return {
      date,
      open: round(open),
      high: round(Math.max(open, close) * (1 + rand() * 0.01)),
      low: round(Math.min(open, close) * (1 - rand() * 0.01)),
      close: round(close),
    };
  });
}

const N = 1600;
const rows = ohlcWalk(N);
const bars = toBars(rows);

describe('Zhikong measures against a plain recomputation', () => {
  const kp = series(bars, KP);
  const tx = series(bars, TX);
  const dsh = series(bars, DSH);
  const pKp = plainKp(rows);
  const pTx = plainTx(rows);
  const pDsh = plainDsh(rows);

  it('double_ema_slope matches after warm-up (seeding no longer shows)', () => {
    for (let i = 200; i < N; i++) expect(Number(kp[i])).toBeCloseTo(pKp[i] as number, 6);
  });

  it('stochastic_trend matches after warm-up', () => {
    for (let i = 200; i < N; i++) expect(Number(tx[i])).toBeCloseTo(pTx[i] as number, 6);
  });

  it('days_since_high matches exactly, ties counted from the latest day', () => {
    for (let i = 499; i < N; i++) expect(dsh[i]?.toNumber()).toBe(pDsh[i]);
    expect(dsh.some((v) => v?.isZero())).toBe(true);
  });

  it('is undefined until its series and smoothings have data, like other measures', () => {
    // EMA(13) from bar 12, EMA of it from bar 24, the slope from bar 25.
    expect(kp.findIndex((v) => v !== undefined)).toBe(25);
    // RSV from bar 54, K(5) from 58, D(3) from 60, EMA(J, 3) from 62.
    expect(tx.findIndex((v) => v !== undefined)).toBe(62);
    expect(dsh.findIndex((v) => v !== undefined)).toBe(499);
    expect(kp.slice(25).every((v) => v !== undefined)).toBe(true);
    expect(tx.slice(62).every((v) => v !== undefined)).toBe(true);
  });

  it('reads 0 for RSV when the window has no range', () => {
    const flat = toBars(
      walkDates(80).map((date) => ({ date, open: 10, high: 10, low: 10, close: 10 })),
    );
    expect(series(flat, TX)[79]?.toNumber()).toBe(0);
  });

  it('never looks ahead: changing later bars leaves earlier values alone', () => {
    const t = 900;
    const changed = toBars(
      rows.map((r, i) =>
        i <= t ? r : { ...r, high: r.high * 3, low: r.low / 3, close: r.close * 2 },
      ),
    );
    for (const ref of [KP, TX, DSH]) {
      const before = series(bars, ref);
      const after = series(changed, ref);
      for (let i = 0; i <= t; i++) expect(after[i]?.toString()).toBe(before[i]?.toString());
    }
  });

  it('days_since_high with window 252 is the 52-week measure', () => {
    const at = barsResolver(bars);
    for (let i = 300; i < N; i += 7) {
      const a = computeMetric({ metric: 'days_since_high', params: { window: 252 } }, QQQ, at(i));
      const b = computeMetric({ metric: 'days_since_52w_high', params: {} }, QQQ, at(i));
      expect(a?.toString()).toBe(b?.toString());
    }
  });
});

describe('Zhikong measures in the catalog', () => {
  it('has the brief defaults and checks params', () => {
    const defaults = (id: string) =>
      Object.fromEntries((getMetric(id)?.params ?? []).map((p) => [p.name, p.default]));
    expect(defaults('double_ema_slope')).toEqual({ period: 13 });
    expect(defaults('stochastic_trend')).toEqual({ window: 55, k: 5, d: 3, smooth: 3 });
    expect(defaults('days_since_high')).toEqual({ window: 500 });
    for (const ref of [KP, TX, DSH]) expect(checkMetricRef(ref)).toEqual([]);
    expect(checkMetricRef({ metric: 'days_since_high', params: { window: 1 } })).toEqual([
      'Window (bars) must be at least 2',
    ]);
  });

  it('reads daily bars only, warming up beyond the window', () => {
    for (const ref of [KP, TX, DSH])
      for (const e of metricRequirements(ref, QQQ)) expect(e.interval).toBe('1d');
  });
});

// ---------------------------------------------------------------------------
// §6 checks 2 and 3: a machine reading the three measures.

describe('a machine using the Zhikong measures', () => {
  it('validates (daily bars only respected)', () => {
    const result = validateMachine(zhikongExample(), machineContext());
    expect(result.errors).toEqual([]);
  });

  it('replays over the history without errors, every state reachable', () => {
    const replay = replayMachine(zhikongExample().machine, walkDates(N), barsResolver(bars));
    expect(replay.steps).toHaveLength(N);
    const visited = new Set(replay.switches.map((s) => s.toStateId));
    for (const id of [Z.ATTACK, Z.BASE, Z.OUT]) expect(visited.has(id)).toBe(true);
    // Before the 500-bar warm-up row 4 is never true: its reading is undefined,
    // so the row is unknown and the state stays (as with every measure, §2.2).
    const early = replay.steps.slice(0, 499).filter((s) => s.decision.rowId === 'z4');
    expect(early.length).toBeGreaterThan(0);
    for (const s of early) expect(s.decision).toMatchObject({ kind: 'stay', reason: 'unknown' });
    expect(
      replay.steps
        .slice(499)
        .some((s) => s.decision.kind === 'switch' && s.decision.rowId === 'z4'),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// §6 check 1: the brief's §5 table on Yong's fixture file.

/** Brief v0.1 §5: date, KP, TX, DSH. Tolerances KP ± 0.01, TX ± 0.1, DSH exact. */
const ZHIKONG_EXPECTED: readonly [string, number, number, number][] = [
  ['2023-01-20', 1.6251, 54.73, 291],
  ['2023-06-15', 4.8519, 97.59, 392],
  ['2023-11-01', -1.9576, 17.94, 488],
  ['2024-02-09', 2.6451, 97.07, 0],
  ['2024-07-10', 3.4019, 99.01, 0],
  ['2024-12-16', 2.8217, 95.69, 0],
  ['2025-03-10', -4.4504, 8.0, 13],
  ['2025-09-02', 0.1876, 78.83, 13],
];

function readFixture(path: string): Ohlc[] {
  const lines = readFileSync(path, 'utf8').trim().split(/\r?\n/);
  const head = (lines.shift() ?? '')
    .toLowerCase()
    .split(',')
    .map((h) => h.trim());
  const col = (name: string) => head.indexOf(name);
  return lines.map((line) => {
    const f = line.split(',').map((x) => x.trim());
    return {
      date: (f[col('date')] ?? '').slice(0, 10),
      open: Number(f[col('open')]),
      high: Number(f[col('high')]),
      low: Number(f[col('low')]),
      close: Number(f[col('close')]),
    };
  });
}

const fixturePath = process.env.ZHIKONG_QQQ_BARS;
const haveFixture = !!fixturePath && existsSync(fixturePath);

describe.skipIf(!haveFixture)('brief §5 fixture (QQQ 2015-01-02 to 2025-12-05)', () => {
  const file = haveFixture ? readFixture(fixturePath as string) : [];
  const fileBars = toBars(file);
  const at = barsResolver(fileBars);
  const index = new Map(file.map((r, i) => [r.date, i]));

  it('reproduces the table within tolerance at the defaults', () => {
    expect(file).toHaveLength(2749);
    const report: string[] = [
      'date,kp_actual,kp_expected,tx_actual,tx_expected,dsh_actual,dsh_expected',
    ];
    for (const [date, kp, tx, dsh] of ZHIKONG_EXPECTED) {
      const i = index.get(date);
      expect(i, date).toBeDefined();
      const r = at(i as number);
      const aKp = computeMetric(KP, QQQ, r)?.toNumber();
      const aTx = computeMetric(TX, QQQ, r)?.toNumber();
      const aDsh = computeMetric(DSH, QQQ, r)?.toNumber();
      report.push([date, aKp?.toFixed(6), kp, aTx?.toFixed(4), tx, aDsh, dsh].join(','));
      expect(Math.abs((aKp as number) - kp), `${date} KP`).toBeLessThanOrEqual(0.01);
      expect(Math.abs((aTx as number) - tx), `${date} TX`).toBeLessThanOrEqual(0.1);
      expect(aDsh, `${date} DSH`).toBe(dsh);
    }
    // ZHIKONG_REPORT=/path/out.csv keeps the actual values next to the expected ones.
    if (process.env.ZHIKONG_REPORT) writeFileSync(process.env.ZHIKONG_REPORT, report.join('\n'));
  });
});
