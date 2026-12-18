import { regularSession, tradingDays, type Bar } from '@tm/domain';
import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { seriesKey } from './data';
import { dataQuality, provenanceKey, runProvenance } from './provenance';

/** N788 (spec Dec 18 P2-9): one provenance label per run, and its data quality. */

const BEFORE = '2026-12-01T00:00:00Z';
const AFTER = '2026-12-10T00:00:00Z';

describe('provenance', () => {
  it('reads Alpaca SIP from the new prefix, and splits the old alpaca-iex- prefix by date', () => {
    expect(provenanceKey(['alpaca-sip-abc'], BEFORE)).toBe('alpaca-sip');
    // The [Inferred] spec item: SIP-era runs still carried alpaca-iex- versions.
    expect(provenanceKey(['alpaca-iex-abc'], AFTER)).toBe('alpaca-sip');
    expect(provenanceKey(['alpaca-iex-abc'], BEFORE)).toBe('alpaca-iex');
    expect(provenanceKey(['demo-history@1'], AFTER)).toBe('demo');
    expect(provenanceKey(['custom-1', 'alpaca-sip-2'], AFTER)).toBe('mixed');
  });
  it('labels a run with vendor, feed, adjustment and dates; the old constant is ignored', () => {
    const p = runProvenance({
      dataSource: 'demo-history',
      dataVersions: ['alpaca-iex-1'],
      createdAt: AFTER,
      inputs: { from: '2025-01-02', to: '2025-12-31', adjustment: 'split_only' },
    });
    expect(p.label).toBe(
      'Alpaca · SIP (all US exchanges) · split adjusted · 2025-01-02 to 2025-12-31',
    );
    expect(
      runProvenance({
        dataSource: 'alpaca-iex',
        createdAt: AFTER,
        inputs: { from: '2025-01-02', to: '2025-12-31' },
      }).key,
    ).toBe('alpaca-iex');
  });
});

describe('dataQuality', () => {
  const A = '00000000-0000-4000-8000-00000000000a';
  const days = tradingDays('2025-03-03', '2025-03-14');
  const bar = (d: string, volume = 100): Bar => {
    const s = regularSession(d)!;
    const v = new Decimal(10);
    return {
      start: s.open,
      end: s.close,
      open: v,
      high: v,
      low: v,
      close: v,
      volume: new Decimal(volume),
    };
  };
  const spec = {
    instrumentId: A,
    interval: '1d' as const,
    adjustment: 'split_and_dividend' as const,
    session: 'regular' as const,
  };
  it('counts missing sessions, days without volume and series left out', () => {
    const bars = days
      .filter((d) => d !== '2025-03-05' && d !== '2025-03-06')
      .map((d) => bar(d, d === '2025-03-10' ? 0 : 100));
    const q = dataQuality(
      {
        series: new Map([[seriesKey(spec), bars]]),
        leftOut: [{ symbol: 'ZZZ', reason: 'no bars' }],
      },
      [{ spec, from: '2025-03-03', to: '2025-03-14' }],
      () => 'DEMO-A',
      '2025-03-14',
    );
    expect(q).toEqual({
      dropped: [{ symbol: 'ZZZ', reason: 'no bars' }],
      gaps: [{ symbol: 'DEMO-A', missingSessions: 2, first: '2025-03-05' }],
      staleDays: [{ symbol: 'DEMO-A', days: 1 }],
      seriesChecked: 1,
    });
  });
});
