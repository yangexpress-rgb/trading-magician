'use client';

import { Button } from '@tm/ui';
import { useActionState } from 'react';
import { openLockboxAction, type OpenLockboxState } from '../../actions';

/** An admin opens the lockbox for one frozen candidate, once (V2, N748). */
export function OpenLockboxButton({
  runId,
  runNo,
  candidateKey,
}: {
  runId: string;
  runNo: number;
  candidateKey: string;
}) {
  const [state, action, pending] = useActionState<OpenLockboxState, FormData>(
    openLockboxAction,
    {},
  );
  return (
    <form action={action} className="flex flex-col items-start gap-1">
      <input type="hidden" name="runId" value={runId} />
      <input type="hidden" name="runNo" value={runNo} />
      <input type="hidden" name="candidateKey" value={candidateKey} />
      <Button type="submit" variant="secondary" disabled={pending || state.done}>
        {state.done ? 'Lockbox opened' : 'Open the lockbox'}
      </Button>
      <span className="text-xs text-ink-muted">
        Once only: the ML host scores this rule, as frozen, on sessions the search never saw.
      </span>
      {state.error && (
        <span role="alert" className="text-xs text-danger">
          {state.error}
        </span>
      )}
    </form>
  );
}
