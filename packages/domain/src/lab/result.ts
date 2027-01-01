import { z } from 'zod';
import type { LabPeriod } from './objective';
import { LAB_EVENT_LIST_MAX } from './event';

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
  /**
   * The same rule read as a fall (N980), with its own verdict: t below the control's 5th
   * percentile, negative in enough out-of-sample years, deflated for twice the tries (each rule
   * is read both ways). The rise's verdict above is unchanged. Absent before N980.
   */
  fall: z
    .object({
      t: num,
      dsrEffective: num,
      yearsNegative: z.number().int(),
      worstMean: num,
      worstDsrEffective: num,
      verdict: z.object({ code: z.enum(LAB_VERDICT_CODES), text: z.string().max(200) }),
    })
    .optional(),
  /**
   * Size and reach (N984): the smallest mean a day of excess this rule's out-of-sample series
   * could have had and still cleared both significance bars (deflated Sharpe at the effective
   * tries, and t above the control), holding its spread; and the t that means. Absent before.
   */
  smallest: z.object({ mean: num, t: num }).optional(),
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
  /**
   * Size and reach for a search run (design v2 B5, N984): from its effective out-of-sample tries
   * and its candidates' out-of-sample events, the smallest effect it could have confirmed (the
   * candidates' median and lowest smallest mean a day). Absent on runs before N984.
   */
  reach: z
    .object({
      effectiveTries: num,
      controlP95: num,
      expectedBestSharpe: num,
      candidates: z.number().int(),
      medianMean: num.nullable(),
      lowestMean: num.nullable(),
      medianT: num.nullable(),
      medianEvents: num.nullable(),
    })
    .optional(),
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
    /** The bar a rule read as a fall must be below (N980); absent before N980. */
    p05: num.optional(),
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

/**
 * An "After an event I choose" run's result (design v3, step 1, N968): the events the app's
 * condition code found on Pattern Lab's bars, counted at the run's start, and their list. Only
 * dates and tickers go up, never a price. What happened after them comes with step 2.
 */
const numOrNull = num.nullable();

/** One yardstick's comparison (v3 §5): the event's figure against it, and the shuffles' bar. */
export const LabEventYardstick = z.object({
  key: z.enum(['average', 'volatility', 'other', 'matched']),
  /** "the average stock on the same day", "days as volatile as the event's", ... */
  words: z.string().max(120),
  /** The yardstick's own move over the window, averaged as the events are. */
  move: numOrNull,
  /** The events' move less the yardstick's. */
  diff: numOrNull,
  /** The figure judged: t value (each stock) or the difference itself (time series). */
  stat: numOrNull,
  /** The 95th percentile of that figure over the shuffled copies. */
  bar: numOrNull,
  pass: z.boolean(),
  /**
   * A fall (N980): the 5th percentile of the figure over the shuffled copies, and whether the
   * figure is below it and below zero. Absent on runs before N980.
   */
  barLow: numOrNull.optional(),
  passFall: z.boolean().optional(),
  /**
   * Size and reach (N983): the 80th and 20th percentiles of the figure over the shuffled copies,
   * and the smallest difference this run could have confirmed on each side (the bar, in the
   * difference's units). Absent on runs before N983.
   */
  bar80: numOrNull.optional(),
  bar20: numOrNull.optional(),
  smallest: z.object({ rise: numOrNull, fall: numOrNull }).optional(),
  /**
   * Scorer v2 (each stock, N990): the mean excess weighted by day (each event day once), shown
   * beside the per-event difference; and the test with no shuffle, the per-event t against a
   * one-sided 5% bar of a t distribution with (event days - 1) degrees of freedom. `pass` and
   * `passFall` then need both this test and the shuffled bar. Absent from scorer v1.
   */
  perDay: numOrNull.optional(),
  noShuffle: z
    .object({ crit: numOrNull, df: z.number().int(), rise: z.boolean(), fall: z.boolean() })
    .optional(),
  /** False when too many events found no match ("can't be judged"). */
  judged: z.boolean(),
  /** Events left out for want of a match (matched yardstick only). */
  unmatched: z.number().int().optional(),
});
export type LabEventYardstick = z.infer<typeof LabEventYardstick>;

/**
 * Section E (v3 §5, step 3, N972): what set the good cases apart. For "each stock" and "every
 * stock", signs from the feature list at the search's six tenths, chosen year by year on earlier
 * years and judged on the next, under the search's own bars; a sign passes only if the events
 * with it do better than other bars with it. For a named instrument watched on itself, three fixed
 * splits, exploratory only.
 */
export const LabEventSign = z.object({
  column: z.string().max(160),
  /** At or below the low tenths, at or above the high ones. */
  side: z.enum(['le', 'ge']),
  /** 0.1, 0.2, 0.3 low; 0.7, 0.8, 0.9 high. */
  q: num,
  /** Out of sample: events with the sign, their days, separate windows and years. */
  events: z.number().int(),
  days: z.number().int(),
  episodes: z.number().int(),
  years: z.number().int(),
  yearsBetter: z.number().int(),
  /** Excess move over the window of the events with the sign, of other bars with it, the gap. */
  eventMove: numOrNull,
  otherMove: numOrNull,
  diff: numOrNull,
  /** Overlap-aware t of the gap's daily series, and its deflated Sharpe probability. */
  t: num,
  dsr: num,
  verdict: z.object({
    code: z.enum(['too_few', 'not_significant', 'control', 'unsteady', 'not_better', 'holds_up']),
    text: z.string().max(200),
  }),
});
export type LabEventSign = z.infer<typeof LabEventSign>;

export const LabEventSplit = z.object({
  name: z.string().max(80),
  groups: z
    .array(
      z.object({
        label: z.string().max(60),
        events: z.number().int(),
        eventMove: numOrNull,
        otherMove: numOrNull,
        diff: numOrNull,
      }),
    )
    .max(6),
});
export type LabEventSplit = z.infer<typeof LabEventSplit>;

export const LabEventWhy = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('signs'),
    /** "each": the stock's own events; "every": which stocks did best on the event's bars. */
    question: z.enum(['each', 'every']),
    /** Bars read: event bars, and the even sample of all member bars the tenths come from. */
    rows: z.object({ events: z.number().int(), sample: z.number().int(), every: z.number().int() }),
    /** The years judged out of sample, signs looked at a year, and candidates tested. */
    folds: z.array(z.number().int()).max(20),
    looked: z.number().int(),
    tested: z.number().int(),
    control: z.object({ runs: z.number().int(), p95: num }),
    signs: z.array(LabEventSign).max(20),
    notes: z.array(z.string().max(300)).max(8),
  }),
  z.object({
    kind: z.literal('splits'),
    splits: z.array(LabEventSplit).max(3),
    notes: z.array(z.string().max(300)).max(8),
  }),
]);
export type LabEventWhy = z.infer<typeof LabEventWhy>;

/**
 * The each-stock scorer's versions (N990): 1, each event moved to other days of its own stock in
 * the same year (not centred at zero for events built from the stock's own past returns); 2, each
 * event kept on its day and moved to another member that day, with the no-shuffle test beside it
 * and one weighting, by event. A screen without `scorerVersion` is version 1.
 */
export const LAB_EACH_SCORER_VERSION = 2;

export const LabEventScreen = z.object({
  scorer: z.enum(['each', 'series']),
  /** The each-stock scorer's version (N990); absent means 1. */
  scorerVersion: z.number().int().min(1).optional(),
  /** Separate event days beside the events (N990): how thin the evidence is when events bunch. */
  eventDays: z.number().int().optional(),
  /**
   * The per-event and per-day differences disagree in sign on a yardstick (N990): the run never
   * holds up then.
   */
  weightsDisagree: z.boolean().optional(),
  /** Bars in the window (the win's) and events scored. */
  window: z.number().int(),
  events: z.number().int(),
  yardsticks: z.array(LabEventYardstick).max(2),
  /** The month-block t value beside the overlap-aware one (each stock). */
  monthT: numOrNull.optional(),
  control: z.object({
    shuffles: z.number().int(),
    passRate: numOrNull,
    /** The shuffled figure's mean on each yardstick (N990): a fair control is centred at zero. */
    centre: z.array(numOrNull).max(2).optional(),
  }),
  /**
   * The side tested (N980) and the tries it counts: "either" passes on whichever side both
   * yardsticks pass, and its control's pass rate is that of either side. Absent before N980 (a rise).
   */
  side: z.enum(['rise', 'fall', 'either']).optional(),
  tries: z.number().int().min(1).max(2).optional(),
  /** The side both yardsticks passed on, where they did. */
  heldAs: z.enum(['rise', 'fall']).optional(),
  /**
   * "Promising" (design v2 decision 2, N983): a label on the run page only, never the verdict.
   * The side it was promising on, where all three of `labEventPromising` hold and it does not
   * hold up.
   */
  promising: z.enum(['rise', 'fall']).optional(),
  /** The three numbers (v3 §4.5), and the average trade after costs. */
  numbers: z.object({
    move: numOrNull,
    spikeShare: numOrNull,
    fall: numOrNull,
    afterCosts: numOrNull,
  }),
  /** The average path after the event, bar by bar from the entry, beside both yardsticks. */
  path: z.object({
    event: z.array(numOrNull).max(61),
    first: z.array(numOrNull).max(61),
    second: z.array(numOrNull).max(61),
  }),
  /** Section A: the moves after 1 to 20 bars; only the window's is tested. */
  horizons: z
    .array(
      z.object({
        bars: z.number().int(),
        event: numOrNull,
        first: numOrNull,
        second: numOrNull,
        tested: z.boolean(),
      }),
    )
    .max(10),
  /** Section B: how long until a move (and a fall) of each size, within 20 bars. */
  reach: z
    .array(
      z.object({
        level: num,
        up: z.object({ never: numOrNull, median: numOrNull, firstNever: numOrNull }),
        down: z.object({ never: numOrNull, median: numOrNull, firstNever: numOrNull }),
      }),
    )
    .max(8),
  /** Section C: the way to the spike, and the worst fall before it. */
  way: z.object({
    winners: z.number().int(),
    medianBars: numOrNull,
    medianFall: numOrNull,
  }),
  /** Section D: year by year, without 2020, and the share from the five largest events. */
  years: z
    .array(
      z.object({
        year: z.number().int(),
        events: z.number().int(),
        move: numOrNull,
        diff: numOrNull,
      }),
    )
    .max(20),
  without2020: z.object({ events: z.number().int(), diff: numOrNull, stat: numOrNull }),
  topFiveShare: numOrNull,
  /** Section E (step 3); absent on runs before it and where it does not apply. */
  why: LabEventWhy.optional(),
});
export type LabEventScreen = z.infer<typeof LabEventScreen>;

/**
 * "Promising" (design v2 B4, N983), fixed before any run: on the tested side (either side for
 * "either"), (1) the difference is on that side of zero against both yardsticks, (2) both
 * figures are beyond the shuffled copies' 80th percentile on that side (the 20th for a fall),
 * and (3) the difference against the first yardstick was on that side in more than half of the
 * event's years (Claude Code's reading of "the event's move"). Not for a run that holds up.
 */
export function labEventPromising(
  screen: Pick<LabEventScreen, 'yardsticks' | 'side' | 'heldAs' | 'years'>,
): 'rise' | 'fall' | undefined {
  if (screen.heldAs) return undefined;
  const [a, b] = screen.yardsticks;
  if (!a || !b || !a.judged || !b.judged) return undefined;
  const side = screen.side ?? 'rise';
  const sides: ('rise' | 'fall')[] = side === 'either' ? ['rise', 'fall'] : [side];
  for (const s of sides) {
    const sign = s === 'rise' ? 1 : -1;
    const beyond = (y: LabEventYardstick) => {
      const p = s === 'rise' ? y.bar80 : y.bar20;
      return (
        y.diff !== null &&
        y.stat !== null &&
        p !== null &&
        p !== undefined &&
        sign * y.diff > 0 &&
        sign * y.stat > sign * p
      );
    };
    const years = screen.years.filter((y) => y.diff !== null);
    const onSide = years.filter((y) => sign * (y.diff as number) > 0).length;
    if (beyond(a) && beyond(b) && years.length > 0 && onSide * 2 > years.length) return s;
  }
  return undefined;
}

export const LabEventRunResult = z.object({
  kind: z.literal('event'),
  runId: z.string(),
  engine: z.string().max(60),
  seconds: z.object({ load: num, total: num }),
  count: z.object({
    /** Events as the run counts them: the first bar, or every bar, with the cooldown. */
    events: z.number().int(),
    /** Of those, events at least a window apart on the same instrument. */
    apart: z.number().int(),
    years: z.number().int(),
    firstDay: z.string().nullable(),
    lastDay: z.string().nullable(),
    /** Instruments the event was looked for on. */
    instruments: z.number().int(),
    /** Bars it was worked out on, bars it was true on, and bars it could not be worked out on. */
    bars: z.number().int(),
    trueBars: z.number().int(),
    unknownBars: z.number().int(),
    minimum: z.object({ events: z.number().int(), years: z.number().int() }),
    enough: z.boolean(),
  }),
  /** The events, oldest first; `count.events` counts them all. */
  list: z
    .array(
      z.object({
        symbol: z.string().max(12),
        /** The bar the event became true on. */
        day: z.string(),
        /** The bar whose open a buy would fill at; null on the search period's last bar. */
        entryDay: z.string().nullable(),
      }),
    )
    .max(LAB_EVENT_LIST_MAX),
  /**
   * The verdict sentence (v3 §4.1): holds up against both yardsticks; better than other days but
   * not than equally volatile days; no difference; too few events. `counted` is a step 1 run's;
   * `paths` a run watched on the VIX, which can't be bought.
   */
  verdict: z.object({
    code: z.enum(['too_few', 'counted', 'holds', 'volatile', 'none', 'paths']),
    text: z.string().max(400),
  }),
  notes: z.array(z.string().max(300)).max(20),
  /** What happened after the events (step 2, N970); absent on step 1 runs and too few events. */
  screen: LabEventScreen.optional(),
  /** The ladder (step 4, N975): the same event at neighbouring settings, side by side. */
  ladder: z
    .object({
      /** What the ladder adds to the tally: a few tries, never one per rung past three. */
      tries: z.number().int().min(1),
      rungs: z
        .array(
          z.object({
            /** "As run", or which number changed: "the 1st number 3 → 2". */
            setting: z.string().max(120),
            events: z.number().int(),
            apart: z.number().int(),
            verdict: z.enum(['too_few', 'counted', 'holds', 'volatile', 'none', 'paths']),
            move: numOrNull,
            yardsticks: z
              .array(z.object({ key: z.string().max(20), diff: numOrNull, pass: z.boolean() }))
              .max(2),
            passRate: numOrNull,
          }),
        )
        .max(5),
    })
    .optional(),
});
export type LabEventRunResult = z.infer<typeof LabEventRunResult>;

export const LabRunResultPush = z.object({
  runId: z.uuid(),
  madeAt: z.iso.datetime(),
  result: z.union([LabRunResult, LabEventRunResult]),
  /**
   * A re-score of a finished event run (N990): the same events, data, seed and search period
   * scored again by a newer scorer. Stored beside the original, never over it; not a new try.
   */
  rescore: z.object({ scorerVersion: z.number().int().min(2) }).optional(),
});
export type LabRunResultPush = z.infer<typeof LabRunResultPush>;

/** Whether a run's result is an event run's (N968). */
export const isLabEventResult = (r: LabRunResult | LabEventRunResult): r is LabEventRunResult =>
  'kind' in r && r.kind === 'event';

/** The run's outcome in one line, e.g. "2 of 20 combinations hold up (41,200 tries)". */
export function labResultLine(r: LabRunResult | LabEventRunResult): string {
  if (isLabEventResult(r)) return r.verdict.text.slice(0, 200);
  const held = r.candidates.filter((c) => c.verdict.code === 'holds_up').length;
  const falls = r.candidates.filter((c) => c.fall?.verdict.code === 'holds_up').length;
  const tries = r.trials.search.toLocaleString('en-US');
  if (r.candidates.length === 0) return `No combination had enough events (${tries} tries).`;
  // A fall that holds up (N980) is named beside the rises.
  const asFalls = falls ? `; ${falls} hold${falls === 1 ? 's' : ''} up as a fall` : '';
  return held === 0
    ? falls
      ? `No rise holds up${asFalls}: ${r.candidates.length} combinations checked out of sample (${tries} tries).`
      : `Nothing holds up: ${r.candidates.length} combinations checked out of sample (${tries} tries).`
    : `${held} of ${r.candidates.length} combinations hold up${asFalls} (${tries} tries).`;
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
