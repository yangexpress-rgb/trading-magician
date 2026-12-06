import { describe, expect, it } from 'vitest';
import { backtestDataEra, SIP_SWITCH_AT } from './data-era';

describe('backtestDataEra (N634)', () => {
  it('reads runs created before the SIP worker went live as IEX-era', () => {
    expect(backtestDataEra('2026-12-05T14:46:16Z')).toBe('iex');
    expect(backtestDataEra(new Date('2026-11-01T00:00:00Z'))).toBe('iex');
  });
  it('reads runs from the switch on as SIP', () => {
    expect(backtestDataEra(SIP_SWITCH_AT)).toBe('sip');
    expect(backtestDataEra('2026-12-06T21:00:00Z')).toBe('sip');
  });
});
