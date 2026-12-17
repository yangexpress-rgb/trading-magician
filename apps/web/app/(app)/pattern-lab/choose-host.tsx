'use client';

import { Button } from '@tm/ui';
import { useActionState } from 'react';
import { chooseHostAction, type ChooseHostState } from './actions';

/** An admin's button to move the ML host to this paired computer (N740). */
export function ChooseHostButton({ connectionId }: { connectionId: string }) {
  const [state, action, pending] = useActionState<ChooseHostState, FormData>(chooseHostAction, {});
  return (
    <form action={action} className="flex flex-col items-start gap-1">
      <input type="hidden" name="connectionId" value={connectionId} />
      <Button type="submit" variant="secondary" disabled={pending}>
        Use this computer as ML host
      </Button>
      {state.error && (
        <span role="alert" className="text-xs text-danger">
          {state.error}
        </span>
      )}
    </form>
  );
}
