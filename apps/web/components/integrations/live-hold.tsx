'use client';

import type { LiveHoldDto } from '@tm/contracts';
import { Alert, Button } from '@tm/ui';
import { useCallback, useEffect, useState } from 'react';
import { withLivePassword } from '@/components/live-password';
import { apiClient } from '@/lib/api-client';

/**
 * N962 (ADR 0245): live orders wait after the live service starts on new code,
 * until a TradeStation simulator order has gone through on it and, in the
 * first 20 trading days of live, the owner releases the hold here.
 */
export function LiveHold({ hasLive }: { hasLive: boolean }) {
  const [hold, setHold] = useState<LiveHoldDto['hold']>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try {
      setHold((await apiClient.brokers.liveHold()).hold);
    } catch {
      // Shown again on the next load.
    }
  }, []);
  useEffect(() => {
    if (hasLive) void load();
  }, [hasLive, load]);
  if (!hasLive || !hold || !hold.held) return null;
  const release = async () => {
    setBusy(true);
    setError(null);
    try {
      await withLivePassword((password) =>
        apiClient.brokers.releaseLiveHold({ commit: hold.fullCommit, password }),
      );
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not release the hold.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <section aria-labelledby="live-hold-heading" className="space-y-2 rounded border p-3">
      <h3 id="live-hold-heading" className="font-medium">
        Live orders held after new code
      </h3>
      <p className="text-sm">
        The live service started on new code ({hold.commit}) on{' '}
        {new Date(hold.startedAt).toLocaleString()}. Live orders wait until:
      </p>
      <ul className="list-disc pl-5 text-sm">
        <li>
          a TradeStation simulator order has gone through on it:{' '}
          {hold.simChecked ? 'done' : 'waiting'}
        </li>
        {hold.needsOwner && (
          <li>
            you release the hold (needed in the first 20 trading days of live):{' '}
            {hold.released ? 'done' : 'waiting'}
          </li>
        )}
      </ul>
      {error && <Alert>{error}</Alert>}
      {hold.needsOwner && !hold.released && (
        <Button variant="primary" disabled={busy} onClick={() => void release()}>
          Release the hold
        </Button>
      )}
    </section>
  );
}
