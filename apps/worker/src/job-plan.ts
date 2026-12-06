import { deployProfile, type DeployProfile } from '@tm/domain';

/**
 * Every loop the worker can start (N636, ADR 0170 A2). `research` loops never
 * start under the production profile, whatever their own switches say: they
 * record research data, serve research pages or the Local Companion, or run
 * back tests, all of which live on the local install. The list is the
 * enumeration docs/deploy.md ("The production profile") publishes.
 */
export const WORKER_JOBS = [
  // Trading: what live trading needs.
  { id: 'runtimes', label: 'Paper and live strategy runtimes', research: false },
  { id: 'feed_checks', label: 'Data feed checks', research: false },
  { id: 'broker_checks', label: 'Broker checks', research: false },
  { id: 'valuations', label: 'Valuations and closes', research: false },
  { id: 'billing', label: 'Billing sync', research: false },
  { id: 'heartbeat', label: 'Heartbeat', research: false },
  { id: 'instrument_lookups', label: 'Instrument lookups', research: false },
  { id: 'storage', label: 'Storage upkeep (Core)', research: false },
  { id: 'traffic_log', label: 'Alpaca traffic log', research: false },
  // Research: absent from production.
  { id: 'backtests', label: 'Back-test queue', research: true },
  { id: 'options_recording', label: 'Options chain recording and volume', research: true },
  { id: 'live_chains', label: 'Research › Options live chains', research: true },
  { id: 'events_recording', label: 'Earnings, deals and rates recording', research: true },
  { id: 'short_interest', label: 'FINRA short interest', research: true },
  { id: 'fear_greed', label: 'CNN Fear & Greed', research: true },
  { id: 'index_strip', label: 'Index strip (Cboe SPX, NDX, VIX)', research: true },
  { id: 'price_ranges', label: '52-week ranges', research: true },
  { id: 'group_membership', label: 'S&P 500 membership sync', research: true },
  { id: 'ml_snapshots', label: 'ML feature snapshots', research: true },
  { id: 'pattern_snapshots', label: 'Pattern factor store', research: true },
  { id: 'event_paths', label: 'Pattern event paths', research: true },
  { id: 'companion_inbox', label: 'Local Companion pushes', research: true },
  { id: 'companion_fetch', label: 'Local Companion fetches (incl. Track B SIP)', research: true },
  { id: 'stock_screens', label: 'Research › Screener', research: true },
  { id: 'price_charts', label: 'Research › Price charts', research: true },
  { id: 'watch_quotes', label: 'Research › Watch list quotes', research: true },
  { id: 'company_reports', label: 'Company reports (SEC)', research: true },
  { id: 'uncovered_probe', label: 'Uncovered-options probe', research: true },
] as const;

export type WorkerJobId = (typeof WORKER_JOBS)[number]['id'];

export interface WorkerJobPlan {
  profile: DeployProfile;
  /** Whether the profile lets this loop start; its own switch may still keep it off. */
  allows(id: WorkerJobId): boolean;
  /** Records a loop as started, for the job list. */
  started(id: WorkerJobId): void;
  /** The job list: every loop, on or off. */
  list(): { id: WorkerJobId; label: string; research: boolean; on: boolean }[];
}

export function workerJobPlan(
  env: Record<string, string | undefined> = process.env,
): WorkerJobPlan {
  const profile = deployProfile(env);
  const on = new Set<WorkerJobId>();
  const allows = (id: WorkerJobId) =>
    profile !== 'production' || !WORKER_JOBS.find((j) => j.id === id)?.research;
  return {
    profile,
    allows,
    started(id) {
      if (!allows(id)) throw new Error(`${id} is a research loop and must not start in production`);
      on.add(id);
    },
    list: () => WORKER_JOBS.map((j) => ({ ...j, on: on.has(j.id) })),
  };
}
