'use client';

import { Button } from '@tm/ui';
import { useActionState } from 'react';
import { makeEventStrategyAction, type EventStrategyState } from '../../actions';

/** "Make this a strategy" (v3 §4.6 and §7, N973): a draft with the event as the Entry. */
export function MakeEventStrategyButton({ runNo }: { runNo: number }) {
  const [state, action, pending] = useActionState<EventStrategyState, FormData>(
    makeEventStrategyAction,
    {},
  );
  return (
    <form action={action} className="flex flex-col items-start gap-1">
      <input type="hidden" name="runNo" value={runNo} />
      <Button type="submit" variant="secondary" disabled={pending}>
        Make this a strategy
      </Button>
      <span className="text-xs text-ink-muted">
        A draft in Strategy Lab: the event as the Entry, held for the window. Nothing starts.
      </span>
      {state.error && (
        <span role="alert" className="text-xs text-danger">
          {state.error}
        </span>
      )}
    </form>
  );
}
