'use client';

import {
  ApiError,
  type ListOrdersQuery,
  type ExecutionStatusDto,
  type OrderListDto,
  type PerformanceTradeDto,
  type PositionDto,
  type StoppedRunsDto,
} from '@tm/contracts';
import type { StrategyCategory } from '@tm/domain';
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

/** The sort and header filters of the Orders table (N594), read on the server. */
export interface OrdersTableAsk {
  sort?: ListOrdersQuery['sort'];
  dir?: ListOrdersQuery['dir'];
  sort2?: ListOrdersQuery['sort2'];
  dir2?: ListOrdersQuery['dir2'];
  /** The header filters, JSON. */
  cf?: string;
}

/** The bar's filters as an orders read asks for them, without the page. */
export function valuesAsk(filters: OrderFilters, last24h: boolean): ListOrdersQuery {
  const f: OrderFilters = { ...filters };
  delete f.page;
  delete f.sort;
  delete f.dir;
  return { ...f, ...(last24h ? { since: since24h() } : {}) };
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
  /** The rolling past 24 hours (N502): the window's start is taken afresh on every read. */
  last24h = false,
  /** The table's sort and header filters (N594); they replace the address's own sort. */
  table: OrdersTableAsk = {},
): OrdersData {
  const [list, setList] = useState<OrderListDto | null>(null);
  const [positions, setPositions] = useState<PositionDto[] | null>(null);
  const [status, setStatus] = useState<ExecutionStatusDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState<LiveState>('connecting');
  const [version, setVersion] = useState(0);
  const latest = useRef(0);
  const [loadedFor, setLoadedFor] = useState<string | null>(null);

  const key = JSON.stringify({ ...filters, sort: undefined, dir: undefined, ...table, last24h });
  const load = useCallback(async () => {
    const ticket = ++latest.current;
    const {
      page,
      last24h: rolling,
      ...f
    } = JSON.parse(key) as OrderFilters &
      OrdersTableAsk & {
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

/** What the Stopped list is read with (brief v0.2 §3.6): the bar's run filters. */
export interface StoppedRunsAsk {
  accountId?: string | undefined;
  strategyId?: string | undefined;
  runtimeId?: string | undefined;
  type?: 'options' | 'stock_etf' | undefined;
}

/** Stopped runs read per request; the list asks until it has them all. */
const STOPPED_BATCH = 200;

/**
 * Every stopped run for Execution › Strategies under the Stopped filter (the
 * execution status leaves them out). All of them are read, in batches, so the
 * list can sort the whole set before showing it a page at a time; sorting
 * only the page on screen would miss runs on later pages. `ask` null reads
 * nothing; `version` re-reads them whenever the page refreshes.
 */
export function useStoppedRuns(
  ask: StoppedRunsAsk | null,
  version: number,
): { data: StoppedRunsDto | null; current: boolean; error: string | null } {
  const [data, setData] = useState<StoppedRunsDto | null>(null);
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const key = ask ? JSON.stringify(ask) : null;
  useEffect(() => {
    if (!key) return;
    const f = JSON.parse(key) as StoppedRunsAsk;
    let live = true;
    const readAll = async (): Promise<StoppedRunsDto> => {
      const first = await apiClient.execution.stopped({ ...f, limit: STOPPED_BATCH, offset: 0 });
      const runtimes = [...first.runtimes];
      while (live && runtimes.length < first.total) {
        const next = await apiClient.execution.stopped({
          ...f,
          limit: STOPPED_BATCH,
          offset: runtimes.length,
        });
        if (next.runtimes.length === 0) break;
        runtimes.push(...next.runtimes);
      }
      return { ...first, total: runtimes.length, runtimes };
    };
    readAll()
      .then((d) => {
        if (!live) return;
        setData(d);
        setLoadedFor(key);
        setError(null);
      })
      .catch((e: unknown) => {
        if (live) setError(e instanceof ApiError ? e.message : 'Could not load stopped runs.');
      });
    return () => {
      live = false;
    };
  }, [key, version]);
  return { data, current: key !== null && loadedFor === key, error };
}

/** What the Cycles tab asks for (cycle-records brief v0.2 §3.3): the shared bar's filters. */
export interface CycleTradesAsk {
  strategyId?: string | undefined;
  runtimeId?: string | undefined;
  accountId?: string | undefined;
  type?: StrategyCategory | undefined;
  from?: string | undefined;
  to?: string | undefined;
  mode: 'paper' | 'live';
}

/**
 * The cycle records the Cycles tab lists: Performance's own trades for these
 * filters (one computation everywhere, §3.3), read again on every live change.
 */
export function useCycleTrades(
  ask: CycleTradesAsk | null,
  version: number,
): { trades: PerformanceTradeDto[] | null; current: boolean; error: string | null } {
  const [trades, setTrades] = useState<PerformanceTradeDto[] | null>(null);
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const key = ask ? JSON.stringify(ask) : null;
  useEffect(() => {
    if (!key) return;
    const { runtimeId, ...f } = JSON.parse(key) as CycleTradesAsk;
    let live = true;
    apiClient.performance
      .trades({
        mode: f.mode,
        ...(f.strategyId ? { strategyId: [f.strategyId] } : {}),
        ...(f.accountId ? { accountId: [f.accountId] } : {}),
        ...(f.type ? { type: [f.type] } : {}),
        ...(f.from ? { from: f.from } : {}),
        ...(f.to ? { to: f.to } : {}),
      })
      .then((d) => {
        if (!live) return;
        setTrades(runtimeId ? d.trades.filter((t) => t.runtimeId === runtimeId) : d.trades);
        setLoadedFor(key);
        setError(null);
      })
      .catch((e: unknown) => {
        if (live) setError(e instanceof ApiError ? e.message : 'Could not load cycles.');
      });
    return () => {
      live = false;
    };
  }, [key, version]);
  return { trades, current: key !== null && loadedFor === key, error };
}
