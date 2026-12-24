'use client';

import { Alert, Button, Dialog } from '@tm/ui';
import { useEffect, useId, useState } from 'react';
import { apiClient } from '@/lib/api-client';
import { stopPositions, type StopPositions } from '@/lib/stop-positions';

/** What the runs being stopped hold, once checked (N828). */
type Held =
  { kind: 'checking' } | { kind: 'failed' } | { kind: 'done'; held: StopPositions | null };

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
  runtimeIds,
  wheel = false,
}: {
  open: boolean;
  onClose: () => void;
  /** A Wheel: say what stopping means for its book (O280). */
  wheel?: boolean;
  /** The one run's account, when only that run stops (N308); otherwise every run stops. */
  accountName?: string | undefined;
  /**
   * N828: the runs this Stop applies to. When they hold positions the dialog
   * names each one, with the close choice beside the list.
   */
  runtimeIds: readonly string[];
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
  const [state, setState] = useState<Held>({ kind: 'checking' });
  const runKey = runtimeIds.join(',');
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setState({ kind: 'checking' });
    apiClient.positions.list().then(
      ({ positions }) => {
        if (!cancelled)
          setState({ kind: 'done', held: stopPositions(positions, runKey.split(',')) });
      },
      () => !cancelled && setState({ kind: 'failed' }),
    );
    return () => {
      cancelled = true;
    };
  }, [open, runKey]);
  const held = state.kind === 'done' ? state.held : null;
  const whose = accountName ? 'this run' : 'this strategy';
  const one = held?.holdings.length === 1;
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={accountName ? `Stop the run on ${accountName}?` : 'Stop execution?'}
      description={
        held
          ? accountName
            ? `This run stops generating new orders. Runs on other accounts carry on.`
            : 'The strategy stops generating new orders.'
          : accountName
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
        {state.kind === 'checking' && (
          <p className="mb-3 text-sm text-ink-muted" role="status">
            Checking what {whose} holds…
          </p>
        )}
        {state.kind === 'failed' && (
          <div className="mb-3">
            <Alert tone="warn">
              Could not check what {whose} holds. Any positions it has stay open with it unless you
              tick Close below.
            </Alert>
          </div>
        )}
        {held && (
          <fieldset
            className="mb-3 rounded-md border-2 border-warn bg-warn-soft p-3"
            data-testid="stop-positions"
          >
            <legend className="px-1 text-sm font-semibold">
              {accountName ? 'This run' : 'This strategy'} holds{' '}
              {one ? '1 open position' : `${held.holdings.length} open positions`}
            </legend>
            <ul className="space-y-0.5 text-sm font-medium text-content">
              {held.holdings.map((h) => (
                <li key={h.key}>
                  {h.text}
                  {held.severalAccounts && (
                    <span className="font-normal text-ink-muted"> · {h.accountName}</span>
                  )}
                </li>
              ))}
            </ul>
            <p className="mt-2 text-sm">
              {closePositions
                ? `${one ? 'It is closed with a market order' : 'They are closed with market orders'} when you stop.${
                    held.anyOption
                      ? ' Options market orders go only during regular market hours: a close asked for while the market is shut waits and is sent at the next open (9:30 AM ET).'
                      : ''
                  }`
                : `If you leave ${one ? 'it' : 'them'}, ${one ? 'it stays' : 'they stay'} open with this stopped run and nothing manages ${one ? 'it' : 'them'}: no Exit, stop, roll or expiry handling, and a new run won\u2019t take ${one ? 'it' : 'them'} over.${
                    held.anySoldOption ? ' A sold option left open can still be assigned.' : ''
                  }`}
            </p>
            <label className="mt-2 flex items-start gap-2 text-sm font-semibold phone:min-h-11 phone:items-center">
              <input
                type="checkbox"
                className="mt-0.5 phone:mt-0 phone:size-5"
                checked={closePositions}
                onChange={(e) => setClosePositions(e.target.checked)}
              />
              <span>{held.closeLabel} (market order)</span>
            </label>
          </fieldset>
        )}
        {wheel && (
          <p className="mb-3 rounded-md border border-line bg-surface p-2 text-sm">
            A Wheel that starts again is a new run with an empty book: it doesn&rsquo;t take over
            this run&rsquo;s shares or options, which stay with this run unless you close them here.
            To change units, do it while the Wheel is flat.
          </p>
        )}
        <fieldset className="mb-3 space-y-2">
          <legend className="text-sm font-medium">
            {held ? 'Working orders' : 'Also, separately'}
          </legend>
          <label className="flex items-start gap-2 text-sm phone:min-h-11 phone:items-center">
            <input
              type="checkbox"
              className="mt-0.5 phone:mt-0 phone:size-5"
              checked={cancelOpenOrders}
              onChange={(e) => setCancelOpenOrders(e.target.checked)}
            />
            <span>Cancel {whose}&apos;s working orders</span>
          </label>
          {!held && (
            <label className="flex items-start gap-2 text-sm phone:min-h-11 phone:items-center">
              <input
                type="checkbox"
                className="mt-0.5 phone:mt-0 phone:size-5"
                checked={closePositions}
                onChange={(e) => setClosePositions(e.target.checked)}
              />
              <span>Close {whose}&apos;s positions with market orders</span>
            </label>
          )}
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
          <Button type="submit" variant="danger" disabled={busy || state.kind === 'checking'}>
            {busy
              ? 'Stopping…'
              : held
                ? closePositions
                  ? 'Stop and close'
                  : one
                    ? 'Stop, leave it open'
                    : 'Stop, leave them open'
                : accountName
                  ? 'Stop this run'
                  : 'Stop execution'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
