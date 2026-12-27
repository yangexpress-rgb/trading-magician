import { z } from 'zod';
import {
  addDays,
  isTradingDay,
  nextOpenAfter,
  NYSE_ZONE,
  nyDate,
  regularSession,
} from '../market/calendar';
import { zonedWallTimeToIso } from '../time';

/**
 * The daily index outlook (ML spec "Daily index outlook" v1.4, readings 1-24;
 * N793, ADR 0214): for SPX and NDX, the probability of an up day, frozen
 * before the open and scored after the close. This file holds what the app and
 * the ML host must agree on: the series, the two snapshots, and the owner's
 * pre-open call (spec §6b).
 */

export const OUTLOOK_INDEXES = ['spx', 'ndx'] as const;
export type OutlookIndex = (typeof OUTLOOK_INDEXES)[number];

export const OUTLOOK_INDEX_NAMES: Record<OutlookIndex, string> = { spx: 'SPX', ndx: 'NDX' };
/** The card's column headings (owner's card wording spec v1, 2026-12-19). */
export const OUTLOOK_INDEX_FULL_NAMES: Record<OutlookIndex, string> = {
  spx: 'S&P 500 (SPX)',
  ndx: 'Nasdaq-100 (NDX)',
};
/** The index's plain name in sentences and the call form. */
export const OUTLOOK_INDEX_PLAIN_NAMES: Record<OutlookIndex, string> = {
  spx: 'S&P 500',
  ndx: 'Nasdaq-100',
};

/**
 * What a series predicts: `cc` close above the prior close, `oc` close above
 * the rebuilt 09:35 level, `co` the rebuilt 09:35 level above the prior close
 * (reading 24).
 */
export const OUTLOOK_LABELS = ['cc', 'oc', 'co'] as const;
export type OutlookLabel = (typeof OUTLOOK_LABELS)[number];

/**
 * `preclose`: 15:50 New York on the session before, ten minutes before its close (owner,
 * 2026-12-23; reading 62). `close`: 21:30 that evening (owner, 2026-12-18; 16:30 until then), for
 * the record only. `preopen`: 09:10 on the day, never after 09:30.
 */
export const OUTLOOK_SNAPSHOTS = ['preclose', 'close', 'preopen'] as const;
export type OutlookSnapshot = (typeof OUTLOOK_SNAPSHOTS)[number];

export interface OutlookSeries {
  key: string;
  index: OutlookIndex;
  label: OutlookLabel;
  /** The overnight series is predicted before the prior close, and in the evening for the record. */
  snapshots: readonly OutlookSnapshot[];
}

const seriesOf = (index: OutlookIndex, label: OutlookLabel): OutlookSeries => ({
  key: `index-v1-${index}-${label}`,
  index,
  label,
  snapshots: label === 'co' ? ['preclose', 'close'] : ['close', 'preopen'],
});

/** The six series, SPX first. */
export const OUTLOOK_SERIES: readonly OutlookSeries[] = OUTLOOK_INDEXES.flatMap((index) =>
  OUTLOOK_LABELS.map((label) => seriesOf(index, label)),
);

/** Confidence steps of the owner's call (spec §6b). */
export const OUTLOOK_CALL_CONFIDENCES = [55, 60, 65, 70, 75, 80] as const;
export type OutlookCallConfidence = (typeof OUTLOOK_CALL_CONFIDENCES)[number];
export const OUTLOOK_CALL_REASON_MAX = 500;

export const OutlookCallInput = z.object({
  index: z.enum(OUTLOOK_INDEXES),
  direction: z.enum(['up', 'down']),
  confidence: z
    .number()
    .int()
    .refine((c): c is OutlookCallConfidence =>
      (OUTLOOK_CALL_CONFIDENCES as readonly number[]).includes(c),
    ),
});
export type OutlookCallInput = z.infer<typeof OutlookCallInput>;

/**
 * An owner's call as stored (spec §6b). An entry is frozen as entered; until
 * the 09:30 open a new entry may replace it, every entry is kept, and the last
 * one is the call that is scored (N794).
 */
export interface OutlookCall {
  day: string;
  index: OutlookIndex;
  direction: 'up' | 'down';
  confidence: number;
  reason: string | null;
  /** The server's clock when it was entered. */
  enteredAt: string;
  /** How many earlier entries this one replaced (0: never revised). */
  revisions: number;
}

/** "revised 2 times", or nothing for a call entered once. */
export function outlookRevisedWords(revisions: number): string {
  if (revisions <= 0) return '';
  return revisions === 1 ? 'revised once' : `revised ${revisions} times`;
}

/** The probability of an up day a call stands for: 70% down is 0.30. */
export function outlookCallPUp(call: Pick<OutlookCall, 'direction' | 'confidence'>): number {
  return call.direction === 'up' ? call.confidence / 100 : 1 - call.confidence / 100;
}

export type OutlookTier = 'strong' | 'lean' | 'no_edge';
export const OUTLOOK_TIER_WORDS: Record<OutlookTier, string> = {
  strong: 'Strong',
  lean: 'Lean',
  no_edge: 'No edge',
};

/** A model probability's tier (spec §10a); an established setup makes it Strong elsewhere. */
export function outlookTier(pUp: number): OutlookTier {
  const side = Math.max(pUp, 1 - pUp);
  if (side >= 0.65) return 'strong';
  if (side >= 0.55) return 'lean';
  return 'no_edge';
}

/** The owner's call's tier: 75% and up is Strong (spec §10a), 60-70% Lean, 55% No edge. */
export function outlookCallTier(confidence: number): OutlookTier {
  if (confidence >= 75) return 'strong';
  if (confidence >= 60) return 'lean';
  return 'no_edge';
}

export interface OutlookCallWindow {
  /** The session the call is for: the next one to open. */
  day: string;
  /** The window opens when the session before has closed... */
  opensAt: string;
  /** ...and shuts at that session's 09:30 open. */
  closesAt: string;
  open: boolean;
}

/**
 * When the owner may enter a call (spec §6b: "available until 09:30"). A call
 * is for the next session to open, from the close of the session before it
 * (the evening view) until its open. During a session there is nothing to
 * call: today's is under way and tomorrow's evening view isn't in yet.
 */
export function outlookCallWindow(now: Date): OutlookCallWindow | undefined {
  const open = nextOpenAfter(now.getTime());
  if (open === undefined) return undefined;
  const day = nyDate(new Date(open));
  let before = addDays(day, -1);
  for (let i = 0; i < 10 && !isTradingDay(before); i += 1) before = addDays(before, -1);
  const prior = regularSession(before);
  if (!prior) return undefined;
  return {
    day,
    opensAt: prior.close,
    closesAt: new Date(open).toISOString(),
    open: now.getTime() >= Date.parse(prior.close) && now.getTime() < open,
  };
}

// ---------------------------------------------------------------------------
// Frozen snapshots and outcomes (spec §4, §9; readings 11, 12, 24; N794, ADR 0215)

const DAY = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const PROBABILITY = z.number().min(0).max(1);
const RETURN = z.number().min(-1).max(1);

/**
 * Where a probability comes from. Until a model passes there are only the
 * baselines of spec §7: the base rate, yesterday's sign, the implied
 * pre-market move (close-to-close, pre-open only) and VIX alone.
 */
/** Where the expected one-day range comes from. */
export const OUTLOOK_RANGE_SOURCES = ['vix', 'vxn', 'vix_scaled'] as const;

export const OUTLOOK_SOURCES = ['base', 'yesterday', 'premarket', 'vix', 'model'] as const;
export type OutlookSource = (typeof OUTLOOK_SOURCES)[number];
/** Each source in plain words, shown after "Benchmark:" (owner's card wording spec v1). */
export const OUTLOOK_SOURCE_NAMES: Record<OutlookSource, string> = {
  base: 'long-run average',
  yesterday: "yesterday's direction",
  premarket: "this morning's pre-market move",
  vix: 'VIX level',
  model: 'ML model',
};

/** The simple baselines: one of them is each series' headline until a model passes (reading 48). */
export const OUTLOOK_BASELINE_SOURCES = ['base', 'yesterday', 'premarket', 'vix'] as const;
export type OutlookBaselineSource = (typeof OUTLOOK_BASELINE_SOURCES)[number];

/** What the card says of a trained model that has not passed step 4 (owner, 2026-12-19). */
export const OUTLOOK_MODEL_NOT_PASSED = 'not yet proven';

const COUNT = z.number().int().nonnegative().max(100_000);

const OutlookIndexSnapshot = z.object({
  index: z.enum(OUTLOOK_INDEXES),
  predictions: z
    .array(
      z.object({
        label: z.enum(OUTLOOK_LABELS),
        source: z.enum(OUTLOOK_SOURCES),
        pUp: PROBABILITY,
      }),
    )
    .max(OUTLOOK_LABELS.length * OUTLOOK_SOURCES.length),
  /** Setups that fired, by key, with the name shown. */
  setups: z
    .array(z.object({ key: z.string().min(1).max(40), name: z.string().min(1).max(60) }))
    .max(20),
  /** The prior session's VIX close. */
  vix: z.number().positive().max(500).nullable(),
  /** Implied pre-market move by 09:05 and the index weight that had traded (pre-open only). */
  impliedMove: RETURN.nullable(),
  coverage: PROBABILITY.nullable(),
  /** The prior close was rebuilt from the members: the official one had not arrived (reading 11). */
  rebuiltClose: z.boolean(),
  /**
   * Members whose weight rests on an estimated float or share count, not yet confirmed by an
   * index fund's published holdings, and their weight together (reading 35). Absent or null
   * when every weight is confirmed (and in snapshots frozen before this field existed).
   */
  weightsEstimated: z
    .object({
      members: z.array(z.string().min(1).max(12)).min(1).max(10),
      weight: PROBABILITY,
    })
    .nullable()
    .optional(),
  /**
   * The expected one-day move and what it comes from (owner, 2026-12-18): SPX from VIX; NDX from
   * VXN when the prior day's VXN is held, else VIX times the NDX/SPX 20-day realized-volatility
   * ratio. Absent in snapshots frozen before this field existed.
   */
  expectedRange: z
    .object({
      move: z.number().nonnegative().max(1),
      source: z.enum(OUTLOOK_RANGE_SOURCES),
      level: z.number().positive().max(500),
      ratio: z.number().positive().max(20).optional(),
    })
    .nullable()
    .optional(),
  /**
   * Why the named setups were not checked: the prior close's 5-day look-back spans a session
   * without an official or VIX close ("not checked: <day> missing"; owner's review of PR 727).
   * Absent or null when they were checked.
   */
  setupsNotChecked: z.string().min(1).max(200).nullable().optional(),
  /** Baselines left out because an input was missing at the freeze, with the reason. */
  fallbacks: z
    .array(
      z.object({
        label: z.enum(OUTLOOK_LABELS),
        source: z.enum(OUTLOOK_SOURCES),
        reason: z.string().min(1).max(200),
      }),
    )
    .max(OUTLOOK_LABELS.length * OUTLOOK_SOURCES.length)
    .optional(),
  /**
   * The number each series leads with: the pre-commit's best simple baseline (owner,
   * 2026-12-19; pre-open close-to-close is the pre-market move). Absent before the live model
   * file existed; the card then leads with its own order of baselines.
   */
  headline: z
    .array(z.object({ label: z.enum(OUTLOOK_LABELS), source: z.enum(OUTLOOK_BASELINE_SOURCES) }))
    .max(OUTLOOK_LABELS.length)
    .optional(),
  /**
   * The trained model beside the headline (source `model` in `predictions`): whether it passed
   * step 4 per label, whether the champion is no model at all (the base rate), and why its
   * numbers were left out of this snapshot, if they were.
   */
  model: z
    .object({
      status: z.enum(['passed', 'not_passed']),
      labels: z
        .array(
          z.object({
            label: z.enum(OUTLOOK_LABELS),
            noModel: z.boolean(),
            passed: z.boolean(),
            /** This series' model left out today, and why (a pre-open model without the pre-market move). */
            withheld: z.string().max(300).optional(),
            /**
             * Model inputs missing at the freeze, each marked when it was never missing in the
             * fit rows (owner's review of PR 726); null when that is not known.
             */
            missing: z
              .array(
                z.object({
                  column: z.string().min(1).max(60),
                  neverMissing: z.boolean().nullable(),
                }),
              )
              .max(40)
              .optional(),
          }),
        )
        .max(OUTLOOK_LABELS.length),
      withheld: z.string().max(300).nullable(),
      /** The last day of the data the model was fitted on. */
      fitThrough: DAY.optional(),
    })
    .optional(),
  /**
   * Discovery rules stage 3 established, only on a day they fire (owner, 2026-12-19): the
   * name, the 2022-2024 test-period record and the live count before this session.
   */
  rules: z
    .array(
      z.object({
        label: z.enum(OUTLOOK_LABELS),
        rule: z.number().int().nonnegative().max(10_000),
        direction: z.enum(['up', 'down']),
        name: z.string().min(1).max(80),
        testPeriod: z.object({
          days: COUNT,
          upDays: COUNT,
          expectedUpDays: z.number().nonnegative().max(100_000),
        }),
        live: z.object({ days: COUNT, upDays: COUNT }),
      }),
    )
    .max(10)
    .optional(),
});
export type OutlookIndexSnapshot = z.infer<typeof OutlookIndexSnapshot>;
export type OutlookRule = NonNullable<OutlookIndexSnapshot['rules']>[number];
export type OutlookExpectedRange = NonNullable<OutlookIndexSnapshot['expectedRange']>;

/** One snapshot as the ML host freezes it and sends it; the server stamps the arrival. */
export const OutlookRunBars = z.object({
  source: z.enum(['market_store', 'lab']),
  reason: z.string().max(500).optional(),
});
export type OutlookRunBars = z.infer<typeof OutlookRunBars>;

export const OutlookSnapshotPush = z.object({
  /** The session predicted. */
  day: DAY,
  snapshot: z.enum(OUTLOOK_SNAPSHOTS),
  /** The ML host's own clock when it froze the snapshot (information only, reading 12). */
  frozenAt: z.string().datetime(),
  /** Version of the baselines (and later the model) behind the numbers. */
  version: z.string().min(1).max(60),
  codeVersion: z.string().min(1).max(60),
  indexes: z.array(OutlookIndexSnapshot).min(1).max(OUTLOOK_INDEXES.length),
  /**
   * The daily bars the run read, once it is set to read the market store (reading 69, N894): the
   * store, or the companion's own with the reason. Left out while it is set to its own.
   */
  bars: OutlookRunBars.optional(),
});
export type OutlookSnapshotPush = z.infer<typeof OutlookSnapshotPush>;

export interface OutlookStoredSnapshot extends OutlookSnapshotPush {
  /** The server's clock when the snapshot arrived: the time that decides (reading 12). */
  receivedAt: string;
}

/** The instant of a New York clock time on a day. */
function nyInstant(day: string, clock: string): number {
  const iso = zonedWallTimeToIso(`${day}T${clock}`, NYSE_ZONE);
  if (!iso) throw new Error(`No ${clock} New York time on ${day}`);
  return Date.parse(iso);
}

/**
 * The run each part of the day is released from, once (owner, 2026-12-23: "each index outlook row
 * is released once, before the period it describes"): overnight from the run before the prior
 * close, the session and the whole day from the 09:10 run. Nothing shown comes from the evening run.
 */
export const OUTLOOK_RELEASED_BY = {
  co: 'preclose',
  oc: 'preopen',
  cc: 'preopen',
} as const satisfies Record<OutlookLabel, OutlookSnapshot>;

/** The overnight number is out this long before the prior close: 15:55, or 12:55 on a half day. */
export const OUTLOOK_PRECLOSE_RELEASE_MIN = 5;
/** The session's and the whole day's numbers are due this long before the open: 09:10. */
export const OUTLOOK_PREOPEN_RELEASE_MIN = 20;

/** The close of the trading session before `day`: when the overnight move into it starts. */
function priorCloseAt(day: string): number {
  return Date.parse(regularSession(outlookPriorSession(day))?.close ?? '');
}

/** When the number for a part of `day` is due in the app. */
export function outlookReleaseAt(day: string, label: OutlookLabel): Date {
  return new Date(
    OUTLOOK_RELEASED_BY[label] === 'preclose'
      ? priorCloseAt(day) - OUTLOOK_PRECLOSE_RELEASE_MIN * 60_000
      : nyInstant(day, '09:30') - OUTLOOK_PREOPEN_RELEASE_MIN * 60_000,
  );
}

/** When the period a number describes begins, for this rule: it must be in before then. */
function periodStartsAt(day: string, label: OutlookLabel): number {
  return OUTLOOK_RELEASED_BY[label] === 'preclose' ? priorCloseAt(day) : nyInstant(day, '09:30');
}

/**
 * Whether a snapshot's number for a label counts, by the server's arrival
 * time: anything must arrive before the session's 09:30 open (spec §4,
 * readings 11-12). The overnight number of the pre-close run must arrive
 * before the prior close, where its period starts (reading 62); the evening's,
 * kept for the record, before 04:00, when pre-market trading starts (reading
 * 24). The pre-close run carries nothing else, and the overnight series has no
 * pre-open prediction.
 */
export function outlookSnapshotCounts(
  day: string,
  snapshot: OutlookSnapshot,
  label: OutlookLabel,
  receivedAt: string,
): boolean {
  const at = Date.parse(receivedAt);
  if (snapshot === 'preclose') return label === 'co' && at < priorCloseAt(day);
  if (label === 'co' && snapshot !== 'close') return false;
  return at < nyInstant(day, label === 'co' ? '04:00' : '09:30');
}

/** What a session did, per index (derived returns only; prices stay on the ML host). */
export const OutlookOutcomePush = z.object({
  day: DAY,
  outcomes: z
    .array(
      z.object({
        index: z.enum(OUTLOOK_INDEXES),
        /** Close against the prior close. */
        cc: RETURN,
        /** Prior close to the rebuilt 09:35 level, and 09:35 to the close; null when under 95% of weight had a 09:35 price. */
        co: RETURN.nullable(),
        oc: RETURN.nullable(),
        /** The close-to-close return is from the member rebuild: the official close had not arrived. */
        rebuiltClose: z.boolean(),
        /**
         * Members still without the session's bar when it was recorded late (owner,
         * 2026-12-21): how many, and their share of the index's weight at the prior close.
         * Absent when every member was in.
         */
        leftOut: z
          .object({ members: z.number().int().min(1), weight: z.number().min(0).max(1) })
          .optional(),
      }),
    )
    .min(1)
    .max(OUTLOOK_INDEXES.length),
  codeVersion: z.string().min(1).max(60),
});
export type OutlookOutcomePush = z.infer<typeof OutlookOutcomePush>;
export type OutlookOutcome = OutlookOutcomePush['outcomes'][number] & { day: string };

function leftOutPct(weight: number): string {
  const pct = weight * 100;
  return `${pct > 0 && pct < 0.01 ? '<0.01' : pct.toFixed(2)}%`;
}

/** "1 member left out (0.03% of weight)". */
export function outlookLeftOutWords(leftOut: { members: number; weight: number }): string {
  return `${leftOut.members} member${leftOut.members === 1 ? '' : 's'} left out (${leftOutPct(leftOut.weight)} of weight)`;
}

/**
 * How it went's line for an outcome recorded with members left out (owner, 2026-12-21): on the
 * rebuilt close it is provisional until the official close is in; on the official close it is
 * final, and says why the overnight and session results are empty when they are.
 */
export function outlookLeftOutLine(
  outcome: Pick<OutlookOutcome, 'rebuiltClose' | 'co' | 'oc' | 'leftOut'>,
): string | undefined {
  const left = outcome.leftOut;
  if (!left) return undefined;
  if (outcome.rebuiltClose)
    return `Provisional: ${outlookLeftOutWords(left)}, until the official close is in.`;
  const empty =
    outcome.co === null && outcome.oc === null
      ? ` No overnight or session result: members holding ${leftOutPct(left.weight)} of weight had no bar.`
      : '';
  return `${outlookLeftOutWords(left)}.${empty}`;
}

export interface OutlookScore {
  /** The label came true: the return was above zero (a tie counts as down, spec §3). */
  up: boolean;
  /** The larger side was right; null at exactly 50%. */
  hit: boolean | null;
  brier: number;
  logLoss: number;
}

/** Scores one probability against a realised return (spec §9). */
export function outlookScore(pUp: number, ret: number): OutlookScore {
  const up = ret > 0;
  const p = Math.min(1 - 1e-6, Math.max(1e-6, pUp));
  return {
    up,
    hit: pUp === 0.5 ? null : pUp > 0.5 === up,
    brier: (pUp - (up ? 1 : 0)) ** 2,
    logLoss: -Math.log(up ? p : 1 - p),
  };
}

/** The realised return a label is scored on, or null when the day has none. */
export function outlookReturn(outcome: OutlookOutcome, label: OutlookLabel): number | null {
  return outcome[label];
}

/** One-day move the prior VIX close implies, as a fraction: VIX / sqrt(252) (spec §11). */
export function outlookExpectedRange(vix: number | null): number | null {
  return vix === null ? null : vix / 100 / Math.sqrt(252);
}

/**
 * The range shown for an index: the snapshot's own when it carries one. A snapshot frozen
 * before ranges were sent gives SPX its VIX range and NDX none (VIX alone is SPX's measure).
 */
export function outlookShownRange(
  index: OutlookIndex,
  newestFirst: Pick<OutlookIndexSnapshot, 'vix' | 'expectedRange'>[],
): OutlookExpectedRange | null {
  const sent = newestFirst.find((i) => i.expectedRange)?.expectedRange;
  if (sent) return sent;
  const vix = newestFirst.find((i) => i.vix !== null)?.vix ?? null;
  if (index !== 'spx' || vix === null) return null;
  return { move: outlookExpectedRange(vix) ?? 0, source: 'vix', level: vix };
}

/**
 * The number the card leads with for a label: the series' headline baseline when the snapshot
 * names one (the pre-commit's best simple baseline, owner 2026-12-19), else the baseline that
 * reads the most (the pre-market move for the pre-open close-to-close call, VIX alone
 * otherwise, the base rate last). The trained model never leads until it passes its tests; it
 * is shown beside the headline (`outlookModelNumber`).
 */
export function outlookLead(
  predictions: OutlookIndexSnapshot['predictions'],
  label: OutlookLabel,
  headline?: OutlookIndexSnapshot['headline'],
): { source: OutlookSource; pUp: number } | undefined {
  const named = headline?.find((h) => h.label === label)?.source;
  // A named headline left out for the day (its input missing at the freeze) falls back to the
  // base rate, not to another baseline (owner's review of PR 730).
  const order = named
    ? named === 'base'
      ? (['base'] as const)
      : ([named, 'base'] as const)
    : (['premarket', 'vix', 'base'] as const);
  for (const source of order) {
    const hit = predictions.find((p) => p.label === label && p.source === source);
    if (hit) return { source, pUp: hit.pUp };
  }
  return undefined;
}

export interface OutlookModelNumber {
  /** Null when the model's numbers were left out of the snapshot (`withheld` says why). */
  pUp: number | null;
  passed: boolean;
  /** The champion is no model: the base rate of its fit years. */
  noModel: boolean;
  withheld: string | null;
  /** The last day of the data it was fitted on. */
  fitThrough: string | null;
  /** Inputs missing at the freeze; `neverMissing` when they never were in the fit rows. */
  missing: { column: string; neverMissing: boolean | null }[];
}

/** The trained model's number for a label, beside the headline, with its status. */
export function outlookModelNumber(
  snapshot: Pick<OutlookIndexSnapshot, 'predictions' | 'model'> | undefined,
  label: OutlookLabel,
): OutlookModelNumber | undefined {
  const status = snapshot?.model?.labels.find((l) => l.label === label);
  if (!snapshot || !status) return undefined;
  const hit = snapshot.predictions.find((p) => p.label === label && p.source === 'model');
  return {
    pUp: hit?.pUp ?? null,
    passed: status.passed,
    noModel: status.noModel,
    withheld: hit ? null : (status.withheld ?? snapshot.model?.withheld ?? null),
    fitThrough: snapshot.model?.fitThrough ?? null,
    missing: status.missing ?? [],
  };
}

/**
 * The session the card is about: the one under way until its overnight successor is released
 * (15:55, or 12:55 on a half day), then the next one to open (owner, 2026-12-23).
 */
export function outlookShownDay(now: Date): string | undefined {
  const callWindow = outlookCallWindow(now);
  if (!callWindow) return undefined;
  if (now.getTime() >= outlookReleaseAt(callWindow.day, 'co').getTime()) return callWindow.day;
  return outlookPriorSession(callWindow.day);
}

/** During a session, until its last minutes: the next session and when its overnight number is due. */
export function outlookNextOvernight(now: Date): { day: string; at: string } | undefined {
  const next = outlookCallWindow(now)?.day;
  if (!next) return undefined;
  const at = outlookReleaseAt(next, 'co');
  return now < at ? { day: next, at: at.toISOString() } : undefined;
}

/** The trading session before `day` (YYYY-MM-DD): the prior close's session. */
export function outlookPriorSession(day: string): string {
  let before = addDays(day, -1);
  for (let i = 0; i < 10 && !isTradingDay(before); i += 1) before = addDays(before, -1);
  return before;
}

/**
 * The prior session's weekday, as the row labels name the prior close ("Friday"), so the
 * labels are right on Mondays and after holidays (owner's row-label spec v2, 2026-12-21).
 * Without a session day the labels say "the prior session".
 */
export function outlookPriorName(day: string | undefined): string {
  if (!day) return 'the prior session';
  const [y, m, d] = outlookPriorSession(day).split('-').map(Number);
  return new Date(Date.UTC(y as number, (m as number) - 1, d)).toLocaleDateString('en-US', {
    weekday: 'long',
    timeZone: 'UTC',
  });
}

/**
 * What each label reads on the card: two segments of the day and their total (owner's row-label
 * spec v2, 2026-12-21; replaces card wording spec v1's "Up for the day / at the open / after the
 * open"). `prior` is the prior session's weekday from `outlookPriorName`.
 */
export function outlookLabelWords(label: OutlookLabel, prior: string): string {
  if (label === 'co') return `Open above ${prior}'s close`;
  if (label === 'oc') return 'Close above the open';
  return `Close above ${prior}'s close`;
}

/** The small tag after each label: which part of the day it covers. */
export const OUTLOOK_LABEL_TAGS: Record<OutlookLabel, string> = {
  co: 'overnight',
  oc: 'during the session',
  cc: 'the whole day',
};

/** Each label's tooltip (owner's row-label spec v2 §1). */
export function outlookLabelExplainer(label: OutlookLabel, prior: string): string {
  if (label === 'co')
    return `The 9:35 AM level, built from the members' prices, compared with ${prior}'s close. 9:35 is used because opening prices take a few minutes to settle.`;
  if (label === 'oc')
    return "The close compared with the same day's 9:35 AM level, which is built from the members' prices.";
  return `The close compared with ${prior}'s close: the overnight move and the session together.`;
}

/** The helper line under the three rows, once per card. */
export const OUTLOOK_SEGMENTS_LINE =
  'The first two are the two parts of the day: overnight, then the session. Together they make the third.';

/** The card's order: the two segments in time order, then their total. */
export const OUTLOOK_CARD_LABELS = ['co', 'oc', 'cc'] as const satisfies readonly OutlookLabel[];

/** A session day without its year: "Fri, Dec 18". */
export function outlookShortDay(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y as number, (m as number) - 1, d)).toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

const NY_TIME = new Intl.DateTimeFormat('en-US', {
  timeZone: NYSE_ZONE,
  hour: 'numeric',
  minute: '2-digit',
});
const NY_DAY_TIME = new Intl.DateTimeFormat('en-US', {
  timeZone: NYSE_ZONE,
  weekday: 'short',
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

/** A time of day in New York, as the card says it: "8:42 AM ET". */
export function outlookNyTime(iso: string): string {
  return `${NY_TIME.format(new Date(iso))} ET`;
}

/** A day and time in New York: "Fri, Dec 18, 5:48 PM ET". */
export function outlookNyDayTime(iso: string): string {
  return `${NY_DAY_TIME.format(new Date(iso))} ET`;
}

/** A session day with its weekday: "Mon, Dec 21, 2026". */
export function outlookSessionWords(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y as number, (m as number) - 1, d)).toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

/** A run by the time its numbers are due, as the card names it: "3:55 PM run", "9:10 AM run". */
export function outlookRunName(snapshot: OutlookSnapshot, day: string): string {
  if (snapshot === 'close') return 'evening run';
  const at = outlookReleaseAt(day, snapshot === 'preclose' ? 'co' : 'cc');
  return `${NY_TIME.format(at)} run`;
}

/**
 * What a cell says while it has no number: when it is due, or that it was missed (owner's review,
 * 2026-12-23: never an older number). Sessions before the first pre-close run (`releasedOnceFrom`,
 * null while there is none) had no overnight number to miss.
 */
export function outlookMissingWords(
  day: string,
  label: OutlookLabel,
  now: Date,
  releasedOnceFrom: string | null,
): string {
  const at = outlookReleaseAt(day, label);
  const time = NY_TIME.format(at);
  if (now < at) return `due ${time}`;
  if (now.getTime() < periodStartsAt(day, label)) return `due ${time}, not in yet`;
  const started = releasedOnceFrom !== null && day >= releasedOnceFrom;
  return label === 'co' && !started ? `no ${time} run yet` : 'missed';
}

/** Under the table while an overnight number is shown (spec "Pre-close overnight number" v1 §2). */
export const OUTLOOK_PRECLOSE_LINE =
  'The overnight number is made before the close. It cannot see the close, after-hours trading or this evening’s company news.';

export interface OutlookShownNumber {
  label: OutlookLabel;
  snapshot: OutlookSnapshot;
  source: OutlookSource;
  pUp: number;
  /** The server's clock when the snapshot arrived. */
  receivedAt: string;
  /** False when the snapshot arrived too late for this label: shown, never scored. */
  counts: boolean;
  /** An overnight number in after 15:55 and before the close: it counts, and is marked late. */
  late: boolean;
  /** The trained model's number from the same snapshot, shown beside the headline. */
  model?: OutlookModelNumber;
}

/** One snapshot's lead number for a label of an index, if it carries one. */
function numberFrom(
  stored: OutlookStoredSnapshot | undefined,
  index: OutlookIndex,
  label: OutlookLabel,
): OutlookShownNumber | undefined {
  const ix = stored?.indexes.find((i) => i.index === index);
  const lead = outlookLead(ix?.predictions ?? [], label, ix?.headline);
  if (!stored || !lead) return undefined;
  const { day, snapshot, receivedAt } = stored;
  const model = outlookModelNumber(ix, label);
  const counts = outlookSnapshotCounts(day, snapshot, label, receivedAt);
  return {
    label,
    snapshot,
    ...lead,
    receivedAt,
    counts,
    late:
      snapshot === 'preclose' &&
      counts &&
      Date.parse(receivedAt) > outlookReleaseAt(day, 'co').getTime(),
    ...(model ? { model } : {}),
  };
}

/**
 * The number shown per label for an index, each from the one run that releases it
 * (`OUTLOOK_RELEASED_BY`), with whether it arrived in time to count. A run that brought nothing
 * leaves its labels out: no other run stands in for it.
 */
export function outlookShownNumbers(
  snapshots: readonly OutlookStoredSnapshot[],
  index: OutlookIndex,
): OutlookShownNumber[] {
  return OUTLOOK_LABELS.flatMap((label) => {
    const n = numberFrom(
      snapshots.find((s) => s.snapshot === OUTLOOK_RELEASED_BY[label]),
      index,
      label,
    );
    return n ? [n] : [];
  });
}

export interface OutlookResultLine {
  /** Who said it: a frozen snapshot's lead number, or the owner's call. */
  who: OutlookSnapshot | 'call';
  source?: OutlookSource;
  pUp: number;
  hit: boolean | null;
}

/**
 * How a finished session's close-to-close numbers did for an index: each
 * snapshot's lead number that arrived in time, and the owner's call.
 */
export function outlookResultLines(
  outcome: OutlookOutcome,
  snapshots: readonly OutlookStoredSnapshot[],
  calls: readonly OutlookCall[],
): OutlookResultLine[] {
  const lines: OutlookResultLine[] = [];
  for (const snapshot of OUTLOOK_SNAPSHOTS) {
    const stored = snapshots.find((s) => s.snapshot === snapshot);
    const ix = stored?.indexes.find((i) => i.index === outcome.index);
    const lead = outlookLead(ix?.predictions ?? [], 'cc', ix?.headline);
    if (!stored || !lead) continue;
    if (!outlookSnapshotCounts(stored.day, snapshot, 'cc', stored.receivedAt)) continue;
    lines.push({ who: snapshot, ...lead, hit: outlookScore(lead.pUp, outcome.cc).hit });
  }
  const call = calls.find((c) => c.index === outcome.index);
  if (call) {
    const pUp = outlookCallPUp(call);
    lines.push({ who: 'call', pUp, hit: outlookScore(pUp, outcome.cc).hit });
  }
  return lines;
}

/** One series of a finished session: what happened, and who was right. */
export interface OutlookResultRow {
  label: OutlookLabel;
  ret: number;
  /** The headline number the card showed, if it arrived in time to count. */
  benchmark: { source: OutlookSource; pUp: number; hit: boolean | null } | null;
  /** The run that number came from; null without one. */
  run: OutlookSnapshot | null;
  /** The trained model's number from the same snapshot. */
  model: { pUp: number; hit: boolean | null } | null;
  /** The owner's call: scored on the day and after the open, not at the open. */
  call: { direction: 'up' | 'down'; confidence: number; hit: boolean | null } | null;
}

/**
 * How a finished session went for an index, one row per series in the card's order (owner's
 * card wording spec v1 §4; order co, oc, cc from row-label spec v2): the headline number that
 * arrived in time for it, the trained model's number beside it, and the call on the day and after
 * the open. Each number is the one the card released for its row. Sessions before `releasedOnceFrom`
 * (the first session with a pre-close number; null while there is none) had their rows from the
 * evening run too: those keep the number shown then, with `run` naming it. Display only: the
 * scores themselves are stored by the ML host.
 */
export function outlookResultRows(
  outcome: OutlookOutcome,
  snapshots: readonly OutlookStoredSnapshot[],
  calls: readonly OutlookCall[],
  releasedOnceFrom: string | null = null,
): OutlookResultRow[] {
  const once = releasedOnceFrom !== null && outcome.day >= releasedOnceFrom;
  const call = calls.find((c) => c.index === outcome.index);
  const rows: OutlookResultRow[] = [];
  for (const label of OUTLOOK_CARD_LABELS) {
    const ret = outlookReturn(outcome, label);
    if (ret === null) continue;
    const runs: OutlookSnapshot[] = [
      OUTLOOK_RELEASED_BY[label],
      ...(once ? [] : ['close' as const]),
    ];
    const n = runs
      .map((run) =>
        numberFrom(
          snapshots.find((s) => s.snapshot === run),
          outcome.index,
          label,
        ),
      )
      .find((x) => x?.counts);
    const modelP = n?.model?.pUp ?? null;
    rows.push({
      label,
      ret,
      benchmark: n ? { source: n.source, pUp: n.pUp, hit: outlookScore(n.pUp, ret).hit } : null,
      run: n?.snapshot ?? null,
      model: modelP === null ? null : { pUp: modelP, hit: outlookScore(modelP, ret).hit },
      call:
        call && label !== 'co'
          ? {
              direction: call.direction,
              confidence: call.confidence,
              hit: outlookScore(outlookCallPUp(call), ret).hit,
            }
          : null,
    });
  }
  return rows;
}

/**
 * The card's words for an established discovery rule, shown only on a day it fires (owner,
 * 2026-12-19): its name and side, its 2022-2024 test-period record and its live count.
 */
export function outlookRuleWords(rule: OutlookRule): { title: string; record: string } {
  const side = rule.direction === 'down' ? 'points to a lower close' : 'points to a higher close';
  const t = rule.testPeriod;
  const live =
    rule.live.days === 0
      ? 'Live: no scored days yet.'
      : `Live so far: ${rule.live.days} day${rule.live.days === 1 ? '' : 's'}, up on ${rule.live.upDays}.`;
  return {
    title: `${rule.name} (${side})`,
    record:
      `Test period 2022–2024: fired on ${t.days} days, up on ${t.upDays}; about ` +
      `${Math.round(t.expectedUpDays)} expected from the pre-market move. ${live}`,
  };
}
