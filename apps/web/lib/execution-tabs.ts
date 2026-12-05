import { FILTER_PARAMS } from './order-filters';

/**
 * The Execution view's tabs (Execution brief v0.3 §3.1): the old Orders page's
 * three sections, each on its own route, the way Quantitative Research has tools.
 */
export const EXECUTION_TABS = [
  { id: 'strategies', label: 'Strategies' },
  // One record per cycle, Entry to Exit (cycle-records brief v0.2 §3.3);
  // right after Strategies since N615.
  { id: 'cycles', label: 'Cycles' },
  { id: 'orders', label: 'Orders' },
  { id: 'positions', label: 'Positions' },
  // Every incident, open ones first, with its history (error rules brief v0.2 §7, N610).
  { id: 'incidents', label: 'Incidents' },
] as const;
export type ExecutionTab = (typeof EXECUTION_TABS)[number]['id'];

export const EXECUTION_HOME = '/execution';
/** The tab /execution opens on (brief O1). */
export const DEFAULT_TAB: ExecutionTab = 'strategies';

export function executionPath(tab: ExecutionTab, search = ''): string {
  return `${EXECUTION_HOME}/${tab}${search}`;
}

/** One strategy's execution page (N615): its positions, cycles and results. */
export function strategyExecutionPath(strategyId: string): string {
  return `${EXECUTION_HOME}/strategy/${strategyId}`;
}

/** The tab a path shows; the default for /execution itself or anything unknown. */
export function tabOf(pathname: string): ExecutionTab {
  const id = pathname.split(/[?#]/, 1)[0]?.split('/')[2];
  return EXECUTION_TABS.find((t) => t.id === id)?.id ?? DEFAULT_TAB;
}

function search(params: URLSearchParams): string {
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

/**
 * Where an old /orders link goes now (brief §3.1). Stored notifications and
 * bookmarks hold these links, so the redirect is permanent and keeps every
 * parameter: a link with an order filter opens the Orders tab with it, a
 * "just started" link opens Strategies with the new run highlighted, and a
 * plain /orders opens the default tab.
 */
export function ordersRedirect(params: URLSearchParams): string {
  const filtered = Object.values(FILTER_PARAMS).some((p) => params.get(p));
  if (filtered) return executionPath('orders', search(params));
  return executionPath(DEFAULT_TAB, search(params));
}
