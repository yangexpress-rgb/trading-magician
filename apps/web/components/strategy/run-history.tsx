import type { RunHistoryEntryDto } from '@tm/contracts';

type Entry = Pick<
  RunHistoryEntryDto,
  'kind' | 'by' | 'accountName' | 'canceledOrders' | 'reason' | 'acknowledged'
>;

const VERBS: Record<Entry['kind'], string> = {
  started: 'Started',
  paused: 'Paused',
  kept_paused: 'Kept paused',
  unpaused: 'Unpaused',
  resumed: 'Resumed',
  stopped: 'Stopped',
};

/** "Paused on Alpaca paper ••••4BD4" (N671, N672). */
export function runEventTitle(entry: Pick<Entry, 'kind' | 'accountName'>): string {
  return `${VERBS[entry.kind]}${entry.accountName ? ` on ${entry.accountName}` : ''}`;
}

/** Who did it: "Yong (U0001)", or the app. */
export function runEventActor(by: Entry['by']): string {
  return by.type === 'app' ? 'The app' : by.name;
}

/**
 * The detail line under a run action in the status history (N672, ADR 0186):
 * who acted and through what surface, or the app with its reason; then what a
 * pause did to working orders.
 */
export function RunEventDetail({ entry }: { entry: Entry }) {
  const orders =
    (entry.kind === 'paused' || entry.kind === 'kept_paused') &&
    entry.by.type === 'person' &&
    entry.canceledOrders !== null
      ? entry.canceledOrders === 0
        ? 'No working orders to cancel; positions left as they are.'
        : `${entry.canceledOrders} working order${entry.canceledOrders === 1 ? '' : 's'} canceled; positions left as they are.`
      : null;
  return (
    <>
      <span className="block text-ink-muted" data-testid="run-event-actor">
        {entry.by.type === 'app' ? (
          <>By the app{entry.reason ? ` — ${entry.reason}` : ''}</>
        ) : (
          <>
            By {entry.by.name} · {entry.by.surface}
            {entry.reason && entry.kind === 'kept_paused'
              ? ` · the app had paused it: ${entry.reason}`
              : ''}
            {entry.reason && entry.kind === 'resumed' ? ` · it was paused: ${entry.reason}` : ''}
            {entry.reason && (entry.kind === 'stopped' || entry.kind === 'paused')
              ? ` · ${entry.reason}`
              : ''}
          </>
        )}
      </span>
      {orders && <span className="block text-ink-muted">{orders}</span>}
      {entry.kind === 'started' && entry.acknowledged && entry.acknowledged.length > 0 && (
        // N767 (spec Dec 18 Q2): which warnings were acknowledged at the start, and why.
        <span className="block text-ink-muted" data-testid="run-event-acknowledged">
          Acknowledged:{' '}
          {entry.acknowledged
            .map((a) => `${a.message} — ${a.reason ?? 'no reason given'}`)
            .join('; ')}
        </span>
      )}
    </>
  );
}
