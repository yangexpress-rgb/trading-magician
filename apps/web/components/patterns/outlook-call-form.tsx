'use client';

import {
  OUTLOOK_CALL_CONFIDENCES,
  OUTLOOK_CALL_REASON_MAX,
  OUTLOOK_INDEX_NAMES,
  type OutlookIndex,
  shownPct,
} from '@tm/domain';
import { Button, SelectField, TextField } from '@tm/ui';
import { useActionState } from 'react';
import {
  recordOutlookCallAction,
  type OutlookCallState,
} from '@/app/(app)/(patterns)/pattern-lab/actions';

/**
 * The owner's pre-open call (ML spec v1.4 §6b, N793): Up or Down with a
 * confidence for each index not yet called, and one short reason. Entering it
 * freezes it.
 */
export function OutlookCallForm({ day, indexes }: { day: string; indexes: OutlookIndex[] }) {
  const [state, action, pending] = useActionState<OutlookCallState, FormData>(
    recordOutlookCallAction,
    {},
  );
  return (
    <form action={action} className="space-y-3" data-testid="outlook-call-form">
      <input type="hidden" name="day" value={day} />
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {indexes.map((index) => (
          <div key={index} className="contents">
            <SelectField
              label={`${OUTLOOK_INDEX_NAMES[index]} direction`}
              name={`${index}-direction`}
              defaultValue=""
            >
              <option value="">No call</option>
              <option value="up">Up</option>
              <option value="down">Down</option>
            </SelectField>
            <SelectField
              label={`${OUTLOOK_INDEX_NAMES[index]} confidence`}
              name={`${index}-confidence`}
              defaultValue="60"
            >
              {OUTLOOK_CALL_CONFIDENCES.map((c) => (
                <option key={c} value={c}>
                  {shownPct(c)}%
                </option>
              ))}
            </SelectField>
          </div>
        ))}
      </div>
      <TextField
        label="Reason (optional)"
        name="reason"
        maxLength={OUTLOOK_CALL_REASON_MAX}
        placeholder="e.g. oversold after three down days, strong pre-market"
      />
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={pending}>
          Freeze my call
        </Button>
        <span className="text-xs text-ink-muted">
          Once entered, a call can&rsquo;t be changed or removed.
        </span>
      </div>
      {state.error && (
        <p role="alert" className="text-sm text-danger">
          {state.error}
        </p>
      )}
    </form>
  );
}
