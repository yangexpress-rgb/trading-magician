'use client';

import { ApiError, type BulkArchiveStrategiesDto } from '@tm/contracts';
import { Alert, Button, Dialog } from '@tm/ui';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { type SelectedStrategy, useSelection } from '@/components/sharing/share-selection';
import { ARCHIVE_RUNNING_REASON } from '@/components/strategy/archive-button';
import { apiClient } from '@/lib/api-client';

/** Names are listed in the confirmation up to this many (the note's "when the count is small"). */
export const LIST_NAMES_UP_TO = 10;

type Verb = 'archive' | 'restore';

const plural = (n: number) => (n === 1 ? '1 strategy' : `${n} strategies`);
const nameOf = (s: { labNumber: string | null; name: string }) =>
  s.labNumber ? `${s.labNumber} ${s.name}` : s.name;

/**
 * Archive selected and Restore selected for the Strategy Lab list (N727). The
 * confirmation names the count (and the strategies when few), names running
 * ones as skipped, and the result says how many changed. Archiving means what
 * it means for one row: reversible by Restore, never for a running strategy.
 */
export function BulkArchiveActions({ archivedView }: { archivedView: boolean }) {
  const { selected } = useSelection();
  const picked = [...selected.values()]
    .map((i) => i.strategy)
    .filter((s): s is SelectedStrategy => s !== undefined);
  const toArchive = picked.filter((s) => !s.archived);
  const toRestore = picked.filter((s) => s.archived);
  return (
    <>
      <BulkButton verb="archive" strategies={toArchive} />
      {(archivedView || toRestore.length > 0) && (
        <BulkButton verb="restore" strategies={toRestore} />
      )}
    </>
  );
}

function BulkButton({ verb, strategies }: { verb: Verb; strategies: SelectedStrategy[] }) {
  const router = useRouter();
  const { set, selected } = useSelection();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<BulkArchiveStrategiesDto | null>(null);
  // The running ones never sent: the result names them with the server's skips.
  const [heldBack, setHeldBack] = useState<SelectedStrategy[]>([]);
  const Verb = verb === 'archive' ? 'Archive' : 'Restore';
  const count = strategies.length;
  const running = verb === 'archive' ? strategies.filter((s) => s.running) : [];
  const acting = strategies.filter((s) => !running.includes(s));

  function close() {
    setOpen(false);
    setError(undefined);
    if (result) {
      // The changed rows leave the selection; skipped ones stay picked, in plain view.
      const changed = new Set(result.changed.map((c) => c.id));
      set(
        [...selected.values()].filter((i) => i.strategy && changed.has(i.strategy.id)),
        false,
      );
      setResult(null);
      router.refresh();
    }
  }

  async function confirm() {
    setPending(true);
    setError(undefined);
    setHeldBack(running);
    try {
      setResult(
        await apiClient.strategies.setArchived({
          ids: acting.map((s) => s.id),
          archived: verb === 'archive',
        }),
      );
    } catch (e) {
      setError(
        e instanceof ApiError
          ? (e.body.issues?.[0]?.message ?? e.message)
          : 'Something went wrong. Try again.',
      );
    } finally {
      setPending(false);
    }
  }

  const done = verb === 'archive' ? 'Archived' : 'Restored';
  const skippedRunning = result
    ? [
        ...heldBack,
        ...result.skipped.filter(
          (s) => s.reason === 'running' && !heldBack.some((h) => h.id === s.id),
        ),
      ]
    : [];
  const skippedOther = result?.skipped.filter((s) => s.reason !== 'running') ?? [];

  return (
    <>
      <Button
        size="sm"
        variant="secondary"
        disabled={count === 0}
        onClick={() => {
          setResult(null);
          setOpen(true);
        }}
      >
        {count > 0 ? `${Verb} selected (${count})` : `${Verb} selected`}
      </Button>
      <Dialog
        open={open}
        onClose={close}
        title={result ? `${done} ${plural(result.changed.length)}` : `${Verb} ${plural(count)}?`}
        description={
          result
            ? undefined
            : verb === 'archive'
              ? 'Archived strategies leave the list unless the Archived filter shows them. Restore puts them back.'
              : 'They come back to the Strategy Lab list.'
        }
      >
        {result ? (
          <div className="space-y-3 text-sm">
            <p role="status">
              {done} {plural(result.changed.length)}.
            </p>
            {skippedRunning.length > 0 && (
              <SkippedList
                title={`Skipped ${plural(skippedRunning.length)}, still running. ${ARCHIVE_RUNNING_REASON}.`}
                items={skippedRunning}
              />
            )}
            {skippedOther.length > 0 && (
              <SkippedList
                title={`Left ${plural(skippedOther.length)} as ${skippedOther.length === 1 ? 'it was' : 'they were'} (already ${verb === 'archive' ? 'archived' : 'current'}, or no longer there).`}
                items={skippedOther}
              />
            )}
            <div className="flex justify-end">
              <Button variant="primary" onClick={close}>
                Done
              </Button>
            </div>
          </div>
        ) : (
          <div className="space-y-3 text-sm">
            {error && <Alert>{error}</Alert>}
            {acting.length > 0 && acting.length <= LIST_NAMES_UP_TO && (
              <ul aria-label={`To ${verb}`} className="list-disc space-y-0.5 pl-5">
                {acting.map((s) => (
                  <li key={s.id}>{nameOf(s)}</li>
                ))}
              </ul>
            )}
            {running.length > 0 && (
              <SkippedList
                title={`${plural(running.length)} running will be skipped, not archived. ${ARCHIVE_RUNNING_REASON}.`}
                items={running}
              />
            )}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={close}>
                Cancel
              </Button>
              <Button variant="primary" disabled={pending || acting.length === 0} onClick={confirm}>
                {`${Verb} ${plural(acting.length)}`}
              </Button>
            </div>
          </div>
        )}
      </Dialog>
    </>
  );
}

function SkippedList({
  title,
  items,
}: {
  title: string;
  items: { id: string; labNumber: string | null; name: string }[];
}) {
  return (
    <div className="rounded-md border border-warn/40 bg-warn-soft px-3 py-2 text-warn">
      <p className="font-medium">{title}</p>
      <ul aria-label="Skipped" className="mt-1 list-disc pl-5">
        {items.map((s) => (
          <li key={s.id}>{nameOf(s) || 'A strategy no longer in your list'}</li>
        ))}
      </ul>
    </div>
  );
}
