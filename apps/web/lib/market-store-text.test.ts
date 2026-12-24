import { describe, expect, it } from 'vitest';
import { gapText, gapsText, isBehind, sourceText, studioContact } from './market-store-text';

describe('Market data store words (N816)', () => {
  const now = new Date('2026-12-24T12:00:00Z');

  it('reads the Studio offline after 35 minutes without a hello', () => {
    expect(studioContact(null, now)).toBe('never');
    expect(studioContact('2026-12-24T11:30:00Z', now)).toBe('online');
    expect(studioContact('2026-12-24T11:20:00Z', now)).toBe('offline');
  });

  it('counts and samples gaps', () => {
    expect(gapsText(0)).toBe('No gaps');
    expect(gapsText(1)).toBe('1 gap');
    expect(gapsText(1204)).toBe('1,204 gaps');
    expect(gapText({ symbol: 'XYZ', from: '2019-03-04', to: '2019-03-05', days: 2 })).toBe(
      'XYZ 2019-03-04 to 2019-03-05 (2 days)',
    );
    expect(gapText({ symbol: null, from: '2020-01-02', to: '2020-01-02', days: 1 })).toBe(
      'All symbols 2020-01-02 (1 day)',
    );
  });

  it('names the source and marks a dataset behind the store', () => {
    expect(sourceText('alpaca', 'sip')).toBe('alpaca · sip');
    expect(sourceText('core', null)).toBe('core');
    expect(isBehind('2026-12-22', '2026-12-23')).toBe(true);
    expect(isBehind(null, '2026-12-23')).toBe(true);
    expect(isBehind('2026-12-23', '2026-12-23')).toBe(false);
    expect(isBehind(null, null)).toBe(false);
  });
});
