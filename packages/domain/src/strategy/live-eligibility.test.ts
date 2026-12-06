import { describe, expect, it } from 'vitest';
import { createDefinition } from './defaults';
import { liveEligibility, METRIC_CATEGORY_SOURCES, metricInput } from './live-eligibility';
import { QQQ, workedExample } from './machine-fixtures';
import { METRICS, ML_SCORE_METRIC } from './metrics';
import type { StrategyDefinition } from './schema';

const STOCK = '00000000-0000-4000-8000-00000000000a';
const SPX = '00000000-0000-4000-8000-0000000000c1';

/** A rules-form version entering on an ML score above 0.6 (the N637 refusal fixture). */
function mlVersion(): StrategyDefinition {
  let n = 0;
  const def = createDefinition(() => `id${++n}`);
  def.entry.condition.children.push({
    kind: 'comparison',
    id: 'cmp1',
    operator: 'gt',
    left: {
      kind: 'metric',
      id: 'm1',
      metric: ML_SCORE_METRIC,
      params: { modelKey: 'sp500-21d' },
      instrumentId: STOCK,
    },
    right: { kind: 'constant', id: 'k1', value: '0.6' },
  } as never);
  return def;
}

describe('live eligibility (N637, ADR 0170 A4)', () => {
  it('marks every metric in the catalog', () => {
    for (const m of METRICS) {
      expect(METRIC_CATEGORY_SOURCES[m.category], m.id).toBeDefined();
      expect(metricInput(m.id).availability).toMatch(/^(production|research)$/);
    }
    expect(metricInput('no.such.metric').availability).toBe('research');
  });

  it('refuses a version that reads an ML score, with the reason', () => {
    const r = liveEligibility(mlVersion());
    expect(r.eligible).toBe(false);
    expect(r.blocking.map((b) => b.key)).toEqual(['metric:ml.score']);
    expect(r.summary).toBe(
      'Not eligible for live: it reads ML score (ML model scores (trained on the local install)), which is research-only and not available in production. It can still run on paper and in back tests.',
    );
  });

  it('passes a price/volume state machine (the QQQ worked example)', () => {
    const r = liveEligibility(workedExample(), [{ id: QQQ, symbol: 'QQQ', assetClass: 'etf' }]);
    expect(r.blocking).toEqual([]);
    expect(r.eligible).toBe(true);
    expect(r.inputs.length).toBeGreaterThan(0);
    expect(r.inputs.every((i) => i.availability === 'production')).toBe(true);
    expect(r.summary).toMatch(/^Eligible for live/);
  });

  it('counts an index instrument as research-only (recorded bars)', () => {
    const def = mlVersion();
    def.entry.condition.children = [
      {
        kind: 'comparison',
        id: 'c2',
        operator: 'gt',
        left: {
          kind: 'market',
          id: 'b1',
          field: 'close',
          instrumentId: SPX,
          interval: '1d',
          adjustment: 'split_and_dividend',
          session: 'regular',
          offset: 0,
        },
        right: { kind: 'constant', id: 'k2', value: '5000' },
      } as never,
    ];
    const r = liveEligibility(def, [{ id: SPX, symbol: 'SPX', assetClass: 'index' }]);
    expect(r.eligible).toBe(false);
    expect(r.blocking.map((b) => b.key)).toEqual(['index:SPX']);
    expect(liveEligibility(def, [{ id: SPX, symbol: 'SPY', assetClass: 'etf' }]).eligible).toBe(
      true,
    );
  });
});
