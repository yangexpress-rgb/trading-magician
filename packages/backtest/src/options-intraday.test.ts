import { describe, expect, it } from 'vitest';
import { INTRADAY_BY_DEFAULT, intradayOn, OPTION_MINUTES_FROM } from './options-history';

/** N928 (Yong 2026-12-28): intraday is the default where the 1-minute bars cover the run. */
describe('intradayOn', () => {
  const withMinutes = { minuteBars: async () => new Map() };
  it('runs intraday on a history with 1-minute bars from their first day', () => {
    expect(intradayOn(withMinutes, { from: OPTION_MINUTES_FROM }, undefined)).toBe(
      INTRADAY_BY_DEFAULT,
    );
    expect(intradayOn(withMinutes, { from: OPTION_MINUTES_FROM }, true)).toBe(true);
    expect(intradayOn(withMinutes, { from: '2024-01-17' }, true)).toBe(false);
  });
  it('runs daily when asked, or when the history has no 1-minute bars (Railway)', () => {
    expect(intradayOn(withMinutes, { from: '2025-01-02' }, false)).toBe(false);
    expect(intradayOn({}, { from: '2025-01-02' }, true)).toBe(false);
  });
});
