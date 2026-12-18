import type {
  ExecutionStatusDto,
  IncidentDto,
  IncidentKindDto,
  RuntimeSummaryDto,
} from '@tm/contracts';

/**
 * "Needs your decision" (mobile cockpit brief v0.2 §2.3): what waits on the
 * person, composed from the execution status the app already reads. The Home
 * badge counts these rows.
 */

/** Incidents that are decisions. */
export const DECISION_KINDS: readonly IncidentKindDto[] = [
  'reconciliation_mismatch',
  'repeated_rejects',
  'broker_disconnected',
  'safety_close',
  'account_daily_loss',
  'account_drawdown',
];

/** Feed incidents close themselves; they count only once open this long. */
export const FEED_KINDS: readonly IncidentKindDto[] = ['stale_data', 'feed_loss', 'account_feed'];
export const FEED_GRACE_MS = 5 * 60_000;

// The four account_* warnings show on their account card, never here.

/** The pause reason the all-accounts kill switch gives every run it pauses. */
export const KILL_SWITCH_REASON = 'Kill switch engaged';

export type Decision =
  | { kind: 'halted'; key: 'halted'; at: string; reason: string | null; paused: number }
  | {
      kind: 'incident';
      key: string;
      incident: IncidentDto;
      /** The runs this incident paused, named in its one row. */
      paused: RuntimeSummaryDto[];
    }
  | { kind: 'paused'; key: string; runtime: RuntimeSummaryDto }
  | { kind: 'confirm'; key: string; runtime: RuntimeSummaryDto };

export function decisions(status: ExecutionStatusDto, now: number = Date.now()): Decision[] {
  const out: Decision[] = [];
  const explained = new Set<string>();
  const live = status.runtimes.filter((r) => r.status !== 'stopped');
  // All trading paused is one row, not one per run it paused.
  if (status.halted) {
    const held = live.filter((r) => r.status === 'paused' && r.pauseReason === KILL_SWITCH_REASON);
    for (const r of held) explained.add(r.id);
    out.push({
      kind: 'halted',
      key: 'halted',
      at: status.halted.at,
      reason: status.halted.reason,
      paused: held.length,
    });
  }
  for (const incident of status.incidents) {
    const isDecision = DECISION_KINDS.includes(incident.kind);
    const isLongFeed =
      FEED_KINDS.includes(incident.kind) && now - Date.parse(incident.openedAt) >= FEED_GRACE_MS;
    if (!isDecision && !isLongFeed) continue;
    // A run an incident paused carries the incident's summary as its reason.
    const paused = live.filter(
      (r) =>
        r.status === 'paused' &&
        (r.id === incident.runtimeId ||
          (r.pauseReason !== null && r.pauseReason === incident.summary)),
    );
    for (const r of paused) explained.add(r.id);
    out.push({ kind: 'incident', key: `incident:${incident.id}`, incident, paused });
  }
  for (const r of live) {
    if (r.status === 'paused' && !explained.has(r.id)) {
      out.push({ kind: 'paused', key: `paused:${r.id}`, runtime: r });
    } else if (r.status === 'running' && r.awaitingConfirmation) {
      out.push({ kind: 'confirm', key: `confirm:${r.id}`, runtime: r });
    }
  }
  return out;
}
