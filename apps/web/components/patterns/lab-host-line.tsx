import type { LabHostCandidate, LabStatusArtifact } from '@tm/db';
import { formatDateTime, type DisplayPreferences, type LabHostState } from '@tm/domain';
import { Alert } from '@tm/ui';

function ago(iso: string, now: Date): string {
  const min = Math.max(0, Math.round((now.getTime() - new Date(iso).getTime()) / 60_000));
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

/** The one-line ML host state, read only from what the host last sent (N740). */
export function hostLine(
  state: LabHostState,
  host: LabHostCandidate | undefined,
  latest: LabStatusArtifact | undefined,
  now: Date,
  prefs: DisplayPreferences,
): { tone: 'ok' | 'warn' | 'info'; text: string } {
  const where = host ? `${host.platform}, companion ${host.version}` : '';
  if (state === 'online' && host)
    return {
      tone: 'ok',
      text: `ML host online (${where}). Last check-in ${ago(host.seenAt, now)}.`,
    };
  if (state === 'offline' && host) {
    const shown = latest
      ? `showing the last results it sent, ${formatDateTime(latest.receivedAt, prefs)}`
      : 'it has sent no results yet';
    return {
      tone: 'warn',
      text: `ML host offline since its last check-in ${ago(host.seenAt, now)} — ${shown}. Nothing new is computed until it wakes up. Trading is unaffected.`,
    };
  }
  if (latest)
    return {
      tone: 'warn',
      text: `No computer is the ML host now — showing the last results, ${formatDateTime(latest.receivedAt, prefs)}. Trading is unaffected.`,
    };
  return {
    tone: 'info',
    text: 'No ML host yet. Pattern Lab runs on the computer that keeps the research data: the first paired Local Companion that reports in becomes the ML host.',
  };
}

/**
 * The host line and the "research storage isn't reachable" alert, on both the
 * Daily outlook and Discovery tabs, since both depend on the ML host (tabs
 * spec v1, item 3). The full host table stays under Discovery › Advanced.
 */
export function LabHostAlerts({
  state,
  line,
  unreachable,
}: {
  state: LabHostState;
  line: { tone: 'ok' | 'warn' | 'info'; text: string };
  unreachable: boolean;
}) {
  return (
    <>
      <div data-testid="lab-host-line" data-state={state}>
        <Alert tone={line.tone}>{line.text}</Alert>
      </div>
      {unreachable && (
        <Alert tone="warn">
          Research storage isn&rsquo;t reachable right now, so the last results can&rsquo;t be
          shown. Trading is unaffected.
        </Alert>
      )}
    </>
  );
}
