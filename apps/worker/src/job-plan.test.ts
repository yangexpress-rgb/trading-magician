import { describe, expect, it } from 'vitest';
import { WORKER_JOBS, workerJobPlan } from './job-plan';

describe('worker job plan (N636)', () => {
  it('allows every loop on the full profile', () => {
    const plan = workerJobPlan({});
    expect(plan.profile).toBe('full');
    for (const j of WORKER_JOBS) expect(plan.allows(j.id)).toBe(true);
  });

  it('allows no research loop on the production profile, and keeps trading', () => {
    const plan = workerJobPlan({ DEPLOY_PROFILE: 'production' });
    expect(WORKER_JOBS.filter((j) => plan.allows(j.id)).map((j) => j.id)).toEqual([
      'runtimes',
      'feed_checks',
      'broker_checks',
      'valuations',
      'billing',
      'heartbeat',
      'instrument_lookups',
      'storage',
      'traffic_log',
    ]);
    expect(() => plan.started('backtests')).toThrow(/research loop/);
    plan.started('runtimes');
    expect(plan.list().find((j) => j.id === 'runtimes')?.on).toBe(true);
    expect(plan.list().filter((j) => j.on)).toHaveLength(1);
  });

  it('enumerates the research loops docs/deploy.md publishes', () => {
    expect(WORKER_JOBS.filter((j) => j.research).map((j) => j.id)).toEqual([
      'backtests',
      'options_recording',
      'live_chains',
      'events_recording',
      'short_interest',
      'fear_greed',
      'index_strip',
      'price_ranges',
      'group_membership',
      'ml_snapshots',
      'pattern_snapshots',
      'event_paths',
      'companion_inbox',
      'companion_fetch',
      'stock_screens',
      'price_charts',
      'watch_quotes',
      'company_reports',
      'uncovered_probe',
    ]);
  });
});
