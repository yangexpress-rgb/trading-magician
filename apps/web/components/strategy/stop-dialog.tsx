'use client';

import { Alert, Button, Dialog } from '@tm/ui';
import { useId, useState } from 'react';

/**
 * The one Stop confirmation (§7.4, N308): the Strategy Lab run card and the
 * execution page's run strip (N666) both open it, so a run never stops in one
 * click and both offer the same choices.
 */
export function StopDialog({
  open,
  onClose,
  busy,
  error,
  onConfirm,
  accountName,
  wheel = false,
}: {
  open: boolean;
  onClose: () => void;
  /** A Wheel: say what stopping means for its book (O280). */
  wheel?: boolean;
  /** The one run's account, when only that run stops (N308); otherwise every run stops. */
  accountName?: string | undefined;
  busy: boolean;
  error: string | null;
  onConfirm: (choice: {
    reason: string;
    cancelOpenOrders: boolean;
    closePositions: boolean;
  }) => void;
}) {
  const reasonId = useId();
  const [reason, setReason] = useState('');
  const [cancelOpenOrders, setCancelOpenOrders] = useState(false);
  const [closePositions, setClosePositions] = useState(false);
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={accountName ? `Stop the run on ${accountName}?` : 'Stop execution?'}
      description={
        accountName
          ? `This run stops generating new orders. Runs on other accounts carry on. Working orders and positions on ${accountName} are left as they are. You can choose to cancel or close them below.`
          : 'The strategy stops generating new orders. Working orders and positions are left as they are. You can choose to cancel or close them below.'
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onConfirm({ reason: reason.trim(), cancelOpenOrders, closePositions });
        }}
      >
        {wheel && (
          <p className="mb-3 rounded-md border border-line bg-surface p-2 text-sm">
            A Wheel that starts again is a new run with an empty book: it doesn&rsquo;t take over
            this run&rsquo;s shares or options, which stay with this run unless you close them here.
            To change units, do it while the Wheel is flat.
          </p>
        )}
        <fieldset className="mb-3 space-y-2">
          <legend className="text-sm font-medium">Also, separately</legend>
          <label className="flex items-start gap-2 text-sm phone:min-h-11 phone:items-center">
            <input
              type="checkbox"
              className="mt-0.5 phone:mt-0 phone:size-5"
              checked={cancelOpenOrders}
              onChange={(e) => setCancelOpenOrders(e.target.checked)}
            />
            <span>Cancel {accountName ? 'this run' : 'this strategy'}&apos;s working orders</span>
          </label>
          <label className="flex items-start gap-2 text-sm phone:min-h-11 phone:items-center">
            <input
              type="checkbox"
              className="mt-0.5 phone:mt-0 phone:size-5"
              checked={closePositions}
              onChange={(e) => setClosePositions(e.target.checked)}
            />
            <span>
              Close {accountName ? 'this run' : 'this strategy'}&apos;s positions with market orders
            </span>
          </label>
        </fieldset>
        <label htmlFor={reasonId} className="text-sm font-semibold text-ink-muted">
          Reason (optional)
        </label>
        <textarea
          id={reasonId}
          value={reason}
          maxLength={500}
          rows={2}
          onChange={(e) => setReason(e.target.value)}
          className="mt-1 w-full rounded-md border border-line bg-surface px-3 py-2 text-sm"
        />
        {error && (
          <div className="mt-3">
            <Alert>{error}</Alert>
          </div>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="danger" disabled={busy}>
            {busy ? 'Stopping…' : accountName ? 'Stop this run' : 'Stop execution'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
