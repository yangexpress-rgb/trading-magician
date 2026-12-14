'use client';

import { ApiError } from '@tm/contracts';
import { Button } from '@tm/ui';
import { useRouter } from 'next/navigation';
import { useId, useState } from 'react';
import { apiClient } from '@/lib/api-client';
import { useRowVersion } from './row-version';

/** Why Archive is off on a running strategy, the same words as the Lab list's. */
export const ARCHIVE_RUNNING_REASON = 'Stop the strategy before archiving it';

/**
 * Archive or Restore on the strategy's own page (N726), with the Lab list's
 * rule: Archive is off while the strategy actively executes, and the reason
 * shows beside it. Archiving keeps its meaning: hidden from the default list,
 * undone by Restore.
 */
export function ArchiveButton({
  strategyId,
  archived,
  running,
  initialRowVersion,
}: {
  strategyId: string;
  archived: boolean;
  running: boolean;
  initialRowVersion: number;
}) {
  const router = useRouter();
  const [rowVersion, setRowVersion] = useRowVersion(initialRowVersion);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const reasonId = useId();
  const blocked = running && !archived;

  async function toggle() {
    setPending(true);
    setError(undefined);
    try {
      const saved = await apiClient.strategies.update(strategyId, {
        rowVersion,
        archived: !archived,
      });
      setRowVersion(saved.rowVersion);
      router.refresh();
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

  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Button
        size="sm"
        variant={archived ? 'primary' : 'secondary'}
        disabled={pending || blocked}
        title={blocked ? ARCHIVE_RUNNING_REASON : undefined}
        aria-describedby={blocked ? reasonId : undefined}
        onClick={toggle}
      >
        {archived ? 'Restore' : 'Archive'}
      </Button>
      {blocked && (
        <span id={reasonId} className="text-xs text-ink-muted">
          {ARCHIVE_RUNNING_REASON}
        </span>
      )}
      {error && (
        <span role="alert" className="text-xs text-danger">
          {error}
        </span>
      )}
    </span>
  );
}
