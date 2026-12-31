'use client';

import { Button } from '@tm/ui';
import { useActionState } from 'react';
import {
  openEventLockboxAction,
  requestLadderAction,
  saveEventAction,
  type SavedEventState,
} from '../../actions';

/** "Save this event" (v3 §7, N974): frozen with the server's time; once per run. */
export function SaveEventButton({ runNo }: { runNo: number }) {
  const [state, action, pending] = useActionState<SavedEventState, FormData>(saveEventAction, {});
  return (
    <form action={action} className="flex flex-col items-start gap-1">
      <input type="hidden" name="runNo" value={runNo} />
      <Button type="submit" variant="secondary" disabled={pending}>
        Save this event
      </Button>
      <span className="text-xs text-ink-muted">
        Frozen with today’s time and code; then the lockbox is counted and a forward record kept.
      </span>
      {state.error && (
        <span role="alert" className="text-xs text-danger">
          {state.error}
        </span>
      )}
    </form>
  );
}

/** Opens the lockbox for the saved event's family, once (v3 §6). */
export function OpenEventLockboxButton({
  savedEventId,
  runNo,
}: {
  savedEventId: string;
  runNo: number;
}) {
  const [state, action, pending] = useActionState<SavedEventState, FormData>(
    openEventLockboxAction,
    {},
  );
  return (
    <form action={action} className="flex flex-col items-start gap-1">
      <input type="hidden" name="savedEventId" value={savedEventId} />
      <input type="hidden" name="runNo" value={runNo} />
      <Button type="submit" variant="secondary" disabled={pending}>
        Open the lockbox
      </Button>
      <span className="text-xs text-ink-muted">
        Once for this family of events (the same event at neighbouring settings). It can’t be
        undone.
      </span>
      {state.error && (
        <span role="alert" className="text-xs text-danger">
          {state.error}
        </span>
      )}
    </form>
  );
}

/** The ladder (v3 §7, N975): a new run with the same event at neighbouring settings too. */
export function LadderButton({ runNo }: { runNo: number }) {
  const [state, action, pending] = useActionState<SavedEventState, FormData>(
    requestLadderAction,
    {},
  );
  return (
    <form action={action} className="flex flex-col items-start gap-1">
      <input type="hidden" name="runNo" value={runNo} />
      <Button type="submit" variant="secondary" disabled={pending}>
        Run the ladder
      </Button>
      <span className="text-xs text-ink-muted">
        A new run: the event as it is and with each of its first two numbers a step either side,
        side by side. It counts as up to three tries.
      </span>
      {state.error && (
        <span role="alert" className="text-xs text-danger">
          {state.error}
        </span>
      )}
    </form>
  );
}
