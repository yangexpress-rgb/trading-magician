import {
  formatDateTime,
  labDay,
  OUTLOOK_INDEXES,
  OUTLOOK_INDEX_NAMES,
  OUTLOOK_TIER_WORDS,
  outlookCallTier,
  type DisplayPreferences,
  type OutlookCall,
  type OutlookCallWindow,
  shownPct,
} from '@tm/domain';
import { Badge, Card } from '@tm/ui';
import { OutlookCallForm } from './outlook-call-form';

/**
 * Pattern Lab's index outlook card (ML spec "Daily index outlook" v1.4 §11,
 * N793, ADR 0214). Phase 1 shows the owner's pre-open call for the next
 * session: the form until 09:30 New York (admins), then the frozen call. The
 * model's numbers join it when the daily runs go live.
 */
export function OutlookCard({
  callWindow,
  calls,
  admin,
  prefs,
}: {
  callWindow: OutlookCallWindow | undefined;
  calls: OutlookCall[];
  admin: boolean;
  prefs: DisplayPreferences;
}) {
  const open = OUTLOOK_INDEXES.filter((i) => !calls.some((c) => c.index === i));
  return (
    <Card aria-labelledby="lab-outlook-heading" className="space-y-3" data-testid="lab-outlook">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 id="lab-outlook-heading" className="section-title">
          Index outlook
        </h2>
        {callWindow && (
          <span className="text-sm text-ink-muted">Session of {labDay(callWindow.day)}</span>
        )}
        <Badge tone="neutral">Experimental</Badge>
      </div>
      <p className="text-sm text-ink-muted">
        The model&rsquo;s daily numbers for SPX and NDX will show here once the daily runs are live.
        Until then this card keeps your own pre-open call, frozen before the open and scored after
        the close. Information only, not a trading signal.
      </p>
      {calls.length > 0 && (
        <ul className="space-y-1 text-sm" data-testid="outlook-calls">
          {calls.map((c) => (
            <li key={c.index} className="flex flex-wrap items-baseline gap-x-2">
              <span className="font-medium">
                Your call, {OUTLOOK_INDEX_NAMES[c.index]}: {c.direction === 'up' ? 'Up' : 'Down'}{' '}
                {shownPct(c.confidence)}%
              </span>
              <Badge tone="neutral">{OUTLOOK_TIER_WORDS[outlookCallTier(c.confidence)]}</Badge>
              <span className="text-ink-muted">
                frozen {formatDateTime(c.enteredAt, prefs)}
                {c.reason ? `. ${c.reason}` : ''}
              </span>
            </li>
          ))}
        </ul>
      )}
      {callWindow && admin && callWindow.open && open.length > 0 && (
        <OutlookCallForm day={callWindow.day} indexes={open} />
      )}
      {callWindow && !callWindow.open && (
        <p className="text-sm text-ink-muted" data-testid="outlook-call-closed">
          Calls for {labDay(callWindow.day)} open after today&rsquo;s close,{' '}
          {formatDateTime(callWindow.opensAt, prefs)}, and are taken until the 09:30 open (New
          York).
        </p>
      )}
      {callWindow && callWindow.open && !admin && calls.length === 0 && (
        <p className="text-sm text-ink-muted">No call entered for this session yet.</p>
      )}
    </Card>
  );
}
