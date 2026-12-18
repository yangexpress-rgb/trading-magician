import { describe, expect, it } from 'vitest';
import { isTradingDay, nextTradingDay } from '../market/calendar';
import { FOREIGN_EARNINGS, firstSessionAfter } from './foreign-earnings';

describe('foreign filers’ results releases (index outlook §5)', () => {
  it('holds the 336 checked releases of 16 companies, one a filing', () => {
    expect(FOREIGN_EARNINGS).toHaveLength(336);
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
    expect([count('match'), count('off'), count('unchecked')]).toEqual([187, 84, 65]);
  });

  it('dates NetEase and Trip.com releases the New York evening before the filing', () => {
    const ntes = FOREIGN_EARNINGS.find((r) => r.symbol === 'NTES' && r.day === '2019-08-07')!;
    expect([ntes.session, ntes.source]).toEqual(['after_close', 'release_text']);
    expect(firstSessionAfter(ntes, nextTradingDay)).toBe('2019-08-08');
    // Vodafone's corrected dates (hand check of the largest flags).
    const vod = FOREIGN_EARNINGS.filter((r) => r.symbol === 'VOD').map((r) => r.day);
    expect(vod).toEqual(expect.arrayContaining(['2016-02-04', '2016-07-22', '2016-11-15']));
  });

  it('grades every row confirmed, assumed or flagged', () => {
    const count = (c: string) => FOREIGN_EARNINGS.filter((r) => r.confidence === c).length;
    expect([count('confirmed'), count('assumed'), count('flagged')]).toEqual([164, 123, 49]);
    const of = (symbol: string) => FOREIGN_EARNINGS.filter((r) => r.symbol === symbol);
    expect(of('ASML').every((r) => r.confidence === 'confirmed')).toBe(true);
    // Assumed timing with the volume peak on another day is flagged, London 07:00 included.
    for (const r of FOREIGN_EARNINGS) {
      if (r.confidence === 'assumed') expect(r.volumeCheck, `${r.symbol} ${r.day}`).not.toBe('off');
    }
    // Thomson Reuters 2025: the results filing, not the follow-up a day later.
    expect(of('TRI').map((r) => r.day)).toEqual(
      expect.arrayContaining(['2025-05-01', '2025-08-06', '2025-11-04']),
    );
  });

  it('puts every release that is not after the close on a trading day', () => {
    for (const r of FOREIGN_EARNINGS) {
      if (r.session !== 'after_close')
        expect(isTradingDay(r.day), `${r.symbol} ${r.day}`).toBe(true);
    }
  });

  it('reads a release after the close on the next session', () => {
    const arm = FOREIGN_EARNINGS.find((r) => r.symbol === 'ARM' && r.day === '2024-02-07')!;
    expect(firstSessionAfter(arm, nextTradingDay)).toBe('2024-02-08');
    const asml = FOREIGN_EARNINGS.find((r) => r.symbol === 'ASML' && r.day === '2024-01-24')!;
    expect(firstSessionAfter(asml, nextTradingDay)).toBe('2024-01-24');
  });
});
