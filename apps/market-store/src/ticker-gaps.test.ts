import { describe, expect, it } from 'vitest';
import { judge, KNOWN_GAPS, type TickerAction } from './ticker-gaps';
import type { VendorListing } from './vendor';

const listing = (symbol: string, name: string | null, status = 'active'): VendorListing => ({
  symbol,
  status,
  exchange: 'NYSE',
  name,
  payload: { symbol, name, status },
});
const action = (kind: string, day: string, symbol: string, other: string | null): TickerAction => ({
  kind,
  day,
  symbol,
  otherSymbol: other,
});

describe('who a ticker belonged to (N837)', () => {
  const zed = { symbol: 'ZED', last: '2019-08-08', first: '2026-02-12' };

  it('takes Alpaca’s own record of the company’s end as another company after the gap', () => {
    for (const a of [
      action('cash_merger', '2019-08-09', 'ZED', 'OXY'),
      action('worthless_removal', '2019-09-01', 'ZED', null),
      action('name_change', '2019-08-09', 'ZED', 'ZEDX'),
    ])
      expect(judge(zed, [listing('ZED', 'Zeta')], [a]).verdict).toBe('reused');
    // One from years before the gap says nothing about it.
    const early = action('name_change', '2016-02-01', 'ZED', 'ZEDX');
    expect(judge(zed, [listing('ZED', 'Zeta')], [early]).verdict).toBe('undecided');
  });

  it('takes two records with different names as two companies, and one renamed as one', () => {
    const two = [listing('ZED', 'Zeta Corp'), listing('ZED', 'Anadarko Petroleum', 'inactive')];
    expect(judge(zed, two, []).verdict).toBe('reused');
    const same = [listing('ZED', 'The Zeta Corp.'), listing('ZED', 'Zeta, Inc.', 'inactive')];
    expect(judge(zed, same, []).verdict).toBe('undecided');
  });

  it('decides nothing from a gap alone, or from a company that took the ticker', () => {
    expect(judge(zed, [listing('ZED', 'Zeta')], [])).toMatchObject({ verdict: 'undecided' });
    const arrived = action('name_change', '2026-02-12', 'ZETA', 'ZED');
    expect(judge(zed, [listing('ZED', 'Zeta')], [arrived]).verdict).toBe('undecided');
  });

  it('checks what is known of a gap against Alpaca’s record before it counts', () => {
    const apc = { symbol: 'APC', last: '2019-08-08', first: '2026-02-12' };
    expect(judge(apc, [listing('APC', 'Apex Something')], []).verdict).toBe('reused');
    expect(judge(apc, [listing('APC', 'Anadarko Petroleum Corp')], []).verdict).toBe('undecided');
    expect(judge(apc, [], []).verdict).toBe('undecided');
    // Another gap of the same ticker is not the known one.
    expect(judge({ ...apc, first: '2027-02-12' }, [listing('APC', 'Apex')], []).verdict).toBe(
      'undecided',
    );
    // Beyond took Bed Bath & Beyond's name with its ticker: the name cannot tell them apart.
    const bbby = { symbol: 'BBBY', last: '2023-05-02', first: '2025-08-29' };
    expect(judge(bbby, [listing('BBBY', 'Bed Bath & Beyond, Inc.')], []).verdict).toBe('reused');
  });

  it('keeps a halted company whole, and says so when Alpaca’s record disagrees', () => {
    const nbis = { symbol: 'NBIS', last: '2022-02-25', first: '2024-10-21' };
    const rename = action('name_change', '2024-08-20', 'YNDX', 'NBIS');
    expect(judge(nbis, [listing('NBIS', 'Nebius Group')], [rename]).verdict).toBe('same');
    const end = action('cash_merger', '2024-08-20', 'NBIS', null);
    expect(judge(nbis, [listing('NBIS', 'Nebius Group')], [end]).verdict).toBe('undecided');
  });

  it('settles from public filings what Alpaca has no record of (N853)', () => {
    const chk = { symbol: 'CHK', last: '2020-06-26', first: '2021-02-10' };
    expect(judge(chk, [], []).verdict).toBe('reused');
    // New shares of the company that cancelled its old ones: its name is on both sides.
    const btu = { symbol: 'BTU', last: '2016-04-12', first: '2017-04-04' };
    expect(judge(btu, [listing('BTU', 'Peabody Energy Corporation')], []).verdict).toBe('reused');
    // Two gaps of one ticker, each with its own verdict.
    const one = { symbol: 'ONE', last: '2016-08-04', first: '2018-03-28' };
    expect(judge(one, [], []).verdict).toBe('reused');
    expect(judge({ ...one, last: '2021-10-11', first: '2022-01-06' }, [], []).verdict).toBe('same');
  });

  it('knows each gap once', () => {
    const keys = KNOWN_GAPS.map((k) => `${k.symbol} ${k.from}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});
