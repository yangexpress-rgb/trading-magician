import { SAFETY_CLOSE_LABELS } from './safety-close';

/**
 * How a live cycle ended, from stored evidence only (cycle-records brief v0.2
 * §3.2). One resolver for every surface that shows a cycle record: the
 * strategy page's Trades, Execution › Cycles and Performance › Trades. When no
 * source says why, the answer is "Not recorded": nothing is guessed.
 */

export type CycleEndingCode =
  | 'condition'
  | 'rebalance'
  | 'time_stop'
  | 'atr_stop'
  | 'expected_move'
  | 'trailing_stop'
  | 'session_end'
  | 'strategy_trailing_stop'
  | 'option_target'
  | 'option_dte'
  | 'leg_failed'
  | 'closed_before_expiry'
  | 'expired_worthless'
  | 'assigned'
  | 'dividend_risk'
  | 'rolled'
  | 'called_away'
  | 'bought_back'
  | 'shares_sold'
  | 'block_target'
  | 'block_stop'
  | 'block_dte'
  | 'safety_close'
  | 'manual'
  | 'state_switch'
  | 'not_recorded';

export interface CycleEnding {
  code: CycleEndingCode;
  /** A few words, e.g. "Trailing stop (whole strategy)". */
  label: string;
  /** The stored sentence behind it, when there is one (a close reason, a switch's row). */
  detail: string | null;
}

/** What the database holds about a closed cycle's last closing order and the cycle itself. */
export interface CycleEndingEvidence {
  /** The fill that closed the cycle's last lot: `trade`, `expiry`, `assignment` or `exercise`. */
  closingFillKind?: string | null | undefined;
  /** That fill's order: who placed it (`strategy`, `user`, `system`) and in which phase. */
  closingSource?: string | null | undefined;
  closingPhase?: string | null | undefined;
  /** A safety close's or process block exit's reason in words (N306). */
  closeReason?: string | null | undefined;
  /** An options order's `optionDetail.lifecycle` (Expired worthless, Closed before expiry, Assigned). */
  lifecycle?: string | null | undefined;
  /** The order closed a contract for the strategy's roll rule (`optionDetail.roll`). */
  roll?: boolean | undefined;
  /** State machines: the transition whose cycle placed the closing order. */
  transition?:
    { toStateName: string; rowLabel: string | null; decidedOn: string | null } | null | undefined;
  /** Process runs: what became of the cycle's last sale (`wheel_sale.status`). */
  wheelStatus?: string | null | undefined;
  /** `strategy_cycle.state.exitReason`: why the last Exit round started, when not the condition. */
  exitReason?: string | null | undefined;
  /** The cycle has an Exit trigger event (`exit_trigger_event_id`). */
  exitTriggered?: boolean | undefined;
}

export const NOT_RECORDED: CycleEnding = {
  code: 'not_recorded',
  label: 'Not recorded',
  detail: null,
};

const EXIT_REASON_WORDS: Record<string, [CycleEndingCode, string]> = {
  rebalance: ['rebalance', 'Left the group: no longer selected'],
  time_stop: ['time_stop', 'Time stop'],
  atr_stop: ['atr_stop', 'ATR stop'],
  expected_move: ['expected_move', 'Beyond the expected move'],
  trailing_stop: ['trailing_stop', 'Trailing stop'],
  session_end: ['session_end', SAFETY_CLOSE_LABELS.session_end],
  strategy_trailing_stop: ['strategy_trailing_stop', SAFETY_CLOSE_LABELS.strategy_trailing_stop],
  option_target: ['option_target', 'Profit target'],
  option_dte: ['option_dte', 'Closed at its days to expiry'],
  closed_before_expiry: ['closed_before_expiry', SAFETY_CLOSE_LABELS.closed_before_expiry],
  expired_worthless: ['expired_worthless', SAFETY_CLOSE_LABELS.expired_worthless],
  assigned: ['assigned', SAFETY_CLOSE_LABELS.assigned],
  dividend_risk: ['dividend_risk', SAFETY_CLOSE_LABELS.dividend_risk],
};

const LIFECYCLE_WORDS: Record<string, CycleEndingCode> = {
  'Expired worthless': 'expired_worthless',
  'Closed before expiry': 'closed_before_expiry',
  Assigned: 'assigned',
};

const WHEEL_WORDS: Record<string, [CycleEndingCode, string]> = {
  expired: ['expired_worthless', 'Expired worthless'],
  assigned: ['assigned', 'Assigned'],
  called_away: ['called_away', 'Called away'],
  bought_back: ['bought_back', 'Bought back'],
  sold: ['shares_sold', 'Shares sold'],
};

/** A system close's reason: a process block exit (`blockExitReason`) or a safety close. */
function systemClose(reason: string): CycleEnding {
  if (reason.startsWith('Closed early:')) {
    if (/profit target of/.test(reason))
      return { code: 'block_target', label: 'Profit target', detail: reason };
    if (/'s stop fired/.test(reason)) return { code: 'block_stop', label: 'Stop', detail: reason };
    const days = /(\d+) days? before expiry/.exec(reason);
    if (days)
      return {
        code: 'block_dte',
        label: `Closed ${days[1]} day${days[1] === '1' ? '' : 's'} before expiry`,
        detail: reason,
      };
  }
  for (const [code, label] of Object.entries(SAFETY_CLOSE_LABELS)) {
    if (reason.startsWith(label)) return { code: code as CycleEndingCode, label, detail: reason };
  }
  // A combo close that fell back to closing each leg on its own (combos.ts): a few words, the
  // sentence in detail.
  if (/each leg closes on its own/.test(reason))
    return { code: 'safety_close', label: 'Closed leg by leg', detail: reason };
  const head = reason.split(':')[0]?.trim();
  return { code: 'safety_close', label: head || 'Safety close', detail: reason };
}

/**
 * Resolves a closed cycle's ending (brief v0.2 §3.2). The closing order is
 * read first, by its `close_reason`, never by `source` alone: process block
 * exits and safety closes share `source = 'system'`. Then the cycle's own
 * stored reasons. "Exercised" is not a live ending: an exercise fill shows
 * "Not recorded".
 */
export function resolveCycleEnding(e: CycleEndingEvidence): CycleEnding {
  if (e.closingFillKind === 'expiry')
    return {
      code: 'expired_worthless',
      label: SAFETY_CLOSE_LABELS.expired_worthless,
      detail: e.closeReason ?? null,
    };
  if (e.closingFillKind === 'assignment')
    return { code: 'assigned', label: SAFETY_CLOSE_LABELS.assigned, detail: e.closeReason ?? null };
  if (e.closingFillKind === 'exercise') return NOT_RECORDED;

  if (e.closingSource === 'user')
    return {
      code: 'manual',
      label: 'Closed by you',
      detail:
        e.closingPhase === 'flatten'
          ? 'You closed what the stopped run still held, from Execution.'
          : null,
    };

  const life = e.lifecycle ? LIFECYCLE_WORDS[e.lifecycle] : undefined;
  if (life && e.lifecycle) return { code: life, label: e.lifecycle, detail: e.closeReason ?? null };
  if (e.roll)
    return { code: 'rolled', label: SAFETY_CLOSE_LABELS.rolled, detail: e.closeReason ?? null };
  if (e.closingSource === 'system' && e.closeReason) return systemClose(e.closeReason);

  if (e.transition)
    return {
      code: 'state_switch',
      label: `Switched to ${e.transition.toStateName}`,
      detail:
        [
          e.transition.rowLabel ? `${e.transition.rowLabel} won` : null,
          e.transition.decidedOn ? `on the close of ${e.transition.decidedOn}` : null,
        ]
          .filter(Boolean)
          .join(' ') || null,
    };

  const wheel = e.wheelStatus ? WHEEL_WORDS[e.wheelStatus] : undefined;
  if (wheel) return { code: wheel[0], label: wheel[1], detail: null };

  const why = e.exitReason ? EXIT_REASON_WORDS[e.exitReason] : undefined;
  if (why) return { code: why[0], label: why[1], detail: null };
  if (e.exitTriggered) return { code: 'condition', label: 'Exit condition', detail: null };
  return NOT_RECORDED;
}
