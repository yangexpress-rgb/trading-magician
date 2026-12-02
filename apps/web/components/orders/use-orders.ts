'use client';

import {
  ApiError,
  type ExecutionStatusDto,
  type OrderListDto,
  type PositionDto,
} from '@tm/contracts';
import { useCallback, useEffect, useRef, useState } from 'react';
import { PAGE_SIZE, pageFrom } from '@/components/list/pager';
import { apiClient } from '@/lib/api-client';
import { subscribeLive, type LiveState } from '@/lib/live-events';
import { since24h } from '@/lib/execution-filters';
import type { OrderFilters } from '@/lib/order-filters';

export type { LiveState };

export type { OrderFilters };

export interface OrdersData {
  list: OrderListDto | null;
  positions: PositionDto[] | null;
  status: ExecutionStatusDto | null;
  error: string | null;
  live: LiveState;
  /** Bumped on every refresh, so an open detail panel can re-read too. */
  version: number;
  /**
   * Whether `list` answers the filters asked for now. After a filter change the
   * previous list stays in memory until the new read lands; it must not be shown
   * as this filter's result (the old list, or its empty state, would be wrong).
   */
  current: boolean;
  refresh: () => void;
}

/** A backstop in case a change notice is missed. */
const FALLBACK_REFRESH_MS = 30_000;

/**
 * The Orders tab's data, kept current by server-sent events (§15.2): the
 * server says when something may have changed and the page re-reads it, so
 * nobody has to reload to see orders appear, fill or cancel.
 */
export function useOrders(
  filters: OrderFilters,
  timeZone: string,
  /** The rolling past 24 hours (N501): the window's start is taken afresh on every read. */
  last24h = false,
): OrdersData {
  const [list, setList] = useState<OrderListDto | null>(null);
  const [positions, setPositions] = useState<PositionDto[] | null>(null);
  const [status, setStatus] = useState<ExecutionStatusDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState<LiveState>('connecting');
  const [version, setVersion] = useState(0);
  const latest = useRef(0);
  const [loadedFor, setLoadedFor] = useState<string | null>(null);

  const key = JSON.stringify({ ...filters, last24h });
  const load = useCallback(async () => {
    const ticket = ++latest.current;
    const {
      page,
      last24h: rolling,
      ...f
    } = JSON.parse(key) as OrderFilters & {
      last24h: boolean;
    };
    try {
      const [l, p, s] = await Promise.all([
        apiClient.orders.list({
          ...f,
          ...(rolling ? { since: since24h() } : {}),
          tz: timeZone,
          limit: PAGE_SIZE,
          offset: (pageFrom(page) - 1) * PAGE_SIZE,
        }),
        apiClient.positions.list(),
        apiClient.execution.status(),
      ]);
      if (ticket !== latest.current) return;
      setList(l);
      setPositions(p.positions);
      setStatus(s);
      setError(null);
      setLoadedFor(key);
      setVersion((v) => v + 1);
    } catch (e) {
      if (ticket !== latest.current) return;
      setError(e instanceof ApiError ? e.message : 'Could not load orders. Retrying…');
    }
  }, [key, timeZone]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const onChange = () => void load();
    const unsubscribe = subscribeLive({ onChange, onState: setLive });
    const timer = setInterval(onChange, FALLBACK_REFRESH_MS);
    return () => {
      unsubscribe();
      clearInterval(timer);
    };
  }, [load]);

  return {
    list,
    positions,
    status,
    error,
    live,
    version,
    current: loadedFor === key,
    refresh: () => void load(),
  };
}
