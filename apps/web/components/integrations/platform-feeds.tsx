import { formatDateTime, FNG_PUBLISH_AT, isFngStale, type DisplayPreferences } from '@tm/domain';
import { Card } from '@tm/ui';

export interface PlatformFeedHealth {
  status: string | null;
  lastRunAt: string | null;
  lastOkAt: string | null;
  lastError: string | null;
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
  const failed = fng.status === 'failed';
  const stale = isFngStale(fng.last ?? undefined, new Date());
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
            Index FNG for conditions and Research › Sentiment, read each trading evening at{' '}
            {FNG_PUBLISH_AT} New York.
            {fng.first && fng.last ? ` Stored ${fng.days} days, ${fng.first} to ${fng.last}.` : ''}
          </p>
          {failed && fng.lastError && (
            <p className="mt-1 text-sm text-danger">Last try failed: {fng.lastError}</p>
          )}
        </div>
        <div className="text-right text-sm">
          <p
            className={
              failed
                ? 'font-medium text-danger'
                : stale
                  ? 'font-medium text-warn'
                  : 'font-medium text-ok'
            }
            data-testid="fng-feed-health"
          >
            {failed ? 'Failing' : stale ? 'Behind' : fng.status ? 'Working' : 'Not started'}
          </p>
          <p className="text-ink-muted">Last good read: {when(fng.lastOkAt)}</p>
        </div>
      </div>
    </Card>
  );
}
