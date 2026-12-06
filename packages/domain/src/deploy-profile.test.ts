import { describe, expect, it } from 'vitest';
import {
  assertProductionProfile,
  deployProfile,
  isResearchPath,
  ProductionProfileError,
  productionProfileViolations,
} from './deploy-profile';

describe('deploy profile (N636)', () => {
  it('is full unless DEPLOY_PROFILE is exactly production', () => {
    expect(deployProfile({})).toBe('full');
    expect(deployProfile({ DEPLOY_PROFILE: 'Production' })).toBe('full');
    expect(deployProfile({ DEPLOY_PROFILE: 'production' })).toBe('production');
  });

  it('refuses research variables only under production', () => {
    const research = { RESEARCH_DATABASE_URL: 'postgres://x', RESEARCH_MODE: 'companion' };
    expect(productionProfileViolations(research)).toEqual([]);
    expect(() => assertProductionProfile(research)).not.toThrow();
    const prod = { ...research, DEPLOY_PROFILE: 'production', RESEARCH_DATABASE_APP_URL: ' ' };
    expect(productionProfileViolations(prod)).toEqual(['RESEARCH_DATABASE_URL', 'RESEARCH_MODE']);
    expect(() => assertProductionProfile(prod)).toThrow(ProductionProfileError);
    expect(() => assertProductionProfile({ DEPLOY_PROFILE: 'production' })).not.toThrow();
  });

  it('names the research surfaces, back tests included', () => {
    for (const p of [
      '/research',
      '/research/patterns/studies/1',
      '/settings/research-storage',
      '/api/companion/v1/hello',
      '/api/v1/research/watch-list',
      '/api/v1/backtests/abc/trades',
      '/api/v1/screen-snapshots',
      '/api/v1/strategies/abc/backtests',
    ])
      expect(isResearchPath(p), p).toBe(true);
    for (const p of [
      '/researcher',
      '/strategy-lab/abc',
      '/execution/strategies',
      '/settings/accounts',
      '/api/v1/strategies/abc',
      '/api/v1/strategies/abc/start',
      '/library',
    ])
      expect(isResearchPath(p), p).toBe(false);
  });
});
