import { describe, expect, it } from 'vitest';
import type { FundamentalObservation } from '@tm/domain';
import { inCikRange, LAB_MEMBER_CIKS, memberCiks } from '../src/lab-member-ciks';
import { mergeShareRows, shareRequests, shareRows, weightedShareRows } from '../src/lab-shares';

const obs = (
  field: string,
  value: string,
  accession: string,
  availableFrom: string,
  periodEnd = '2016-03-31',
): FundamentalObservation =>
  ({
    field,
    value,
    periodEnd,
    availableFrom,
    accession,
    form: '10-Q',
  }) as FundamentalObservation;

describe('members’ share counts as filed (index outlook §5)', () => {
  it('keeps one share count a filing with its acceptance time, nothing else', () => {
    const rows = shareRows('id-1', 'AAPL', [
      obs('revenue_ttm', '1', 'a1', '2016-04-27T20:30:00Z'),
      obs('shares', '5500000000', 'a1', '2016-04-27T20:30:00Z'),
      obs('shares', '5500000000', 'a1', '2016-04-27T20:30:00Z'),
      obs('shares', '0', 'a2', '2016-07-27T20:30:00Z'),
      obs('shares', '5450000000', 'a3', '2016-10-26T20:30:00Z'),
    ]);
    expect(rows.map((r) => [r.accession, r.shares, r.availableFrom])).toEqual([
      ['a1', 5_500_000_000, '2016-04-27T20:30:00Z'],
      ['a3', 5_450_000_000, '2016-10-26T20:30:00Z'],
    ]);
    expect(rows[0]).toMatchObject({ instrumentId: 'id-1', symbol: 'AAPL', form: '10-Q' });
  });

  it('takes the newest period a filing gives, not a restated older quarter', () => {
    const rows = shareRows('id-1', 'X', [
      obs('shares', '900', 'a1', '2017-02-01T21:00:00Z', '2016-09-30'),
      obs('shares', '1000', 'a1', '2017-02-01T21:00:00Z', '2017-01-20'),
    ]);
    expect(rows.map((r) => [r.periodEnd, r.shares])).toEqual([['2017-01-20', 1000]]);
  });

  it('rejects a count more than 1.5 times off the diluted share count', () => {
    const at = '2016-04-27T20:30:00Z';
    const base = [
      obs('net_income_ttm', '1000000', 'q0', '2016-02-01T21:00:00Z', '2015-12-31'),
      obs('eps_ttm', '1', 'q0', '2016-02-01T21:00:00Z', '2015-12-31'),
    ];
    const check = (shares: string) =>
      shareRows('id', 'COP', [...base, obs('shares', shares, 'a', at)])[0];
    expect(check('1100000')).toMatchObject({ check: 'ok', impliedDiluted: 1_000_000 });
    expect(check('1000000000')).toMatchObject({ check: 'off_diluted' }); // COP: ~1,000 times
    expect(check('500000')).toMatchObject({ check: 'off_diluted' }); // WFC 2023-08: half
    // Earnings near zero say nothing about the share count.
    const flat = shareRows('id', 'Z', [
      obs('net_income_ttm', '1000', 'q0', '2016-02-01T21:00:00Z', '2015-12-31'),
      obs('eps_ttm', '0.01', 'q0', '2016-02-01T21:00:00Z', '2015-12-31'),
      obs('shares', '5', 'a', at),
    ])[0];
    expect(flat).toMatchObject({ check: 'no_check', impliedDiluted: null });
  });

  it('reads each SEC number of a member for its own days (reading 27)', () => {
    const batch = [
      { id: 'dis', symbol: 'DIS', lastTo: null },
      { id: 'dd-old', symbol: 'DD', lastTo: '2017-09-01' },
      { id: 'dd-new', symbol: 'DD', lastTo: null },
      { id: 'twx', symbol: 'TWX', lastTo: '2018-06-15' },
      { id: 'new', symbol: 'NEWCO', lastTo: null },
    ];
    const { passes, read } = shareRequests(batch);
    // A former member gets its number; one the table does not know goes by its ticker.
    expect(passes).toEqual([
      [
        { id: 'dis', symbol: 'DIS', cik: 1001039 },
        { id: 'dd-old', symbol: 'DD', cik: 30554 },
        { id: 'dd-new', symbol: 'DD', cik: 1666700 },
        { id: 'twx', symbol: 'TWX', cik: 1105705 },
        { id: 'new', symbol: 'NEWCO' },
      ],
      [{ id: 'dis', symbol: 'DIS', cik: 1744489 }],
    ]);
    // Old Disney's filings count until the hand-over day, new Disney's from the day after.
    const old = [
      obs('shares', '1500', 'old-1', '2016-05-04T20:00:00Z'),
      obs('shares', '1', 'old-late', '2019-05-08T20:00:00Z'),
    ];
    const next = [
      obs('shares', '9', 'new-early', '2019-03-01T20:00:00Z'),
      obs('shares', '1800', 'new-1', '2019-05-08T20:00:00Z'),
    ];
    const lists = read(batch[0]!, [new Map([['dis', old]]), new Map([['dis', next]])]);
    const rows = mergeShareRows(...lists.map((list) => shareRows('dis', 'DIS', list)));
    expect(rows.map((r) => [r.accession, r.shares])).toEqual([
      ['old-1', 1500],
      ['new-1', 1800],
    ]);
    // Two members share the symbol DD: each is matched by the day it left.
    expect(memberCiks('DD', '2017-09-05').map((r) => r.cik)).toEqual([30554]);
    expect(memberCiks('DD', null).map((r) => r.cik)).toEqual([1666700]);
    expect(memberCiks('JCI', null).map((r) => [r.cik, r.from, r.to])).toEqual([
      [53669, undefined, '2016-09-05'],
      [833444, '2016-09-06', undefined],
    ]);
    expect(inCikRange({ to: '2016-09-05' }, '2016-09-05T21:00:00Z')).toBe(true);
    expect(inCikRange({ from: '2016-09-06' }, '2016-09-05T21:00:00Z')).toBe(false);
    expect(new Set(LAB_MEMBER_CIKS.map((r) => r.symbol)).size).toBe(779); // with ANT and MDLN (Nasdaq-100 from 2026-12-21)
  });

  it('keeps one weighted-average count a filing, apart from the filed counts (reading 27)', () => {
    const list = [
      obs('weighted_shares', '2600', 'a1', '2016-04-27T20:30:00Z', '2016-03-31'),
      obs('shares', '2500', 'a1', '2016-04-27T20:30:00Z', '2016-04-20'),
      obs('weighted_shares', '0', 'a2', '2016-07-27T20:30:00Z', '2016-06-30'),
      obs('weighted_shares', '2580', 'a3', '2016-10-26T20:30:00Z', '2016-09-30'),
    ];
    expect(
      weightedShareRows('id-1', 'META', list).map((r) => [r.accession, r.periodEnd, r.shares]),
    ).toEqual([
      ['a1', '2016-03-31', 2600],
      ['a3', '2016-09-30', 2580],
    ]);
    expect(shareRows('id-1', 'META', list).map((r) => r.shares)).toEqual([2500]);
    // A former holding company's filings merge in the same way.
    const older = weightedShareRows('id-1', 'META', [
      obs('weighted_shares', '2700', 'a0', '2015-10-26T20:30:00Z', '2015-09-30'),
      obs('weighted_shares', '2601', 'a1', '2016-04-27T20:30:00Z', '2016-03-31'),
    ]);
    expect(
      mergeShareRows(weightedShareRows('id-1', 'META', list), older).map((r) => r.shares),
    ).toEqual([2700, 2600, 2580]);
  });
});
