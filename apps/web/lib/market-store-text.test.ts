import { describe, expect, it } from 'vitest';
import {
  activityText,
  differenceText,
  fiveMinuteCheckText,
  gapText,
  gapsText,
  isBehind,
  knownDifferenceTexts,
  falsePricesCheckText,
  falsePriceText,
  membersCheckText,
  memberStayText,
  knownText,
  sourceText,
  studioContact,
} from './market-store-text';

describe('Market data store words (N816)', () => {
  const now = new Date('2026-12-24T12:00:00Z');

  it('reads the Studio offline after 35 minutes without a hello', () => {
    expect(studioContact(null, now)).toBe('never');
    expect(studioContact('2026-12-24T11:30:00Z', now)).toBe('online');
    expect(studioContact('2026-12-24T11:20:00Z', now)).toBe('offline');
  });

  it('names what differs for a known reason (N865)', () => {
    const none = { stocks: 0, bars: 0, reproduced: 0, adjustedBars: 0 };
    const check = {
      checkedAt: '2026-12-26T03:20:00Z',
      daily: none,
      fiveMinute: null,
      differing: 0,
      differences: [],
      failed: null,
    };
    expect(knownDifferenceTexts(check)).toEqual([]);
    expect(
      knownDifferenceTexts({
        ...check,
        known: { ties: 1, accepted: [{ symbol: 'CCEP', day: '2017-04-06', why: 'counted twice' }] },
      }),
    ).toEqual([
      '1 bar with a price exactly between two values, which Alpaca rounded the other way',
      'CCEP on 2017-04-06: counted twice',
    ]);
    expect(
      knownDifferenceTexts({
        ...check,
        known: {
          ties: 0,
          accepted: [],
          tolerance: {
            within: 12,
            allowed: 1,
            passed: true,
            line: 'PASSES on T1',
            rule: 'T1',
            drift: 'Drift: a note',
          },
        },
      }),
    ).toEqual([
      '12 bars the same within the tolerance (a price within $0.01 or 0.1%, a volume within 1%)',
      '1 bar beyond it that the pass rule allows (no stock over five, 99.99% the same)',
      'Drift: a note',
    ]);
  });

  it('names prices Alpaca itself has wrong (N923)', () => {
    const close = { symbol: 'NFX', day: '2026-12-21', kind: 'close', off: 1.031, member: false };
    const paid = { symbol: 'TDG', day: '2025-09-02', kind: 'dividend', off: 0.0643, member: true };
    const list = { from: '2026-12-10', to: '2026-12-24', count: 1, failed: null };
    expect(falsePriceText(close as never)).toBe(
      'NFX on 2026-12-21: close off the exchange’s closing price by 3.1%',
    );
    expect(falsePriceText(paid as never)).toBe(
      'TDG on 2025-09-02: dividend taken off twice, 6.4% (index member)',
    );
    expect(falsePricesCheckText({ ...list, found: [close as never] })).toBe(
      '1 from 2026-12-10 to 2026-12-24, to be corrected by hand',
    );
    expect(falsePricesCheckText({ ...list, count: 0, found: [] })).toBe(
      'None from 2026-12-10 to 2026-12-24',
    );
  });

  it('says whether every index member has its own bars (N879)', () => {
    const stay = { symbol: 'PARA', from: '2022-02-17', to: '2025-08-07', days: 869 };
    const members = { stays: 987, differing: [stay], known: [], failed: null };
    expect(membersCheckText(members)).toBe(
      '986 of 987 stays in the S&P 500 and the Nasdaq-100 since 2016 hold the right company’s bars',
    );
    expect(membersCheckText({ ...members, failed: 'Alpaca went away' })).toBe(
      'Not finished: Alpaca went away',
    );
    expect(memberStayText(stay)).toBe(
      'PARA, a member 2022-02-17 to 2025-08-07: 869 days with another company’s bars or none',
    );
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

  it('says what the known events with no price mean (N835)', () => {
    const event = {
      symbol: 'CR',
      day: '2023-04-04',
      event: 'spin-off',
      reason: 'no usable close for the spun-off company (CXT)',
      affectsBars: true,
    };
    expect(knownText({ knownCount: 2, known: [event, { ...event, affectsBars: false }] })).toBe(
      '2 corporate-action events have no price in the store to compute an adjustment factor from. ' +
        '1 of them changes bars the store holds, so anything that reads the store’s own factors, ' +
        'such as the ML readers, is off before those dates.',
    );
    expect(knownText({ knownCount: 5, known: [{ ...event, affectsBars: false }] })).toBe(
      '5 corporate-action events have no price in the store to compute an adjustment factor from. ' +
        'None of them changes a bar the store holds. The first 1 are listed.',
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

  it('says how far a download is, and when it has gone silent (N850)', () => {
    const activity = {
      what: '1-minute bars from 2020-01-02 to 2026-12-24',
      startedAt: '2026-12-24T09:00:00Z',
      done: 46_569,
      total: 116_424,
    };
    expect(activityText(activity, '2026-12-24T11:50:00Z', now)).toEqual({
      running: true,
      text: 'Downloading 1-minute bars from 2020-01-02 to 2026-12-24: 39% done (46,569 of 116,424 parts). Back tests on the Studio run as usual when the store holds their data; one that needs more goes to Railway, and its page says so.',
    });
    const silent = activityText(activity, '2026-12-24T11:14:00Z', now);
    expect(silent.running).toBe(false);
    expect(silent.text).toContain('it may have stopped');
  });

  it('gives the nightly price check in counts, never prices (N849)', () => {
    const daily = { stocks: 200, bars: 5_560, reproduced: 5_560, adjustedBars: 40 };
    const check = {
      checkedAt: '2026-12-24T03:15:00Z',
      daily,
      fiveMinute: null,
      differing: 0,
      differences: [],
      failed: null,
    };
    expect(fiveMinuteCheckText(check)).toBe('Not compared: the store has no 1-minute history yet');
    expect(fiveMinuteCheckText({ ...check, failed: 'Alpaca went away' })).toBe('Not compared');
    expect(fiveMinuteCheckText({ ...check, fiveMinute: daily })).toBe(
      '5,560 of 5,560 bars the same, 200 stocks (40 bars changed by a split or dividend)',
    );
    expect(
      differenceText({
        symbol: 'NVDA',
        series: '5m',
        adjustment: 'split',
        bars: 1,
        first: '2026-11-19T14:30:00Z',
      }),
    ).toBe('NVDA · 5-minute bars, split-adjusted: 1 bar, the first on 2026-11-19');
    // Why, when it is known (N929).
    expect(
      differenceText({
        symbol: 'MO',
        series: '1d',
        adjustment: 'all',
        bars: 2761,
        first: '2016-01-04T05:00:00Z',
        cause: { kind: 'readjusted', event: 'dividend', day: '2026-12-28' },
      }),
    ).toBe(
      'MO · daily bars, split and dividend adjusted: 2,761 bars, the first on 2016-01-04. Alpaca re-adjusted it for a dividend on 2026-12-28; the store follows with its next update',
    );
  });
});
