'use client';

import { ApiError, type OptionChainDto } from '@tm/contracts';
import { useCallback, useEffect, useRef, useState } from 'react';
import { apiClient } from '@/lib/api-client';

const POLL_MS = 1000;
const GIVE_UP_MS = 90_000;

/**
 * One symbol's live chain (ADR 0048): asks the worker for it and polls while
 * it is pending, showing a stored view meanwhile when there is one. Research ›
 * Price charts › Options and the Option chain tool (N563) read the same chain
 * through this, so both see the same 15-minute cache.
 */
export function useLiveChain(symbol: string | null) {
  const [chain, setChain] = useState<OptionChainDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [reload, setReload] = useState(0);
  const request = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(timer.current), []);

  useEffect(() => {
    clearTimeout(timer.current);
    setChain(null);
    setError(null);
    if (!symbol) return;
    const mine = ++request.current;
    const stale = () => mine !== request.current;
    const deadline = Date.now() + GIVE_UP_MS;
    setLoading(true);
    const settle = (c: OptionChainDto) => {
      if (stale()) return;
      if (c.view) setChain(c);
      if (c.status === 'pending') {
        if (Date.now() > deadline) {
          setLoading(false);
          setError('The option chain is taking longer than expected. Try again in a minute.');
          return;
        }
        timer.current = setTimeout(() => {
          apiClient.research.getOptionChain(c.symbol).then(settle, () => {
            if (stale()) return;
            setLoading(false);
            setError('Could not check on the option chain. Try again.');
          });
        }, POLL_MS);
        return;
      }
      setLoading(false);
      setChain(c);
      if (c.status === 'failed') setError(c.message ?? 'The option chain could not be loaded.');
    };
    apiClient.research.optionChain({ symbol }).then(settle, (err: unknown) => {
      if (stale()) return;
      setLoading(false);
      setError(err instanceof ApiError ? err.message : 'Could not load the option chain.');
    });
  }, [symbol, reload]);

  const refresh = useCallback(() => setReload((n) => n + 1), []);
  return { chain, view: chain?.view ?? null, error, loading, refresh };
}
