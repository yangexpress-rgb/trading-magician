import { formatDateTime, type DisplayPreferences } from '@tm/domain';
import { Card } from '@tm/ui';

export interface PlatformFeedHealth {
  lastOkAt: string | null;
  /** The last poll's error when it failed (N936). */
  lastError?: string | null;
  first: string | null;
  last: string | null;
  days: number;
}

/**
 * Data the app fetches itself for everyone (ADR 0140): nothing to add or
 * route, so it is listed here with its health only.
 */
export function PlatformFeeds({
  fng,
  prefs,
}: {
  fng: PlatformFeedHealth;
  prefs: DisplayPreferences;
}) {
  const when = (iso: string | null) => (iso ? formatDateTime(iso, prefs) : 'never');
  return (
    <Card className="mt-8" aria-labelledby="platform-feeds">
      <h2 id="platform-feeds" className="text-base font-semibold">
        Data the app provides
      </h2>
      <p className="mt-1 text-sm text-ink-muted">
        Fetched by the app once for everyone. Nothing to set up.
      </p>
      <div className="mt-4 flex flex-wrap items-start justify-between gap-3 border-t border-line pt-4">
        <div>
          <p className="font-medium">CNN Fear &amp; Greed Index (daily)</p>
          <p className="text-sm text-ink-muted">
            Index FNG for conditions and Research › Sentiment, read from CNN each trading evening at
            6 PM New York, with one retry at 8 AM.
            {fng.first && fng.last ? ` Stored ${fng.days} days, ${fng.first} to ${fng.last}.` : ''}
          </p>
        </div>
        <div className="text-right text-sm">
          <p
            className={fng.lastError ? 'font-medium text-warn' : 'font-medium text-ink-muted'}
            data-testid="fng-feed-health"
          >
            {fng.lastError ? 'Last read failed' : 'Working'}
          </p>
          {fng.lastError && <p className="text-ink-muted">{fng.lastError}</p>}
          <p className="text-ink-muted">Last good read: {when(fng.lastOkAt)}</p>
        </div>
      </div>
    </Card>
  );
}
