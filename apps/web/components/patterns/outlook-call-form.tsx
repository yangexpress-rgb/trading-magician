'use client';

import {
  OUTLOOK_CALL_CONFIDENCES,
  OUTLOOK_CALL_REASON_MAX,
  OUTLOOK_INDEX_PLAIN_NAMES,
  type OutlookIndex,
} from '@tm/domain';
import { Button, SelectField, TextField } from '@tm/ui';
import { useActionState, useState } from 'react';
import {
  recordOutlookCallAction,
  type OutlookCallState,
} from '@/app/(app)/(patterns)/pattern-lab/actions';

/**
 * The owner's pre-open call (ML spec v1.4 §6b, N793): Up or Down with how sure, for each
 * index, and one short reason. Until the 09:30 open a new entry replaces the call for that
 * index; every entry is kept with its time and the last one is scored (N794). Wording from the
 * owner's card wording spec v1 (2026-12-19): "How sure?" is greyed while the direction is
 * "No call", so a lone percentage never shows beside no call.
 */
export function OutlookCallForm({
  day,
  indexes,
  called,
  saved = {},
  session = null,
}: {
  day: string;
  indexes: readonly OutlookIndex[];
  /** The indexes that already have a call: entering one again replaces it. */
  called: readonly OutlookIndex[];
  /** The saved call's confidence per index, shown greyed beside "Keep my call". */
  saved?: Partial<Record<OutlookIndex, number>>;
  /** The session named ("Mon, Dec 21") when the card is read before its day; null on the day. */
  session?: string | null;
}) {
  const [state, action, pending] = useActionState<OutlookCallState, FormData>(
    recordOutlookCallAction,
    {},
  );
  const [directions, setDirections] = useState<Partial<Record<OutlookIndex, string>>>({});
  return (
    <form action={action} className="space-y-3" data-testid="outlook-call-form">
      <input type="hidden" name="day" value={day} />
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {indexes.map((index) => {
          const plain = OUTLOOK_INDEX_PLAIN_NAMES[index];
          const none = !directions[index];
          return (
            <div key={index} className="contents">
              <SelectField
                label={session ? `${plain} on ${session}` : `${plain} today`}
                name={`${index}-direction`}
                defaultValue=""
                onChange={(e) => {
                  const value = e.currentTarget.value;
                  setDirections((d) => ({ ...d, [index]: value }));
                }}
              >
                <option value="">{called.includes(index) ? 'Keep my call' : 'No call'}</option>
                <option value="up">Up</option>
                <option value="down">Down</option>
              </SelectField>
              {none ? (
                // Greyed while there is no new direction: the saved call's percentage beside
                // "Keep my call", a dash beside "No call" (owner's review of PR 733).
                <SelectField
                  key="none"
                  label="How sure?"
                  aria-label={`How sure, ${plain}?`}
                  name={`${index}-confidence`}
                  value=""
                  disabled
                  className="disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <option value="">
                    {saved[index] !== undefined ? `${Math.round(saved[index])}%` : '—'}
                  </option>
                </SelectField>
              ) : (
                <SelectField
                  key="sure"
                  label="How sure?"
                  aria-label={`How sure, ${plain}?`}
                  name={`${index}-confidence`}
                  defaultValue={String(saved[index] ?? 60)}
                >
                  {OUTLOOK_CALL_CONFIDENCES.map((c) => (
                    <option key={c} value={c}>
                      {c}%
                    </option>
                  ))}
                </SelectField>
              )}
            </div>
          );
        })}
      </div>
      <TextField
        label="Why? (optional)"
        name="reason"
        maxLength={OUTLOOK_CALL_REASON_MAX}
        placeholder="e.g. oversold after three down days, strong pre-market"
      />
      <p className="text-xs text-ink-muted">
        {session
          ? 'Up means you expect the index to finish that session higher than it finished the session before.'
          : 'Up means you expect the index to finish today higher than it finished the day before.'}
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={pending}>
          Save my call
        </Button>
        <span className="text-xs text-ink-muted">
          You can change it until 9:30 AM ET. The last one saved is the one scored.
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
