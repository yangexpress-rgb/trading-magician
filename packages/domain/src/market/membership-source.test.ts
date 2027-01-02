import { describe, expect, it } from 'vitest';
import { SP500_HISTORY_SHA256, SP500_HISTORY_THROUGH } from './groups/sp500-history';
import {
  historicalOnlyProblem,
  membersDuring,
  membershipSource,
  SP500_CHANGES_CHECKED,
  SP500_PERIODS_THROUGH,
} from './membership';
import { stockGroup } from './stock-groups';

/** N1001 (ADR 0262): where members come from, historical-only runs, picks by span. */

describe('member history a run records', () => {
  it('names the imported file, its days and the hand-kept changes in range', () => {
    const inside = membershipSource('sp500', '2016-01-04', '2024-12-31');
    expect(inside).toMatchObject({
      source: 'fja05680-sp500',
      sha256: SP500_HISTORY_SHA256,
      historyFrom: '1996-01-02',
      historyThrough: SP500_HISTORY_THROUGH,
      changesChecked: SP500_CHANGES_CHECKED,
      handKeptChanges: 0,
    });
    // Changes after the import, kept by hand, count only when the run's days reach them.
    expect(membershipSource('sp500', '2026-09-01', '2026-12-31').handKeptChanges).toBeGreaterThan(
      0,
    );
  });
});

describe('historical members only', () => {
  it('passes inside the history and fails outside it', () => {
    expect(historicalOnlyProblem('sp500', '2016-01-04', '2024-12-31')).toBeUndefined();
    expect(historicalOnlyProblem('sp500', '1995-06-01', '2016-12-30')).toMatch(
      /S&P 500 member history covers 1996-01-02 to/,
    );
    const after = `${Number(SP500_PERIODS_THROUGH.slice(0, 4)) + 1}-06-30`;
    expect(historicalOnlyProblem('sp500', '2024-01-02', after)).toMatch(/this run reads/);
    expect(historicalOnlyProblem('ndx', '2002-06-03', '2010-12-31')).toMatch(/2003-01-01/);
  });
  it('fails for a group that has only today\u2019s list', () => {
    expect(historicalOnlyProblem('dji', '2016-01-04', '2024-12-31')).toMatch(
      new RegExp(`${stockGroup('dji').label} has no member history`),
    );
  });
});

describe('picked members are checked against the history, not today\u2019s list', () => {
  it('knows companies that were members then and have left since', () => {
    // SIVB left the S&P 500 in March 2023; TSLA joined in December 2020 (membership.test C1).
    expect(membersDuring('sp500', '2019-01-02', '2019-12-31').has('SIVB')).toBe(true);
    expect(membersDuring('sp500', '2024-01-02', '2024-12-31').has('SIVB')).toBe(false);
    expect(membersDuring('sp500', '2019-01-02', '2019-12-31').has('TSLA')).toBe(false);
    expect(membersDuring('sp500', '2021-01-04', '2021-12-31').has('TSLA')).toBe(true);
  });
  it('answers under the symbol a company trades under now, after a rename', () => {
    // FB became META on 2022-06-09: a 2019 pick of either is the same member.
    const y2019 = membersDuring('sp500', '2019-01-02', '2019-12-31');
    expect(y2019.has('FB')).toBe(true);
    expect(y2019.has('META')).toBe(true);
  });
});
