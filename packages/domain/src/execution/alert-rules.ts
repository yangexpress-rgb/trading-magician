import Decimal from 'decimal.js';

/**
 * Error & notification rules (brief v0.2; N605–N608, ADR 0159). A rule is data:
 * a Notification condition set and a Hard-error condition set over named
 * readings, each set's comparisons ANDed, with an optional "held for at least"
 * duration. This module is the pure part: whether a set matches, the band a
 * rule is in, and what one evaluation does to the rule's stored state.
 */

/** The readings a rule can compare (§2). */
export const RULE_READINGS = ['books_pct', 'invested_pct', 'reserved_pct'] as const;
export type RuleReading = (typeof RULE_READINGS)[number];

export const RULE_READING_TEXT: Record<RuleReading, { name: string; detail: string }> = {
  books_pct: {
    name: 'books',
    detail:
      "Books %: the current book equity (cash plus holdings, marked ones at their mark) of every active run on the account (running, paused or awaiting confirmation) as a share of the broker's equity.",
  },
  invested_pct: {
    name: 'invested',
    detail:
      "Invested %: the broker's long market value plus short market value as a share of its equity (the Accounts card's Exposure). Sold options count at their premium, so an account of sold puts reads lightly invested while most of its cash is spoken for.",
  },
  reserved_pct: {
    name: 'reserved',
    detail:
      "Reserved %: the app's options reserve (open and staged) as a share of the broker's equity.",
  },
};

export const RULE_OPS = ['gt', 'gte', 'lt', 'lte'] as const;
export type RuleOp = (typeof RULE_OPS)[number];

export interface RuleCondition {
  reading: RuleReading;
  op: RuleOp;
  /** The threshold, in the reading's unit (percent for the % readings). */
  value: string;
}

export interface ConditionSet {
  conditions: RuleCondition[];
  /** The set matches only after holding continuously this long. */
  durationSec?: number | undefined;
}

export type RuleConsequence = 'hold_entries' | 'pause_runs';
export type RuleBand = 'none' | 'notification' | 'hard';
export type IncidentBand = Exclude<RuleBand, 'none'>;

export interface AlertRuleDefinition {
  notify: ConditionSet | null;
  hard: ConditionSet | null;
  consequence: RuleConsequence;
  autoClose: boolean;
}

/** Readings for one evaluation; a missing one is unknown. */
export type RuleReadings = Partial<Record<RuleReading, string>>;

/** A dismissed Notification re-arms after the band is None this many evaluations in a row (§5). */
export const REARM_EVALUATIONS = 2;

/** The seed rule "Books over the account" with Yong's thresholds (§6). */
export const BOOKS_OVER_ACCOUNT = {
  key: 'books_over_account',
  name: 'Books over the account',
  description:
    "The strategies' books on an account are far more than the account holds while much of it is already invested, so their orders can ask for more than the broker will fill.",
  scope: 'account' as const,
  definition: {
    notify: {
      conditions: [
        { reading: 'invested_pct', op: 'gt', value: '50' },
        { reading: 'books_pct', op: 'gt', value: '200' },
      ],
    },
    hard: {
      conditions: [
        { reading: 'invested_pct', op: 'gt', value: '80' },
        { reading: 'books_pct', op: 'gt', value: '150' },
      ],
    },
    consequence: 'hold_entries',
    autoClose: false,
  } satisfies AlertRuleDefinition,
};

function compare(value: Decimal, op: RuleOp, threshold: Decimal): boolean {
  switch (op) {
    case 'gt':
      return value.gt(threshold);
    case 'gte':
      return value.gte(threshold);
    case 'lt':
      return value.lt(threshold);
    case 'lte':
      return value.lte(threshold);
  }
}

/** Whether every comparison holds now; undefined when a reading it needs is unknown. */
export function setMatchesNow(
  set: ConditionSet | null,
  readings: RuleReadings,
): boolean | undefined {
  if (!set || set.conditions.length === 0) return false;
  let all = true;
  for (const c of set.conditions) {
    const v = readings[c.reading];
    if (v === undefined) return undefined;
    if (!compare(new Decimal(v), c.op, new Decimal(c.value))) all = false;
  }
  return all;
}

/** The readings a rule needs, both sets together. */
export function readingsUsed(def: AlertRuleDefinition): RuleReading[] {
  const out = new Set<RuleReading>();
  for (const s of [def.notify, def.hard]) for (const c of s?.conditions ?? []) out.add(c.reading);
  return [...out];
}

/** What the engine stores per rule and subject (§3). */
export interface RuleState {
  band: RuleBand;
  /** Since when each set has matched without a break, epoch ms. */
  notifySince?: number | undefined;
  hardSince?: number | undefined;
  /** A person dismissed the Notification; it re-arms after None twice in a row. */
  dismissed: boolean;
  noneStreak: number;
  /** The rule's incident still open for this subject, with its band. */
  open?: { incidentId: string; band: IncidentBand } | undefined;
  /** The last incident, so a dismissed one can re-open in place when it escalates. */
  lastIncidentId?: string | undefined;
}

export type RuleAction =
  | { kind: 'none' }
  | { kind: 'open'; band: IncidentBand }
  | { kind: 'reopen'; incidentId: string; band: 'hard' }
  | { kind: 'escalate'; incidentId: string }
  | { kind: 'auto_close'; incidentId: string };

export type RuleStep =
  | { kind: 'skip'; missing: RuleReading[] }
  | { kind: 'judged'; band: RuleBand; state: RuleState; action: RuleAction };

/**
 * One evaluation (§5). Unknown readings change nothing. A Hard error never
 * closes on its own unless the rule auto-closes; a Notification a person
 * dismissed stays quiet until the band has been None twice in a row, but a
 * crossing into the Hard set re-opens it as a Hard error at once.
 */
export function ruleStep(
  def: AlertRuleDefinition,
  state: RuleState,
  readings: RuleReadings,
  now: number,
): RuleStep {
  const missing = readingsUsed(def).filter((r) => readings[r] === undefined);
  if (missing.length > 0) return { kind: 'skip', missing };
  const n = setMatchesNow(def.notify, readings) === true;
  const h = setMatchesNow(def.hard, readings) === true;
  const notifySince = n ? (state.notifySince ?? now) : undefined;
  const hardSince = h ? (state.hardSince ?? now) : undefined;
  const held = (since: number | undefined, set: ConditionSet | null) =>
    since !== undefined && now - since >= (set?.durationSec ?? 0) * 1000;
  const band: RuleBand = held(hardSince, def.hard)
    ? 'hard'
    : held(notifySince, def.notify)
      ? 'notification'
      : 'none';
  const noneStreak = band === 'none' ? state.noneStreak + 1 : 0;
  const dismissed = state.dismissed && noneStreak < REARM_EVALUATIONS;
  const next: RuleState = { ...state, band, notifySince, hardSince, noneStreak, dismissed };

  let action: RuleAction = { kind: 'none' };
  const open = state.open;
  if (open) {
    if (open.band === 'notification' && band === 'hard') {
      action = { kind: 'escalate', incidentId: open.incidentId };
      next.open = { incidentId: open.incidentId, band: 'hard' };
    } else if (band === 'none' && def.autoClose) {
      action = { kind: 'auto_close', incidentId: open.incidentId };
      next.open = undefined;
    }
  } else if (band === 'hard') {
    // Escalation beats dismissal: a dismissed Notification re-opens as a Hard error.
    action =
      state.dismissed && state.lastIncidentId
        ? { kind: 'reopen', incidentId: state.lastIncidentId, band: 'hard' }
        : { kind: 'open', band: 'hard' };
    next.dismissed = false;
  } else if (band === 'notification' && !dismissed) {
    action = { kind: 'open', band: 'notification' };
  }
  return { kind: 'judged', band, state: next, action };
}

/** Whether a Hard error's conditions still hold on these readings (resolve refusal, §5). */
export function hardStillHolds(def: AlertRuleDefinition, readings: RuleReadings): boolean {
  return setMatchesNow(def.hard, readings) === true;
}

const OP_TEXT: Record<RuleOp, string> = {
  gt: 'over',
  gte: 'at least',
  lt: 'under',
  lte: 'at most',
};

const pct = (v: string) => `${new Decimal(v).toDecimalPlaces(1).toString()}%`;

/** "invested is over 80% and books are over 150%" (§3, plain language). */
export function conditionSetText(set: ConditionSet | null): string | null {
  if (!set || set.conditions.length === 0) return null;
  const parts = set.conditions.map(
    (c) =>
      `${RULE_READING_TEXT[c.reading].name} ${c.reading === 'books_pct' ? 'are' : 'is'} ${OP_TEXT[c.op]} ${pct(c.value)}`,
  );
  const words = parts.join(' and ');
  const d = set.durationSec ?? 0;
  return d > 0 ? `${words} for at least ${durationWords(d)}` : words;
}

function durationWords(sec: number): string {
  if (sec % 3600 === 0) return `${sec / 3600} h`;
  if (sec % 60 === 0) return `${sec / 60} min`;
  return `${sec} s`;
}

/** "85% invested and 160% books" for the readings a rule uses. */
export function readingsText(def: AlertRuleDefinition, readings: RuleReadings): string {
  return readingsUsed(def)
    .map((r) =>
      readings[r] === undefined
        ? `${RULE_READING_TEXT[r].name} unknown`
        : `${pct(readings[r])} ${RULE_READING_TEXT[r].name}`,
    )
    .join(' and ');
}

/**
 * How old broker figures may be before a reading from them is unknown (§2):
 * two poll intervals, 10 minutes in the regular session and 30 outside it.
 */
export function brokerFiguresStaleAfterMs(inSession: boolean): number {
  return inSession ? 10 * 60_000 : 30 * 60_000;
}
