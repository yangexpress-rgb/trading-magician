import { describe, expect, it } from 'vitest';
import { nextTradingDay } from '../market/calendar';
import { FOREIGN_EARNINGS, firstSessionAfter } from './foreign-earnings';

describe('foreign filers’ results releases (index outlook §5)', () => {
  it('holds the 335 checked releases of 16 companies, one a filing', () => {
    expect(FOREIGN_EARNINGS).toHaveLength(335);
    expect(new Set(FOREIGN_EARNINGS.map((r) => r.symbol)).size).toBe(16);
    const accessions = FOREIGN_EARNINGS.map((r) => r.accession);
    expect(new Set(accessions).size).toBe(accessions.length);
    for (const r of FOREIGN_EARNINGS) expect(r.accession).toMatch(/^\d{10}-\d{2}-\d{6}$/);
  });

  it('dates late filers by the release text, London filers before the open', () => {
    const jd = FOREIGN_EARNINGS.filter((r) => r.symbol === 'JD');
    expect(jd.every((r) => r.source === 'release_text')).toBe(true);
    const azn = FOREIGN_EARNINGS.filter((r) => r.symbol === 'AZN');
    expect(azn.every((r) => r.source === 'london_0700' && r.session === 'before_open')).toBe(true);
  });

  it('keeps the printed date and flags releases whose volume peak fell elsewhere', () => {
    const count = (c: string) => FOREIGN_EARNINGS.filter((r) => r.volumeCheck === c).length;
    expect([count('match'), count('off'), count('unchecked')]).toEqual([184, 86, 65]);
  });

  it('reads a release after the close on the next session', () => {
    const arm = FOREIGN_EARNINGS.find((r) => r.symbol === 'ARM' && r.day === '2024-02-07')!;
    expect(firstSessionAfter(arm, nextTradingDay)).toBe('2024-02-08');
    const asml = FOREIGN_EARNINGS.find((r) => r.symbol === 'ASML' && r.day === '2024-01-24')!;
    expect(firstSessionAfter(asml, nextTradingDay)).toBe('2024-01-24');
  });
});
