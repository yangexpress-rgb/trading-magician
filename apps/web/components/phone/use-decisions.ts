'use client';

import type { ExecutionStatusDto } from '@tm/contracts';
import { useCallback, useEffect, useState } from 'react';
import { apiClient } from '@/lib/api-client';
import { subscribeLive } from '@/lib/live-events';

/**
 * The execution status for phone parts, kept fresh (mobile cockpit brief v0.2
 * §2.3): it reloads on every live change and whenever the app comes back to
 * the front, because iOS suspends the installed app and its live connection can
 * come back silently stale. `updatedAt` is when it last loaded.
 */
export function useExecutionStatus(): {
  status: ExecutionStatusDto | null;
  updatedAt: Date | null;
  reload: () => void;
} {
  const [status, setStatus] = useState<ExecutionStatusDto | null>(null);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const reload = useCallback(() => {
    apiClient.execution.status().then(
      (s) => {
        setStatus(s);
        setUpdatedAt(new Date());
      },
      () => undefined,
    );
  }, []);
  useEffect(() => {
    reload();
    const unsubscribe = subscribeLive({ onChange: reload });
    const onVisible = () => {
      if (document.visibilityState === 'visible') reload();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('pageshow', onVisible);
    return () => {
      unsubscribe();
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pageshow', onVisible);
    };
  }, [reload]);
  return { status, updatedAt, reload };
}
