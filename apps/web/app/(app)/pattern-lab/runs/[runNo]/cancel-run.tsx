'use client';

import { Button } from '@tm/ui';
import { useActionState } from 'react';
import { cancelRunAction, type CancelRunState } from '../../actions';

/** An admin's button to stop a run that hasn't finished (N744). */
export function CancelRunButton({ runId, runNo }: { runId: string; runNo: number }) {
  const [state, action, pending] = useActionState<CancelRunState, FormData>(cancelRunAction, {});
  return (
    <form action={action} className="flex flex-col items-start gap-1">
      <input type="hidden" name="runId" value={runId} />
      <input type="hidden" name="runNo" value={runNo} />
      <Button type="submit" variant="secondary" disabled={pending || state.done}>
        {state.done ? 'Cancelled' : 'Cancel run'}
      </Button>
      {state.error && (
        <span role="alert" className="text-xs text-danger">
          {state.error}
        </span>
      )}
    </form>
  );
}
