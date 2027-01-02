/**
 * N1005 (ADR 0266): which parts of bracket execution are built and tested (spec v0.3
 * section 14). Until every part a strategy's bracket settings need is built, a back test of it
 * is refused, before anything is loaded, wherever it starts or runs: Start and Mass Test
 * (startBacktest), Railway's and the Studio's work packages (buildWorkPackage, runWorkPackage).
 * Otherwise it would run the old order rules and report them as the bracket's. The engine's own
 * `simulate` is not guarded, so synthetic fixtures and component tests still run.
 *
 * Each PR that completes a part turns it on here, with its acceptance tests.
 */
export const BRACKET_PARTS_BUILT = {
  /** 3a-1: the pinned research costs. */
  costs: true,
  /** 3a-2: total, reserved and available cash; reservations at U; sizing. */
  ledger: false,
  /** 3a-3: the entry at U on the next bar only, partial fills, minimum shares. */
  entry: false,
  /** 3a-4: protective orders outside Check Exit, the bar sequence and the volume pool. */
  protection: false,
  /** 3a-5: the scheduled exit and realized R. */
  scheduledExit: false,
  /** 3a-5: the profit-take, when the rules have one. */
  profitTake: false,
  /** 3a-5: the trailing stop, when the rules have one. */
  trail: false,
} as const;

export type BracketPart = keyof typeof BRACKET_PARTS_BUILT;

interface BracketRules {
  bracket?: { protection: { profitTake?: unknown; trail?: unknown } } | undefined;
}

/** The parts a strategy's bracket settings need. */
export function bracketPartsNeeded(def: BracketRules | undefined): BracketPart[] {
  const b = def?.bracket;
  if (!b) return [];
  const parts: BracketPart[] = ['costs', 'ledger', 'entry', 'protection', 'scheduledExit'];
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
  return `This strategy uses bracket execution, which isn't finished yet. Still being built (Phase 3a): ${missing
    .map((p) => PART_WORDS[p])
    .join(
      ', ',
    )}. A back test would run the old order rules instead and report them as the bracket's, so none was run.`;
}
