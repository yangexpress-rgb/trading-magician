import { describe, expect, it } from 'vitest';
import type { FundamentalObservation } from '@tm/domain';
import { LAB_SHARE_OLD_CIKS, mergeShareRows, shareRows } from '../src/lab-shares';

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

  it('adds a former holding company’s filings, one row a filing', () => {
    const today = shareRows('id', 'DIS', [obs('shares', '1800', 'new', '2019-05-08T20:00:00Z')]);
    const former = shareRows('id', 'DIS', [
      obs('shares', '1500', 'old', '2016-05-04T20:00:00Z'),
      obs('shares', '1800', 'new', '2019-05-08T20:00:00Z'),
    ]);
    expect(mergeShareRows(today, former).map((r) => r.accession)).toEqual(['old', 'new']);
    expect(LAB_SHARE_OLD_CIKS.DIS).toBe(1001039);
  });
});
