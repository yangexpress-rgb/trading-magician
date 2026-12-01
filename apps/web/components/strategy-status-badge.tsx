import { DISPLAY_STATUS_LABELS, type DisplayStatus } from '@tm/domain';
import { Badge, type Tone } from '@tm/ui';

const TONES: Record<DisplayStatus, Tone> = {
  created: 'neutral',
  under_testing: 'info',
  // Started, but nothing trades until Confirm Start (N462).
  awaiting_confirmation: 'info',
  actively_executing: 'ok',
  off: 'warn',
};

/**
 * Business status (§6.3), always as text plus icon. Pass the displayed status
 * (N462), so a run still waiting on Confirm Start never reads as executing.
 */
export function StrategyStatusBadge({ status }: { status: DisplayStatus }) {
  return <Badge tone={TONES[status]}>{DISPLAY_STATUS_LABELS[status]}</Badge>;
}
