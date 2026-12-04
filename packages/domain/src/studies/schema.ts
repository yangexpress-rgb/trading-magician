import { z } from 'zod';

/**
 * Study records (brief v0.2, N568, ADR 0156): the shape of the two uploads a
 * study sends through the Local Companion's channel. "register" locks the
 * hypothesis and the pass bar before the run; "results" brings the numbers
 * after it. The cloud stamps the registration, never lets the bar change, and
 * recomputes the verdict from the bar and the unrounded actuals (§6.2).
 */

const text = (max: number) => z.string().trim().min(1).max(max);
/** Markdown for the free-text sections (§6.1). */
const md = z.string().max(20_000);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const instant = z.iso.datetime({ offset: true });
/** A key into a scope's actuals, such as `raw_gap`. */
const actualKey = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);

/** How an actual compares with its bound. Inclusive comparisons forgive float noise (1e-12). */
export const COMPARATORS = ['>=', '>', '<=', '<'] as const;
export type Comparator = (typeof COMPARATORS)[number];

/** How a number reads on the page; the stored number is never rounded (§3.6). */
export const STUDY_UNITS = ['pct', 'ratio', 't', 'count', 'number'] as const;
export type StudyUnit = (typeof STUDY_UNITS)[number];

const ruleBase = {
  id: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/),
  /** The condition in plain words, as registered. */
  label: text(200),
};

/**
 * §6.2's three rule types.
 * - threshold: an actual against a bound (raw gap ≥ 0.10%; t ≥ 2).
 * - ratio: one actual divided by another, against a bound (controlled ÷ raw ≥ 0.5). A ratio is
 *   a share of its denominator, so it is computed only when the denominator is above zero;
 *   otherwise it is "not computed" and the condition is not met.
 * - direction: a strict sign test, actual > 0.
 */
export const BarRule = z.discriminatedUnion('type', [
  z.object({
    ...ruleBase,
    type: z.literal('threshold'),
    actual: actualKey,
    op: z.enum(COMPARATORS),
    bound: z.number().finite(),
    unit: z.enum(STUDY_UNITS),
  }),
  z.object({
    ...ruleBase,
    type: z.literal('ratio'),
    numerator: actualKey,
    denominator: actualKey,
    op: z.enum(COMPARATORS),
    bound: z.number().finite(),
  }),
  z.object({
    ...ruleBase,
    type: z.literal('direction'),
    actual: actualKey,
  }),
]);
export type BarRule = z.infer<typeof BarRule>;

/**
 * The pass bar. `scopes` are the horizons (or other cuts) the conditions are judged at; a bar
 * with a single scope has one. `within` combines the conditions at one scope, `across` combines
 * the scopes (STUDY-1: all conditions met at either horizon = within all, across any).
 */
export const PassBar = z
  .object({
    scopes: z
      .array(z.object({ id: z.string().regex(/^[a-z0-9][a-z0-9_]{0,19}$/), label: text(40) }))
      .min(1)
      .max(12),
    conditions: z.array(BarRule).min(1).max(20),
    within: z.enum(['all', 'any']),
    across: z.enum(['all', 'any']),
    /** How each actual reads on the page (display only), e.g. raw_gap: pct. */
    units: z.record(actualKey, z.enum(STUDY_UNITS)).optional(),
    /** The bar in the registered words, shown beside the rules. */
    statement: text(2_000),
  })
  .superRefine((bar, ctx) => {
    const unique = (ids: string[], what: string) => {
      if (new Set(ids).size !== ids.length)
        ctx.addIssue({ code: 'custom', message: `Duplicate ${what} ids` });
    };
    unique(
      bar.scopes.map((s) => s.id),
      'scope',
    );
    unique(
      bar.conditions.map((c) => c.id),
      'condition',
    );
  });
export type PassBar = z.infer<typeof PassBar>;

/** Every actual a scope holds: unrounded; null when the study could not compute it. */
export const ScopeActuals = z.record(actualKey, z.number().finite().nullable());
export type ScopeActuals = z.infer<typeof ScopeActuals>;
export const BarActuals = z.record(z.string(), ScopeActuals);
export type BarActuals = z.infer<typeof BarActuals>;

export const STUDY_KEY = z.string().regex(/^[a-z0-9][a-z0-9-]{2,79}$/);

/** The "register" upload (§6.1): sent before the run. */
export const StudyRegisterUpload = z.object({
  /** The study's own stable name; the cloud assigns STUDY-n to it on first registration. */
  key: STUDY_KEY,
  title: text(200),
  universe: text(300),
  window: text(200),
  hypothesis: z.object({ claim: md, mechanism: md, source: md }),
  test: z.object({
    event: md,
    rule: md,
    horizons: md,
    controls: md,
    costs: md,
    significance: md,
  }),
  bar: PassBar,
  /** What the study expects of its data, before the run (§3.4). */
  keyDataExpectations: md.optional(),
  /** Words the study must use when it names its signal (e.g. "proxy"), shown on the page. */
  requiredWording: md.optional(),
  /** True when execution has begun (status Running). Repeating "register" may only set this. */
  running: z.boolean().optional(),
  /**
   * A study registered outside the app before records existed (a backfill): where and when the
   * bar was first fixed. The cloud's own timestamp is still the registration time it shows.
   */
  priorRegistration: z.object({ date: day, source: text(500) }).optional(),
});
export type StudyRegisterUpload = z.infer<typeof StudyRegisterUpload>;

export const StudyTable = z.object({
  title: text(200),
  /** Primary or secondary, exactly as registered (§3.6). */
  role: z.enum(['primary', 'secondary']),
  note: md.optional(),
  columns: z
    .array(
      z.object({
        label: text(80),
        unit: z.enum([...STUDY_UNITS, 'text']),
        /** Decimal places for display only. */
        places: z.number().int().min(0).max(6).optional(),
      }),
    )
    .min(1)
    .max(12),
  rows: z.array(z.array(z.union([z.string().max(300), z.number().finite(), z.null()]))).max(200),
});
export type StudyTable = z.infer<typeof StudyTable>;

const fact = z.object({ label: text(200), value: text(300), note: md.optional() });

/** The "results" upload (§6.1): sent after the run. */
export const StudyResultsUpload = z.discriminatedUnion('outcome', [
  z.object({
    key: STUDY_KEY,
    outcome: z.literal('completed'),
    /** The bar as the study code saw it. When present it must equal the locked bar exactly. */
    bar: z.unknown().optional(),
    /** The verdict the study code computed; the cloud refuses the upload if its own differs. */
    verdict: z.enum(['met', 'not_met']),
    /** Optional per-condition flags from the study code, cross-checked the same way. */
    conditions: z.record(z.string(), z.record(z.string(), z.boolean())).optional(),
    actuals: BarActuals,
    ranAt: day,
    completedAt: day,
    keyData: z.object({ facts: z.array(fact).max(40), notes: md.optional() }),
    execution: z.object({
      where: z.enum(['companion', 'cloud']),
      summary: md,
      phases: z
        .array(z.object({ label: text(200), prs: z.array(z.number().int().positive()).max(20) }))
        .max(20),
      deviations: z.array(z.object({ deviation: md, handling: md })).max(30),
      artefacts: md.optional(),
    }),
    tables: z.array(StudyTable).max(30),
    /**
     * Lines added after registration and before results (§3.3), each judged on its own against
     * the locked bar's rules; never merged into the registered bar.
     */
    additions: z
      .array(
        z.object({
          label: text(200),
          addedAt: day,
          addedBy: text(200),
          actuals: BarActuals,
          verdict: z.enum(['met', 'not_met']),
        }),
      )
      .max(20),
    conclusion: z.object({
      finding: text(300),
      interpretation: md,
      consequences: md,
      reaskIf: md,
    }),
    provenance: z.object({
      factors: z.array(text(80)).max(40),
      scans: z.array(z.uuid()).max(40),
      strategies: z.array(text(40)).max(40),
      theories: z.array(text(40)).max(40),
      documents: z.array(z.object({ title: text(200), url: z.url() })).max(20),
      prs: z
        .array(z.object({ number: z.number().int().positive(), mergedAt: instant.optional() }))
        .max(40),
      designRefs: z.array(text(40)).max(40).optional(),
      ranBy: text(200),
      reviewedBy: text(200),
    }),
  }),
  z.object({
    key: STUDY_KEY,
    outcome: z.literal('not_run'),
    reason: text(2_000),
  }),
]);
export type StudyResultsUpload = z.infer<typeof StudyResultsUpload>;
