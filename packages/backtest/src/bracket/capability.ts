/**
 * N1005 (ADR 0266): which parts of bracket execution are built and tested (spec v0.3
 * section 14). Until every part a strategy's bracket settings need is built, a back test of it
 * is refused, before anything is loaded, wherever it starts or runs: Start and Mass Test
 * (startBacktest), Railway's and the Studio's work packages (buildWorkPackage, runWorkPackage).
 * Otherwise it would run the old order rules and report them as the bracket's. The engine's own
 * `simulate` is not guarded, so synthetic fixtures and component tests still run.
 *
 * Each PR that completes a part turns it on here, with its acceptance tests. Phase 3a built the
 * execution parts as tested components (`runBracket`); Phase 3b feeds them and wires them in.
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
   * Phase 3b: the hourly features that feed the execution (Wilder ATR14, the frozen stop, the
   * EMA20 trailing level, the qualifying-stock ranking) and the wiring of `runBracket` into a
   * back test. Until then no bracket strategy can be back tested.
   */
  features: false,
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
  features: 'the hourly signals, frozen stop and trailing level, and running it in a back test',
};

/**
 * Why a back test of this strategy can't run yet, or undefined when it can (every strategy
 * without bracket settings, and a bracket strategy once all its parts are built).
 */
export function bracketCapabilityProblem(
  def: BracketRules | undefined,
  built: Readonly<Record<BracketPart, boolean>> = BRACKET_PARTS_BUILT,
): string | undefined {
  const missing = bracketPartsNeeded(def).filter((p) => !built[p]);
  if (missing.length === 0) return undefined;
  return `This strategy uses bracket execution, which isn't finished yet. Still being built: ${missing
    .map((p) => PART_WORDS[p])
    .join(
      ', ',
    )}. A back test would run the old order rules instead and report them as the bracket's, so none was run.`;
}
