import { z } from 'zod';
import type { LabPeriod } from './objective';

/**
 * A discovery run's result as the ML host pushes it (P1c/P1d, N747, N748):
 * the trial counts, what the model screen found, the control run, and the
 * ranked candidates with their out-of-sample record and verdict (O322). The
 * whole ledger stays on the host (E6); only these figures go up, and only
 * derived figures: never a price.
 */

const num = z.number();
const stats = z.object({
  events: z.number().int(),
  days: z.number().int(),
  /** Every session of the period (days without a signal count as 0 in `mean`). */
  sessions: z.number().int().optional(),
  mean: num,
  sharpe: num,
  t: num,
  hitRate: num,
});

export const LAB_VERDICT_CODES = [
  'holds_up',
  'too_few',
  'not_significant',
  'control',
  'unsteady',
  'bias',
  // Held up in the normal run, but not again in enough of the slightly changed reruns (N876).
  'unstable',
] as const;
export type LabVerdictCode = (typeof LAB_VERDICT_CODES)[number];

export const LabCandidate = z.object({
  key: z.string().max(200),
  atoms: z
    .array(
      z.object({
        col: z.number().int(),
        column: z.string().max(120),
        side: z.enum(['ge', 'le']),
        q: num,
        /** The frozen threshold: this quantile over the whole search period. */
        level: num,
      }),
    )
    .min(1)
    .max(5),
  foldsChosen: z.number().int(),
  /** The first test year whose search chose it: from then on its years are out of sample. */
  firstChosen: z.number().int().optional(),
  years: z.array(
    stats.extend({
      year: z.number().int(),
      /** That year's training thresholds; null where the feature had no value yet
       * (a 252-session look-back in 2017). */
      levels: z.array(num.nullable()),
      /** Scored after a search that never saw it chose the rule (significance uses these). */
      outOfSample: z.boolean().optional(),
    }),
  ),
  events: z.number().int(),
  days: z.number().int(),
  mean: num,
  sharpe: num,
  t: num,
  dsrRaw: num,
  dsrEffective: num,
  /** Positive out-of-sample years (O322 steadiness counts these only). */
  yearsPositive: z.number().int(),
  oosYears: z.number().int().optional(),
  /** Separate holding periods with a signal, out of sample. */
  episodes: z.number().int().optional(),
  /** Every session of the out-of-sample years (no signal counts as 0). */
  sessions: z.number().int().optional(),
  /**
   * What came before the winners (N901), out of sample: of the winners the share with the sign,
   * of the other rows the share with it, of the rows with the sign the share that won, of all rows
   * the share that won, and wins after the sign against the average stock on the same days.
   */
  precursor: z
    .object({
      rows: z.number().int(),
      signed: z.number().int(),
      winnersWithSign: num,
      othersWithSign: num,
      winRateWithSign: num,
      baseRate: num,
      timesSameDay: num,
    })
    .optional(),
  bias: z.object({
    missingEvents: num,
    worstExcess: num,
    worstMean: num,
    worstDsrEffective: num,
    departedExcess: num,
    averageMean: num,
  }),
  /** Only on a rule that held up in the normal run (N876): in how many reruns a rule sharing
   * enough of its trades held up again, and the largest such share in each. */
  stability: z.object({ again: z.number().int(), shares: z.array(num).max(20) }).optional(),
  verdict: z.object({ code: z.enum(LAB_VERDICT_CODES), text: z.string().max(200) }),
});
export type LabCandidate = z.infer<typeof LabCandidate>;

export const LabRunResult = z.object({
  runId: z.string(),
  engine: z.string().max(60),
  seed: z.number().int(),
  fingerprint: z.string().max(64),
  seconds: z.object({ load: num, total: num }),
  folds: z.array(z.number().int()),
  trials: z.object({
    total: z.number().int(),
    search: z.number().int(),
    control: z.number().int(),
    effective: num,
    effectiveRatio: num,
    perFold: z.number().int(),
  }),
  features: z
    .array(
      z.object({
        col: z.number().int(),
        column: z.string(),
        folds: z.number().int(),
        meanImportance: num,
        stable: z.boolean(),
        oneYear: z.boolean(),
      }),
    )
    .max(200),
  screens: z
    .array(
      z.object({
        testYear: z.number().int(),
        aucTrees: num.nullable(),
        aucLogistic: num.nullable(),
        top: z.array(z.string()),
      }),
    )
    .max(20),
  candidates: z.array(LabCandidate).max(20),
  /** Where the rules came from, when not a search (N898): searches leave it out. */
  source: z.string().max(20).optional(),
  /**
   * A spike run's winners (N900), for information only: the median gap from the decision's close
   * to the entry fill, and the median share of the move to the winning close it was.
   */
  gap: z.object({ winners: z.number().int(), medianGapPct: num, medianShare: num }).optional(),
  /**
   * N949: the run started while a data update was working: it read days before `before` only, and
   * left out `leftOut` stocks from their first corrected day.
   */
  duringUpdate: z
    .object({ before: z.iso.date(), leftOut: z.number().int().nonnegative() })
    .optional(),
  // Out-of-sample correction (Yong 2026-12-17): the candidates tested out of sample.
  outOfSample: z
    .object({ tested: z.number().int(), effective: num, effectiveRatio: num, varSharpe: num })
    .optional(),
  control: z.object({
    candidates: z.number().int(),
    p95: num,
    best: num,
    // Pooled shuffled control runs and each one's 95th percentile (absent: one run).
    runs: z.number().int().optional(),
    p95Each: z.array(num).max(20).optional(),
  }),
  method: z.object({ days: z.number().int(), mean: num, t: num, controlT: num }),
  /** The stability check (N876). It runs only when a rule held up; absent on older results. */
  stability: z
    .object({
      /** Its numbers are still provisional: chosen on two planted rules. */
      provisional: z.boolean(),
      ran: z.boolean(),
      reruns: z.number().int(),
      need: z.number().int(),
      /** Largest relative change of an input value, e.g. 0.000001. */
      change: num,
      /** Smallest share of the larger rule's trades that counts as the same effect. */
      share: num,
      /** Rules that held up in the normal run, over all tested, and how many of them passed. */
      heldUp: z.number().int(),
      passed: z.number().int(),
    })
    .optional(),
  dataset: z.object({
    rows: z.number().int(),
    days: z.number().int(),
    features: z.number().int(),
    unpricedByYear: z.record(z.string(), z.number()),
  }),
});
export type LabRunResult = z.infer<typeof LabRunResult>;

export const LabRunResultPush = z.object({
  runId: z.uuid(),
  madeAt: z.iso.datetime(),
  result: LabRunResult,
});
export type LabRunResultPush = z.infer<typeof LabRunResultPush>;

/** The run's outcome in one line, e.g. "2 of 20 combinations hold up (41,200 tries)". */
export function labResultLine(r: LabRunResult): string {
  const held = r.candidates.filter((c) => c.verdict.code === 'holds_up').length;
  const tries = r.trials.search.toLocaleString('en-US');
  if (r.candidates.length === 0) return `No combination had enough events (${tries} tries).`;
  return held === 0
    ? `Nothing holds up: ${r.candidates.length} combinations checked out of sample (${tries} tries).`
    : `${held} of ${r.candidates.length} combinations hold up (${tries} tries).`;
}

/** The run's stability check in words, and that its numbers are still provisional (N876). */
export function labStabilityLine(s: NonNullable<LabRunResult['stability']>): string {
  const what = s.ran
    ? `Stability check: ${s.passed} of ${s.heldUp} rule${s.heldUp === 1 ? '' : 's'} that held up did so again in at least ${s.need} of ${s.reruns} slightly changed reruns.`
    : 'Stability check: not run, because no rule held up.';
  return s.provisional
    ? `${what} Provisional: only two planted rules were used to choose its numbers.`
    : what;
}

/** A candidate's rule, one condition a line: "Dollar volume over n bars (n 20) ≥ 8.66 (its 80th percentile)". */
export function labRuleLines(
  c: Pick<LabCandidate, 'atoms'>,
  labelOf: (column: string) => string = (k) => k,
): string[] {
  return c.atoms.map(
    (a) =>
      `${labelOf(a.column)} ${a.side === 'ge' ? '≥' : '≤'} ${fmt(a.level)} (its ${Math.round(a.q * 100)}th percentile)`,
  );
}

/** A candidate's rule in words: "RSI (2) at or below its 20th percentile and …". */
export function labRuleWords(
  c: Pick<LabCandidate, 'atoms'>,
  labelOf: (column: string) => string = (k) => k,
): string {
  return c.atoms
    .map((a) => {
      const pct = Math.round(a.q * 100);
      const where = a.side === 'ge' ? `at or above` : `at or below`;
      return `${labelOf(a.column)} ${where} ${fmt(a.level)} (its ${pct}th percentile)`;
    })
    .join(' and ');
}

function fmt(x: number): string {
  const a = Math.abs(x);
  return a >= 100 ? x.toFixed(0) : a >= 1 ? x.toFixed(2) : x.toPrecision(3);
}

/** A lockbox opening as the ML host receives it (V2, N748). */
export const LabLockboxTask = z.object({
  id: z.uuid(),
  runId: z.uuid(),
  runNo: z.number().int(),
  candidateKey: z.string(),
  atoms: LabCandidate.shape.atoms,
  objective: z.object({
    win: z.unknown(),
    costs: z.object({ slippageBps: z.number() }),
  }),
  lockbox: z.object({ from: z.string(), to: z.string() }),
});
export type LabLockboxTask = z.infer<typeof LabLockboxTask>;

export const LabLockboxFigures = z.object({
  from: z.string(),
  to: z.string(),
  rows: z.number().int(),
  events: z.number().int(),
  days: z.number().int(),
  mean: num,
  sharpe: num,
  t: num,
  hitRate: num,
  sessions: z.number().int().optional(),
  years: z.array(stats.extend({ year: z.number().int() })),
});
export type LabLockboxFigures = z.infer<typeof LabLockboxFigures>;

export const LabLockboxResultPush = z.object({
  openingId: z.uuid(),
  madeAt: z.iso.datetime(),
  result: LabLockboxFigures.nullable(),
  error: z.string().max(500).nullable(),
});
export type LabLockboxResultPush = z.infer<typeof LabLockboxResultPush>;

/**
 * The extra return per trade (one holding period) on the days a rule signals:
 * `mean` averages every session with no-signal days as 0, so it is scaled by
 * sessions ÷ signal days. Null where the figures don't carry the session count
 * (results scored before it was stored).
 */
export function labPerTrade(s: {
  mean: number;
  days: number;
  sessions?: number | undefined;
}): number | null {
  return s.sessions && s.days > 0 ? (s.mean * s.sessions) / s.days : null;
}

const pct = (x: number) => `${Math.round(x * 100)}%`;

/**
 * What a run's "days" are (N956): the engine scores every period the same way, so for an
 * intraday run its days are the run's own bars ("58,515 5-minute bars", not days).
 */
const UNIT_WORDS: Record<LabPeriod, { one: string; many: string }> = {
  day: { one: 'day', many: 'days' },
  '1h': { one: 'hourly bar', many: 'hourly bars' },
  '5m': { one: '5-minute bar', many: '5-minute bars' },
  '1m': { one: '1-minute bar', many: '1-minute bars' },
};
export function labUnitWords(period: LabPeriod = 'day'): { one: string; many: string } {
  return UNIT_WORDS[period];
}

/**
 * A discovery gain or average as a percentage (N956): two decimals as everywhere (N796), but a
 * gain under 0.10% shows two significant digits, up to four decimals ("0.0031%"), so a tiny
 * gain can be told from none and set against the trading cost. Named exception to N796, for
 * these figures only.
 */
export function labGainPct(x: number): string {
  const v = x * 100;
  const a = Math.abs(v);
  if (!Number.isFinite(v) || a >= 0.1 || a === 0)
    return `${(Object.is(v, -0) ? 0 : v).toFixed(2)}%`;
  const digits = Math.min(4, Math.max(2, 1 - Math.floor(Math.log10(a))));
  const s = v.toFixed(digits);
  return `${Number(s) === 0 ? (0).toFixed(digits) : s}%`;
}

/** The precursor figures in two plain sentences, both ways round, then the same-day figure. */
export function labPrecursorLine(
  p: NonNullable<LabCandidate['precursor']>,
  period: LabPeriod = 'day',
): string {
  const { many } = labUnitWords(period);
  const [other, all, same] =
    period === 'day'
      ? ['on other days', 'on all days', 'on the same days']
      : [`in other ${many}`, `in all ${many}`, `in the same ${many}`];
  return (
    `Before a win the sign was there ${pct(p.winnersWithSign)} of the time, ${other} ${pct(p.othersWithSign)}. ` +
    `When the sign was there, a win followed ${pct(p.winRateWithSign)} of the time, against ${pct(p.baseRate)} ${all}, ` +
    `and ${p.timesSameDay.toFixed(2)} times as often as for the average stock ${same}.`
  );
}

/** The line for a run that started during a data update (N949). */
export function labDuringUpdateLine(d: NonNullable<LabRunResult['duringUpdate']>): string {
  const stocks =
    d.leftOut > 0
      ? `, and left out ${d.leftOut} ${d.leftOut === 1 ? 'stock' : 'stocks'} from the day a correction to ${d.leftOut === 1 ? 'its' : 'their'} prices began`
      : '';
  return `Started while a data update was working: it read data up to the day before ${d.before}${stocks}. A run started after the update may differ slightly.`;
}

/** The spike run's gap line. */
export function labGapLine(g: NonNullable<LabRunResult['gap']>): string {
  return `Of the winners' move, a median ${g.medianGapPct.toFixed(2)}% (${pct(g.medianShare)} of the move) came in the gap before the buy at the next open, which can't be traded.`;
}
