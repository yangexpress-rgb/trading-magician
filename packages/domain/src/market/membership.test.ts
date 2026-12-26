import { describe, expect, it } from 'vitest';
import { SP500_HISTORY_PERIODS, SP500_HISTORY_THROUGH } from './groups/sp500-history';
import {
  applyIndexChanges,
  currentSymbolFor,
  groupMembersAsOf,
  isPointInTimeGroup,
  NDX_CHANGES_AFTER_IMPORT,
  NDX_PERIODS,
  NDX_PERIODS_THROUGH,
  membersOn,
  SP500_CHANGES_AFTER_IMPORT,
  SP500_PERIODS,
  SP500_HISTORY_DOUBLES,
  SP500_HISTORY_MISSING,
  SP500_HISTORY_SPLITS,
  quarterlyRebalanceAfter,
  sp500ChangesDue,
  SP500_PERIODS_THROUGH,
  REUSED_SYMBOLS,
  SYMBOL_RENAMES,
  spanCovers,
  spanOverlaps,
} from './membership';
import { isFormerCompany, priceSourceOf } from './price-sources';
import { stockGroup, stockGroupSymbols } from './stock-groups';

const isMember = (symbol: string, date: string) => membersOn(SP500_PERIODS, date).includes(symbol);

describe('point-in-time S&P 500 membership (N324)', () => {
  it('C1: TSLA joined in December 2020, SIVB left in March 2023', () => {
    expect(isMember('TSLA', '2020-06-01')).toBe(false);
    expect(isMember('TSLA', '2021-06-01')).toBe(true);
    expect(isMember('SIVB', '2023-01-03')).toBe(true);
    expect(isMember('SIVB', '2023-06-01')).toBe(false);
  });

  it('ML spec §12.3: a removed member is there for its member dates and gone afterwards (CELG, 2019-11-21)', () => {
    expect(isMember('CELG', '2016-01-04')).toBe(true);
    expect(isMember('CELG', '2019-11-20')).toBe(true);
    expect(isMember('CELG', '2019-11-21')).toBe(false);
    expect(isMember('CELG', '2020-06-01')).toBe(false);
  });

  it('N761: changes after the import end and start periods (WBD out, TWLO in on 2026-10-06)', () => {
    expect(isMember('WBD', '2026-10-05')).toBe(true);
    expect(isMember('WBD', '2026-10-06')).toBe(false);
    expect(isMember('TWLO', '2026-10-05')).toBe(false);
    expect(isMember('TWLO', '2026-10-06')).toBe(true);
    expect(isMember('PSKY', '2026-10-06')).toBe(false);
    expect(isMember('SKYD', '2026-10-06')).toBe(true);
    // Today's list (SP500_AS_OF) agrees with the periods on that day.
    const asOf = stockGroup('sp500').asOf;
    expect(new Set(membersOn(SP500_PERIODS, asOf))).toEqual(new Set(stockGroupSymbols('sp500')));
    expect(SP500_PERIODS_THROUGH >= SP500_HISTORY_THROUGH).toBe(true);
  });

  it('N761: a change that does not fit the periods throws', () => {
    const base = [{ symbol: 'AAA', from: '2020-01-02', to: null }];
    expect(() =>
      applyIndexChanges(base, [{ on: '2021-01-04', remove: 'BBB' }], '2020-12-31'),
    ).toThrow();
    expect(() =>
      applyIndexChanges(base, [{ on: '2021-01-04', add: 'AAA' }], '2020-12-31'),
    ).toThrow();
    expect(applyIndexChanges(base, [{ on: '2019-01-04', remove: 'AAA' }], '2020-12-31')).toEqual(
      base,
    );
  });

  it('C2: about 500 members on 2019-06-03, and not today’s list', () => {
    const then = membersOn(SP500_PERIODS, '2019-06-03');
    expect(then.length).toBeGreaterThanOrEqual(490);
    expect(then.length).toBeLessThanOrEqual(510);
    const today = new Set(stockGroupSymbols('sp500'));
    expect(then.filter((s) => !today.has(s)).length).toBeGreaterThan(50);
  });

  it('periods of one symbol never overlap, and run forward', () => {
    const bySymbol = new Map<string, (typeof SP500_PERIODS)[number][]>();
    for (const p of SP500_PERIODS) bySymbol.set(p.symbol, [...(bySymbol.get(p.symbol) ?? []), p]);
    for (const list of bySymbol.values()) {
      list.sort((a, b) => a.from.localeCompare(b.from));
      for (let i = 0; i < list.length; i++) {
        const p = list[i]!;
        if (p.to !== null) expect(p.to > p.from).toBe(true);
        const next = list[i + 1];
        if (next) expect(p.to !== null && p.to <= next.from).toBe(true);
      }
    }
    const added = SP500_CHANGES_AFTER_IMPORT.filter(
      (c) => c.add && c.on > SP500_HISTORY_THROUGH,
    ).length;
    expect(SP500_PERIODS.length).toBe(
      SP500_HISTORY_PERIODS.length +
        added +
        SP500_HISTORY_SPLITS.length +
        SP500_HISTORY_MISSING.length -
        SP500_HISTORY_DOUBLES.filter((d) => d.now === null).length,
    );
  });

  it('every rename is a same-day swap in one of the files', () => {
    for (const r of SYMBOL_RENAMES)
      expect(
        [SP500_PERIODS, NDX_PERIODS].some(
          (periods) =>
            periods.some((p) => p.symbol === r.from && p.to === r.on) &&
            periods.some((p) => p.symbol === r.to && p.from === r.on),
        ),
        `${r.from} to ${r.to}`,
      ).toBe(true);
  });

  it('a renamed company resolves to one symbol: FB and META, FISV and FI and FISV', () => {
    const of = (symbol: string, date: string) =>
      currentSymbolFor(SP500_PERIODS.find((p) => p.symbol === symbol && spanCovers(p, date))!);
    expect(of('FB', '2020-01-02')).toBe('META');
    expect(of('META', '2023-01-03')).toBe('META');
    expect(of('FISV', '2020-01-02')).toBe('FISV');
    expect(of('FI', '2024-01-02')).toBe('FISV');
    expect(of('SYMC', '2018-01-02')).toBe('GEN');
    expect(of('HCP', '2018-01-02')).toBe('DOC');
    expect(of('SIVB', '2023-01-03')).toBe('SIVB');
  });

  it('IR before 2020-03-03 is Ingersoll-Rand plc (today TT); IR after is Gardner Denver', () => {
    const of = (symbol: string, date: string) =>
      currentSymbolFor(SP500_PERIODS.find((p) => p.symbol === symbol && spanCovers(p, date))!);
    expect(of('IR', '2016-01-04')).toBe('TT');
    expect(of('IR', '2020-03-02')).toBe('TT');
    expect(of('IR', '2020-03-03')).toBe('IR');
    expect(of('TT', '2020-03-03')).toBe('TT');
    // One company, one member: no day with both IR-as-Trane and TT.
    for (const d of ['2016-01-04', '2020-03-02', '2020-03-03', '2024-01-02'])
      expect(
        SP500_PERIODS.filter((p) => spanCovers(p, d) && currentSymbolFor(p) === 'TT').length,
        d,
      ).toBe(1);
  });

  it('a symbol another company used before stays apart', () => {
    const oldDd = SP500_PERIODS.find((p) => p.symbol === 'DD' && p.to === '2017-09-01')!;
    expect(currentSymbolFor(oldDd)).toBe('DD.2017');
    const newDd = SP500_PERIODS.find((p) => p.symbol === 'DD' && p.from === '2019-06-03')!;
    expect(currentSymbolFor(newDd)).toBe('DD');
  });

  it('N880: a former company whose ticker is another’s now has its own symbol', () => {
    const of = (symbol: string, date: string) =>
      currentSymbolFor(SP500_PERIODS.find((p) => p.symbol === symbol && spanCovers(p, date))!);
    expect(of('DOW', '2016-01-04')).toBe('DOW.2017');
    expect(of('DOW', '2019-04-02')).toBe('DOW');
    // CBS, ViacomCBS and Paramount Global are one company; PARA has another one now.
    expect(of('CBS', '2016-01-04')).toBe('PARA.2025');
    expect(of('VIAC', '2020-01-02')).toBe('PARA.2025');
    expect(of('PARA', '2023-01-03')).toBe('PARA.2025');
    expect(of('SNDK', '2016-01-04')).toBe('SNDK.2016');
    expect(of('SNDK', '2025-11-28')).toBe('SNDK');
    expect(of('STI', '2019-01-02')).toBe('STI.2019');
    expect(of('TE', '2016-01-04')).toBe('TE.2016');
    // Every such symbol says where its bars come from.
    for (const r of REUSED_SYMBOLS) {
      expect(isFormerCompany(r.as), r.as).toBe(true);
      expect(priceSourceOf(r.as)?.segments[0]?.ticker, r.as).toBe(r.symbol);
    }
  });

  it('N880: no company is a member twice on one day', () => {
    for (const periods of [SP500_PERIODS, NDX_PERIODS])
      for (const day of ['2016-01-04', '2017-06-01', '2018-09-18', '2018-09-19', '2020-03-02']) {
        const now = periods.filter((p) => spanCovers(p, day)).map(currentSymbolFor);
        expect(
          now.filter((s, i) => now.indexOf(s) !== i),
          day,
        ).toEqual([]);
      }
    const on = (day: string) =>
      SP500_PERIODS.filter((p) => spanCovers(p, day)).map(currentSymbolFor);
    expect(on('2016-01-04')).toContain('CCE');
    expect(on('2016-01-04')).not.toContain('CCEP');
    expect(on('2016-01-04')).toContain('CPRI');
    expect(on('2016-01-04')).toEqual(expect.arrayContaining(['YHOO', 'TNL']));
    expect(on('2026-04-01')).toContain('ECHO');
    // The Chubb Corporation and ACE, which took over its name and ticker.
    expect(on('2016-01-14')).toEqual(expect.arrayContaining(['CB', 'CB.2016']));
    expect(on('2016-01-15')).toContain('CB');
    expect(on('2016-01-15')).not.toContain('CB.2016');
    expect(priceSourceOf('CB.2016')).toMatchObject({ last: '2016-01-14' });
  });

  it('spans overlap a range when any day falls in it', () => {
    const s = { from: '2020-12-21', to: '2021-03-01' };
    expect(spanOverlaps(s, '2021-01-01', '2021-12-31')).toBe(true);
    expect(spanOverlaps(s, '2021-03-01', '2021-12-31')).toBe(false);
    expect(spanOverlaps({ from: '2020-12-21', to: null }, '2030-01-01', '2030-02-01')).toBe(true);
  });
});

describe('members as of (O207)', () => {
  it('names the imported history for a point-in-time group and the list date otherwise', () => {
    expect(groupMembersAsOf('sp500')).toEqual({ asOf: SP500_PERIODS_THROUGH, pointInTime: true });
    expect(groupMembersAsOf('ndx')).toEqual({ asOf: NDX_PERIODS_THROUGH, pointInTime: true });
    expect(groupMembersAsOf('dji')).toEqual({ asOf: stockGroup('dji').asOf, pointInTime: false });
  });
});

describe('point-in-time Nasdaq-100 membership (N765)', () => {
  const inNdx = (symbol: string, date: string) => membersOn(NDX_PERIODS, date).includes(symbol);

  it('back tests read it as of each day; paper and live keep today’s list', () => {
    expect(isPointInTimeGroup('ndx')).toBe(true);
    expect(isPointInTimeGroup('dji')).toBe(false);
  });

  it('a name removed between 2016 and 2024 is a member on its dates and not after (BIDU, JD)', () => {
    // Neither was ever in the S&P 500, so only the Nasdaq-100's own history has them.
    expect(SP500_PERIODS.some((p) => p.symbol === 'BIDU' || p.symbol === 'JD')).toBe(false);
    expect(inNdx('BIDU', '2016-01-04')).toBe(true);
    expect(inNdx('BIDU', '2022-12-16')).toBe(true);
    expect(inNdx('BIDU', '2022-12-19')).toBe(false);
    expect(inNdx('JD', '2023-12-15')).toBe(true);
    expect(inNdx('JD', '2023-12-18')).toBe(false);
  });

  it('agrees with today’s list on its date, with about 100 members each year', () => {
    const asOf = stockGroup('ndx').asOf;
    expect(new Set(membersOn(NDX_PERIODS, asOf))).toEqual(new Set(stockGroupSymbols('ndx')));
    for (const day of ['2016-01-04', '2019-06-03', '2022-06-01', '2025-06-02']) {
      const n = membersOn(NDX_PERIODS, day).length;
      expect(n, day).toBeGreaterThanOrEqual(100);
      expect(n, day).toBeLessThanOrEqual(110);
    }
  });

  it('the annual reconstitution after the import takes effect on 2026-12-21 (five in, five out)', () => {
    const before = membersOn(NDX_PERIODS, '2026-12-18');
    const after = membersOn(NDX_PERIODS, '2026-12-21');
    for (const symbol of ['ALNY', 'CRWV', 'DXCM', 'MCHP', 'ODFL']) {
      expect(before, symbol).toContain(symbol);
      expect(after, symbol).not.toContain(symbol);
    }
    for (const symbol of ['ANT', 'GM', 'HLT', 'KMB', 'MDLN']) {
      expect(before, symbol).not.toContain(symbol);
      expect(after, symbol).toContain(symbol);
    }
    expect(after.length).toBe(before.length);
    expect(NDX_CHANGES_AFTER_IMPORT.every((c) => c.on > '2026-11-17')).toBe(true);
  });
});

describe('hand-kept S&P 500 changes: rebalance reminder', () => {
  it('quarterly rebalances take effect the Monday after the third Friday', () => {
    expect(quarterlyRebalanceAfter('2026-12-17')).toBe('2026-12-21');
    expect(quarterlyRebalanceAfter('2026-12-21')).toBe('2027-03-22');
    expect(quarterlyRebalanceAfter('2026-08-18')).toBe('2026-09-21');
  });

  it('is due once the next rebalance after the last check and change has passed', () => {
    const { next } = sp500ChangesDue('2026-12-18');
    expect(next > '2026-12-21').toBe(true);
    expect(sp500ChangesDue('2026-12-18').due).toBe(false);
    expect(sp500ChangesDue(next).due).toBe(true);
  });
});
