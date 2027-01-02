import {
  hasComparisons,
  hasOptionLegs,
  scheduleBarMinutes,
  scheduleOf,
  type StrategyDefinition,
} from '@tm/domain';

/**
 * N1005 (ADR 0266): which parts of bracket execution are built and tested (spec v0.3
 * section 14). Until every part a strategy's bracket settings need is built, a back test of it
 * is refused, before anything is loaded, wherever it starts or runs: Start and Mass Test
 * (startBacktest), Railway's and the Studio's work packages (buildWorkPackage, runWorkPackage).
 * Otherwise it would run the old order rules and report them as the bracket's. The engine's own
 * `simulate` is not guarded, so synthetic fixtures and component tests still run.
 *
 * Each PR that completes a part turns it on here, with its acceptance tests. Since 3a-5 every part
 * is built, and `simulate` runs bracket strategies through `simulateBracket`.
 *
 * The guard also refuses the strategy shapes bracket execution hasn't been built or tested for
 * (`bracketShapeProblem`): only the two tested profiles, long, one stock-buying Entry leg, an
 * hourly Check Entry, and nothing in Exit when that the bracket would silently ignore.
 */
export const BRACKET_PARTS_BUILT = {
  /** 3a-1: the pinned research costs. */
  costs: true,
  /** 3a-2: total, reserved and available cash; reservations at U; sizing. */
  ledger: true,
  /** 3a-3: the entry at U on the next bar only, partial fills, minimum shares. */
  entry: true,
  /** 3a-4: protective orders outside Check Exit, the bar sequence and the volume pool. */
  protection: true,
  /** 3a-5: the session-20 exit and realized R. */
  scheduledExit: true,
  /** 3a-4: the profit-take orders, when the rules have one. */
  profitTake: true,
  /** 3a-4 and 3a-5: the trail's ratchet, when the rules have one. */
  trail: true,
  /**
   * 3a-5: the hourly features that feed the execution (Wilder ATR14, the frozen stop, the EMA20
   * trailing level) and `runBracket` inside every back-test path (`simulateBracket`).
   */
  features: true,
} as const;

export type BracketPart = keyof typeof BRACKET_PARTS_BUILT;

interface BracketRules {
  bracket?: { protection: { profitTake?: unknown; trail?: unknown } } | undefined;
}

/** The parts a strategy's bracket settings need. */
export function bracketPartsNeeded(def: BracketRules | undefined): BracketPart[] {
  const b = def?.bracket;
  if (!b) return [];
  const parts: BracketPart[] = [
    'costs',
    'ledger',
    'entry',
    'protection',
    'scheduledExit',
    'features',
  ];
  if (b.protection.profitTake) parts.push('profitTake');
  if (b.protection.trail) parts.push('trail');
  return parts;
}

const PART_WORDS: Record<BracketPart, string> = {
  costs: 'pinned costs',
  ledger: 'cash reservations and sizing',
  entry: 'the entry at the maximum price',
  protection: 'the protective stop',
  scheduledExit: 'the scheduled exit',
  profitTake: 'the profit-take',
  trail: 'the trailing stop',
  features: 'the hourly frozen stop and trailing level, and running it in a back test',
};

/**
 * Why a back test of this strategy can't run yet, or undefined when it can (every strategy
 * without bracket settings, and a bracket strategy once all its parts are built).
 */
export function bracketCapabilityProblem(
  def: BracketRules | StrategyDefinition | undefined,
  built: Readonly<Record<BracketPart, boolean>> = BRACKET_PARTS_BUILT,
): string | undefined {
  const missing = bracketPartsNeeded(def).filter((p) => !built[p]);
  if (missing.length === 0)
    return def && 'entry' in def ? bracketShapeProblem(def as StrategyDefinition) : undefined;
  return `This strategy uses bracket execution, which isn't finished yet. Still being built: ${missing
    .map((p) => PART_WORDS[p])
    .join(
      ', ',
    )}. A back test would run the old order rules instead and report them as the bracket's, so none was run.`;
}

const SHAPE =
  'Bracket execution is built and tested only for hourly, long, single-leg stock strategies';

/**
 * Why bracket execution can't run this strategy as saved, or undefined when it can. Each refusal
 * names a setting bracket execution would otherwise ignore or hasn't been tested with.
 */
export function bracketShapeProblem(def: StrategyDefinition): string | undefined {
  const b = def.bracket;
  if (!b) return undefined;
  const p = b.protection;
  const profile =
    !p.profitTake && !p.trail ? 'frozen_stop' : p.profitTake && p.trail ? 'scale_out_trail' : null;
  const problems: string[] = [];
  if (!profile)
    problems.push(
      'its protection is neither the frozen-stop profile nor the scale-out-and-trail profile',
    );
  const legs = def.entry.orders;
  if (legs.length !== 1 || legs[0]?.side !== 'buy')
    problems.push('Entry must have exactly one buy leg');
  if (hasOptionLegs(def)) problems.push('it trades options');
  if (def.process) problems.push('it is an options process');
  if ((def.groups?.length ?? 0) > 0) problems.push('it has more than one entry group');
  if (scheduleBarMinutes(scheduleOf(def)) !== 60) problems.push('Check Entry is not every hour');
  if (hasComparisons(def.exit.condition) || (def.exit.rules?.length ?? 0) > 0)
    problems.push('Exit when has conditions or rules, which the bracket would not use');
  if (def.execution.flattenAtSessionEnd) problems.push('it flattens at the session end');
  if (def.risk.trailingStopPct) problems.push('it has a strategy trailing stop');
  if (problems.length === 0) return undefined;
  return `${SHAPE}: ${problems.join('; ')}. No back test was run.`;
}
