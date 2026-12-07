import Decimal from 'decimal.js';
import { computeMetric, type MetricReader } from '../strategy/metrics';
import { daysBetween } from './chain';
import type { AtmIvBasis } from './derive';
import { IV_RANK_MIN_HISTORY } from './signals';
import { optionsSettings } from './trading';

/**
 * The IV/RV premium-selling screen (brief v0.1, N644, ADR 0172): a daily
 * research scan over the option universe for options priced rich against an
 * underlying that is actually calm. It reads the stored daily signal rows
 * (the same numbers strategies see), the registry's realised volatility on
 * daily bars for the two calm tests only, and the stored chain snapshot for
 * the tradeability test. It places no orders and creates nothing.
 */

export const IV_RV_SCREEN_ID = 'iv_rv_v1';

/** The six v1 tests' thresholds (brief §"The screen"): starting values, named and tunable. */
export interface IvRvThresholds {
  /** Rich vs own history: `iv_percentile_252d` at least this (0–100). */
  minIvPercentile: number;
  /** Rich vs actual movement: `iv_rv_ratio` at least this. */
  minIvRvRatio: number;
  /** Calm (absolute): RV20 at most this (a fraction, 0.25 = 25% a year). */
  maxRv20: number;
  /** Calm (relative): RV20 ÷ RV60 at most this (1 = RV20 ≤ RV60). */
  maxRv20ToRv60: number;
  /** No near-term event priced: `term_structure` at most this. */
  maxTermStructure: number;
  /** Tradeable: the put's spread as % of its mid at most this (the app's order standard). */
  maxPutSpreadPct: number;
}

/** How the "~30-DTE, Δ≈0.3 put" is picked (decision D3): named and tunable too. */
export interface IvRvPutRule {
  minDte: number;
  targetDte: number;
  maxDte: number;
  /** Put delta window, both negative, e.g. −0.40 to −0.20; nearest the target wins. */
  minPutDelta: number;
  targetPutDelta: number;
  maxPutDelta: number;
}

export interface IvRvScreenSettings {
  thresholds: IvRvThresholds;
  put: IvRvPutRule;
  /** Days of IV30 history below which a symbol is unranked (the IV percentile's own minimum). */
  minIvHistoryDays: number;
  /** Qualifiers shown, best IV/RV first. */
  top: number;
}

type Env = Record<string, string | undefined>;
const processEnv = (): Env => (globalThis as { process?: { env?: Env } }).process?.env ?? {};

/**
 * The starting values. The spread limit is the app's own order standard
 * (`OPTIONS_MAX_SPREAD_PCT`, 30% by default), never a second one.
 */
export function ivRvScreenDefaults(env: Env = processEnv()): IvRvScreenSettings {
  return {
    thresholds: {
      minIvPercentile: 70,
      minIvRvRatio: 1.3,
      maxRv20: 0.25,
      maxRv20ToRv60: 1,
      maxTermStructure: 1.1,
      maxPutSpreadPct: Number(optionsSettings(env).maxSpreadPct),
    },
    put: {
      minDte: 21,
      targetDte: 30,
      maxDte: 45,
      minPutDelta: -0.4,
      targetPutDelta: -0.3,
      maxPutDelta: -0.2,
    },
    minIvHistoryDays: IV_RANK_MIN_HISTORY,
    top: 25,
  };
}

const NUMBER_KEYS = {
  thresholds: [
    'minIvPercentile',
    'minIvRvRatio',
    'maxRv20',
    'maxRv20ToRv60',
    'maxTermStructure',
    'maxPutSpreadPct',
  ],
  put: ['minDte', 'targetDte', 'maxDte', 'minPutDelta', 'targetPutDelta', 'maxPutDelta'],
} as const;

/**
 * The settings in use: the defaults with any overrides from `IV_RV_SCREEN`, a
 * JSON object such as `{"thresholds":{"minIvPercentile":60}}`. Unknown keys and
 * non-numbers are ignored, so a typo never stops the scan; every output prints
 * the values it actually used.
 */
export function ivRvScreenSettings(env: Env = processEnv()): IvRvScreenSettings {
  const s = ivRvScreenDefaults(env);
  const raw = env.IV_RV_SCREEN?.trim();
  if (!raw) return s;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return s;
  }
  if (!parsed || typeof parsed !== 'object') return s;
  const p = parsed as Record<string, unknown>;
  for (const group of ['thresholds', 'put'] as const) {
    const o = p[group];
    if (!o || typeof o !== 'object') continue;
    for (const key of NUMBER_KEYS[group]) {
      const v = (o as Record<string, unknown>)[key];
      if (typeof v === 'number' && Number.isFinite(v))
        (s[group] as unknown as Record<string, number>)[key] = v;
    }
  }
  for (const key of ['minIvHistoryDays', 'top'] as const) {
    const v = p[key];
    if (typeof v === 'number' && Number.isInteger(v) && v > 0) s[key] = v;
  }
  return s;
}

/** The RV definition the calm tests use, printed in every output's header. */
export const IV_RV_RV_DEFINITION =
  'RV20 and RV60 are the app’s volatility measure: the sample standard deviation of the last 20 (60) daily ' +
  'close-to-close returns, annualised by √252, on split- and dividend-adjusted daily closes ending on the ' +
  'scan day. They are used for the two calm tests only. IV/RV is the stored signal value (IV30 ÷ the ' +
  'recording’s own RV20, the same number strategies see), so IV30 ÷ the RV20 shown here can differ from it ' +
  'by a percent or two (bar timing).';

/**
 * Lines printed on every output (the brief's two, plus Yong's third,
 * 2026-12-07), with the thresholds the scan actually used.
 */
export function ivRvLimitations(settings: IvRvScreenSettings): string[] {
  return [
    `No earnings/event calendar is checked — term structure ≤ ${settings.thresholds.maxTermStructure.toFixed(2)} is a proxy for “no event priced in”, not a guarantee. Check the calendar by hand before selling premium.`,
    `Symbols with under ${settings.minIvHistoryDays} days of IV history are unranked, listed separately with their history depth.`,
    'IV history before 2026-11-30 was rebuilt from option bars and is marked approximate; IV percentiles rest on that rebuilt history until live-recorded history accumulates.',
  ];
}

/** The registry's `volatility(window)` over daily closes ending on the last one; null without enough. */
export function registryVolatility(closes: readonly number[], window: number): number | null {
  const reader: MetricReader = {
    value: (_expr, barsBack) => {
      const v = closes[closes.length - 1 - barsBack];
      return v === undefined ? undefined : new Decimal(v);
    },
  };
  const v = computeMetric({ metric: 'volatility', params: { window } }, 'screen', reader);
  return v ? v.toNumber() : null;
}

/** One contract of a stored chain snapshot, as the put pick reads it. */
export interface ScreenChainRow {
  expiry: string;
  strike: number;
  right: 'call' | 'put';
  bid: number | null;
  ask: number | null;
  /** The app's own delta from the mid; the feed's delta stands in when it is null. */
  deltaCalc: number | null;
  delta: number | null;
}

export type PutPick =
  | {
      found: true;
      expiry: string;
      dte: number;
      strike: number;
      delta: number;
      bid: number;
      ask: number;
      /** (ask − bid) ÷ mid × 100, as orders work it out. */
      spreadPct: number;
    }
  | { found: false; reason: string; expiry?: string | undefined; dte?: number | undefined };

/**
 * The ~30-DTE, Δ≈0.3 put of a stored chain: the expiry within the DTE window
 * nearest the target (earlier on a tie), then the put whose delta is inside the
 * window and nearest the target delta. The put needs a two-sided quote.
 */
export function pickScreenPut(
  scanDate: string,
  rows: readonly ScreenChainRow[],
  rule: IvRvPutRule,
): PutPick {
  const expiries = [...new Set(rows.map((r) => r.expiry))]
    .map((expiry) => ({ expiry, dte: daysBetween(scanDate, expiry) }))
    .filter((e) => e.dte >= rule.minDte && e.dte <= rule.maxDte)
    .sort(
      (a, b) =>
        Math.abs(a.dte - rule.targetDte) - Math.abs(b.dte - rule.targetDte) || a.dte - b.dte,
    );
  const best = expiries[0];
  if (!best)
    return {
      found: false,
      reason: `no expiry ${rule.minDte}–${rule.maxDte} days out`,
    };
  let pick: { row: ScreenChainRow; delta: number } | undefined;
  for (const row of rows) {
    if (row.expiry !== best.expiry || row.right !== 'put') continue;
    const delta = row.deltaCalc ?? row.delta;
    if (delta == null || !Number.isFinite(delta)) continue;
    if (delta < rule.minPutDelta || delta > rule.maxPutDelta) continue;
    if (row.bid == null || row.ask == null || !(row.bid > 0) || !(row.ask >= row.bid)) continue;
    const gap = Math.abs(delta - rule.targetPutDelta);
    if (!pick || gap < Math.abs(pick.delta - rule.targetPutDelta)) pick = { row, delta };
  }
  if (!pick)
    return {
      found: false,
      expiry: best.expiry,
      dte: best.dte,
      reason: `no put with a two-sided quote and delta ${rule.minPutDelta.toFixed(2)} to ${rule.maxPutDelta.toFixed(2)} on ${best.expiry}`,
    };
  const bid = pick.row.bid as number;
  const ask = pick.row.ask as number;
  const mid = (bid + ask) / 2;
  return {
    found: true,
    expiry: best.expiry,
    dte: best.dte,
    strike: pick.row.strike,
    delta: pick.delta,
    bid,
    ask,
    spreadPct: ((ask - bid) / mid) * 100,
  };
}

/** One universe symbol's inputs for the scan day. */
export interface IvRvSymbolInput {
  symbol: string;
  /** The stored signal row for the scan day; null when none was derived. */
  signal: {
    iv30: number | null;
    ivPercentile: number | null;
    ivRvRatio: number | null;
    termStructure: number | null;
    skew30d: number | null;
    /** N646: 'fallback' when the IV30 rests on the ATM fallback (neighbouring strikes). */
    ivBasis?: AtmIvBasis | null;
  } | null;
  /** Days with an IV30 in the year to the scan day, by how they were made. */
  ivDays: { recorded: number; rebuilt: number };
  /** Whether a chain snapshot is stored for the scan day. */
  snapshot: boolean;
  /** Registry volatility on adjusted daily closes; null when the bars fall short. */
  rv20: number | null;
  rv60: number | null;
  /** The put pick from the scan day's snapshot; null when there is no snapshot. */
  put: PutPick | null;
}

export const IV_RV_TESTS = [
  'ivPercentile',
  'ivRvRatio',
  'rv20',
  'rv20VsRv60',
  'termStructure',
  'tradeable',
] as const;
export type IvRvTest = (typeof IV_RV_TESTS)[number];

export const IV_RV_TEST_LABELS: Record<IvRvTest, string> = {
  ivPercentile: 'Rich vs own history (IV percentile)',
  ivRvRatio: 'Rich vs actual movement (IV/RV)',
  rv20: 'Calm, absolute (RV20)',
  rv20VsRv60: 'Calm, relative (RV20 vs RV60)',
  termStructure: 'No near-term event priced (term structure)',
  tradeable: 'Tradeable (Δ≈0.3 put spread)',
};

export interface IvRvRow {
  symbol: string;
  iv30: number;
  ivPercentile: number;
  ivRvRatio: number | null;
  rv20: number | null;
  rv60: number | null;
  termStructure: number | null;
  skew30d: number | null;
  put: PutPick | null;
  /** True when the put was found and its spread is within the limit. */
  liquid: boolean;
  /** N646: where the IV30's ATM IVs came from; absent on runs before it. */
  ivBasis?: AtmIvBasis | null;
  ivDays: { recorded: number; rebuilt: number };
  /** The tests it failed (empty for a qualifier); a missing value fails its test. */
  failed: IvRvTest[];
}

export interface IvRvUnranked {
  symbol: string;
  ivDays: { recorded: number; rebuilt: number };
  iv30: number;
  ivBasis?: AtmIvBasis | null;
}

export interface IvRvNoReading {
  symbol: string;
  ivDays: { recorded: number; rebuilt: number };
  /** Why there is no IV30 reading for the scan day. */
  reason: string;
}

/** A scan's stored output: everything a reader needs, with the settings it used. */
export interface IvRvScreenOutput {
  screen: typeof IV_RV_SCREEN_ID;
  scanDate: string;
  settings: IvRvScreenSettings;
  rvDefinition: string;
  limitations: string[];
  universe: number;
  /** Symbols ranked: an IV30 reading and enough history. */
  ranked: number;
  /** How many ranked symbols pass each test. */
  passCounts: Record<IvRvTest, number>;
  qualifierCount: number;
  /** The best `top` qualifiers by IV/RV, highest first. */
  qualifiers: IvRvRow[];
  /** Ranked symbols that fail exactly one test, best IV/RV first. */
  nearMisses: IvRvRow[];
  unranked: IvRvUnranked[];
  /** Symbols with no IV30 reading for the scan day: a standing section with its count. */
  noReading: IvRvNoReading[];
  /** N646: IV30 readings that rest on the ATM fallback; absent on runs before it. */
  fallbackCount?: number;
}

const ivDaysTotal = (d: { recorded: number; rebuilt: number }) => d.recorded + d.rebuilt;

/** Runs the screen over one scan day's inputs. Pure: the worker gathers the inputs. */
export function runIvRvScreen(
  scanDate: string,
  inputs: readonly IvRvSymbolInput[],
  settings: IvRvScreenSettings,
): IvRvScreenOutput {
  const t = settings.thresholds;
  const noReading: IvRvNoReading[] = [];
  const unranked: IvRvUnranked[] = [];
  const rows: IvRvRow[] = [];
  for (const x of inputs) {
    const iv30 = x.signal?.iv30;
    if (iv30 == null) {
      noReading.push({
        symbol: x.symbol,
        ivDays: x.ivDays,
        reason: !x.snapshot
          ? `no chain stored for ${scanDate}`
          : !x.signal
            ? `chain stored, no signal row derived for ${scanDate}`
            : 'chain stored and signal row derived, but IV30 is empty',
      });
      continue;
    }
    const pct = x.signal?.ivPercentile;
    if (ivDaysTotal(x.ivDays) < settings.minIvHistoryDays || pct == null) {
      unranked.push({
        symbol: x.symbol,
        ivDays: x.ivDays,
        iv30,
        ivBasis: x.signal?.ivBasis ?? null,
      });
      continue;
    }
    const s = x.signal;
    const liquid = !!x.put?.found && x.put.spreadPct <= t.maxPutSpreadPct;
    const pass: Record<IvRvTest, boolean> = {
      ivPercentile: pct >= t.minIvPercentile,
      ivRvRatio: s?.ivRvRatio != null && s.ivRvRatio >= t.minIvRvRatio,
      rv20: x.rv20 != null && x.rv20 <= t.maxRv20,
      rv20VsRv60:
        x.rv20 != null && x.rv60 != null && x.rv60 > 0 && x.rv20 / x.rv60 <= t.maxRv20ToRv60,
      termStructure: s?.termStructure != null && s.termStructure <= t.maxTermStructure,
      tradeable: liquid,
    };
    rows.push({
      symbol: x.symbol,
      iv30,
      ivPercentile: pct,
      ivRvRatio: s?.ivRvRatio ?? null,
      rv20: x.rv20,
      rv60: x.rv60,
      termStructure: s?.termStructure ?? null,
      skew30d: s?.skew30d ?? null,
      put: x.put,
      liquid,
      ivBasis: s?.ivBasis ?? null,
      ivDays: x.ivDays,
      failed: IV_RV_TESTS.filter((k) => !pass[k]),
    });
  }
  const byRatio = (a: IvRvRow, b: IvRvRow) =>
    (b.ivRvRatio ?? -Infinity) - (a.ivRvRatio ?? -Infinity) || a.symbol.localeCompare(b.symbol);
  const qualifying = rows.filter((r) => r.failed.length === 0).sort(byRatio);
  const passCounts = Object.fromEntries(
    IV_RV_TESTS.map((k) => [k, rows.filter((r) => !r.failed.includes(k)).length]),
  ) as Record<IvRvTest, number>;
  return {
    screen: IV_RV_SCREEN_ID,
    scanDate,
    settings,
    rvDefinition: IV_RV_RV_DEFINITION,
    limitations: ivRvLimitations(settings),
    universe: inputs.length,
    ranked: rows.length,
    passCounts,
    qualifierCount: qualifying.length,
    qualifiers: qualifying.slice(0, settings.top),
    nearMisses: rows.filter((r) => r.failed.length === 1).sort(byRatio),
    unranked: unranked.sort(
      (a, b) => ivDaysTotal(b.ivDays) - ivDaysTotal(a.ivDays) || a.symbol.localeCompare(b.symbol),
    ),
    noReading: noReading.sort((a, b) => a.symbol.localeCompare(b.symbol)),
    fallbackCount: inputs.filter((x) => x.signal?.iv30 != null && x.signal.ivBasis === 'fallback')
      .length,
  };
}
