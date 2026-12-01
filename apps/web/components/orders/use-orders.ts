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
  refresh: () => void;
}

/** A backstop in case a change notice is missed. */
const FALLBACK_REFRESH_MS = 30_000;

/**
 * The Orders tab's data, kept current by server-sent events (§15.2): the
 * server says when something may have changed and the page re-reads it, so
 * nobody has to reload to see orders appear, fill or cancel.
 */
export function useOrders(filters: OrderFilters, timeZone: string): OrdersData {
  const [list, setList] = useState<OrderListDto | null>(null);
  const [positions, setPositions] = useState<PositionDto[] | null>(null);
  const [status, setStatus] = useState<ExecutionStatusDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState<LiveState>('connecting');
  const [version, setVersion] = useState(0);
  const latest = useRef(0);

  const key = JSON.stringify(filters);
  const load = useCallback(async () => {
    const ticket = ++latest.current;
    const { page, ...f } = JSON.parse(key) as OrderFilters;
    try {
      const [l, p, s] = await Promise.all([
        apiClient.orders.list({
          ...f,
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

  return { list, positions, status, error, live, version, refresh: () => void load() };
}
