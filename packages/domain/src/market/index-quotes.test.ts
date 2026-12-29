import { describe, expect, it } from 'vitest';
import {
  closingEstimate,
  dailyFigures,
  estimateBase,
  etfStripRow,
  estimateFrom,
  etfPrice,
  fngStripRow,
  inPreMarket,
  stripListings,
  stripRow,
  type IndexSnapshot,
} from './index-quotes';
import { findIndexListing, indexListingBySymbol, parseCboeHistory } from './indices';

const spx = indexListingBySymbol('SPX')!;
const ndx = indexListingBySymbol('NDX')!;
const vix = indexListingBySymbol('VIX')!;

const snapshot = (over: Partial<IndexSnapshot> = {}): IndexSnapshot => ({
  daily: {
    date: '2026-12-01',
    open: 7368.47,
    high: 7404.2,
    low: 7368.47,
    close: 7404.2,
    prevClose: 7350,
    closeOnly: true,
    source: 'cboe',
  },
  week52: { low: 5000, high: 7420, from: '2025-12-02', to: '2026-12-01', basis: 'closes' },
  dailyError: null,
  ...over,
});

describe('listings (ADR 0146)', () => {
  it('finds SPX and NDX by their symbols and full names, never by "S&P 500" or "index" alone', () => {
    for (const q of ['spx', '^SPX', '.SPX', '$SPX', 'S&P 500 Index', '^GSPC'])
      expect(findIndexListing(q)?.symbol).toBe('SPX');
    for (const q of ['ndx', '^NDX', '.NDX', 'Nasdaq-100 Index', 'NASDAQ 100 INDEX'])
      expect(findIndexListing(q)?.symbol).toBe('NDX');
    for (const q of ['S&P 500', 'NASDAQ 100', 'index', 'SPY', 'QQQ', 'S&P'])
      expect(findIndexListing(q)).toBeUndefined();
    expect(findIndexListing('VIX')?.symbol).toBe('VIX');
  });

  it('keeps terms unreviewed with their owners, and the strip in SPX, NDX, VIX order', () => {
    expect(spx.terms).toMatchObject({ owner: 'S&P Dow Jones Indices', reviewed: false });
    expect(ndx.terms).toMatchObject({ owner: 'Nasdaq, Inc.', reviewed: false });
    expect(ndx.history).toBe('fred');
    expect(stripListings().map((l) => l.symbol)).toEqual(['SPX', 'NDX', 'VIX']);
  });
});

describe("Cboe's close-only S&P 500 file", () => {
  it('reads DATE,SPX with the second column as the close, flat bars', () => {
    const { days, skipped, closeOnly } = parseCboeHistory(
      'DATE,SPX\n01/02/1975,70.230000\n01/03/1975,70.710000\n12/01/2026,7404.200195\n',
    );
    expect(skipped).toBe(0);
    expect(closeOnly).toBe(true);
    expect(days.at(-1)).toEqual({
      date: '2026-12-01',
      open: '7404.200195',
      high: '7404.200195',
      low: '7404.200195',
      close: '7404.200195',
    });
  });

  it('still says an OHLC file is not close-only', () => {
    expect(parseCboeHistory('DATE,OPEN,HIGH,LOW,CLOSE\n12/01/2026,1,2,1,2\n').closeOnly).toBe(
      false,
    );
  });
});

describe('daily figures', () => {
  const days = [
    { date: '2025-12-01', open: '1', high: '1', low: '1', close: '100' },
    { date: '2025-12-02', open: '1', high: '130', low: '95', close: '110' },
    { date: '2026-11-30', open: '1', high: '125', low: '90', close: '120' },
    { date: '2026-12-01', open: '118', high: '124', low: '117', close: '121' },
  ];
  it('takes highs and lows over the year when the source has them', () => {
    const f = dailyFigures(days, false, 'cboe');
    expect(f.week52).toEqual({
      low: 90,
      high: 130,
      from: '2025-12-02',
      to: '2026-12-01',
      basis: 'high_low',
    });
    expect(f.daily).toMatchObject({ close: 121, prevClose: 120, closeOnly: false });
  });
  it('takes closes for close-only and FRED sources', () => {
    expect(dailyFigures(days, true, 'cboe').week52).toMatchObject({
      low: 110,
      high: 121,
      basis: 'closes',
    });
    expect(dailyFigures(days, false, 'fred').daily?.closeOnly).toBe(true);
  });
});

describe('strip row (review §4, §5 items 4 and 5)', () => {
  it('shows the last close with its date before the open, after the close and just after the open', () => {
    for (const at of ['2026-12-02T14:00:00Z', '2026-12-02T14:34:00Z', '2026-12-02T22:00:00Z']) {
      const r = stripRow(spx, snapshot(), new Date(at));
      expect(r).toMatchObject({ state: 'close', last: 7404.2, date: '2026-12-01' });
      expect(r.dayRangeNote).toBe('the source has closes only');
    }
  });

  it('says so in the session when an index has no estimate; the VIX never has one', () => {
    const at = new Date('2026-12-02T15:01:00Z');
    expect(stripRow(spx, snapshot(), at)).toMatchObject({ state: 'unavailable', last: 7404.2 });
    expect(stripRow(ndx, snapshot(), at).state).toBe('unavailable');
    expect(stripRow(vix, snapshot(), at)).toMatchObject({ state: 'close', date: '2026-12-01' });
  });

  it('ignores a delayed quote still stored from before the reader went (N833)', () => {
    const old = {
      ...snapshot(),
      quote: {
        last: 7418.99,
        low: 7381.75,
        high: 7427.36,
        lastTradeAt: '2026-12-02T21:00:00.000Z',
      },
    };
    const r = stripRow(spx, old, new Date('2026-12-02T22:00:00Z'));
    expect(r).toMatchObject({ state: 'close', last: 7404.2, date: '2026-12-01', dayLow: null });
  });

  it('on a holiday shows the last close with its date, never a live-looking number', () => {
    const r = stripRow(spx, snapshot(), new Date('2026-12-25T17:00:00Z'));
    expect(r).toMatchObject({ state: 'close', date: '2026-12-01', last: 7404.2 });
    expect(r.at).toBe('2026-12-01T21:00:00.000Z');
  });

  it('shows dashes with nothing stored', () => {
    expect(stripRow(ndx, null, new Date('2026-12-25T17:00:00Z'))).toMatchObject({
      last: null,
      low52: null,
      state: 'close',
    });
  });
});

describe('F&G strip row (N552)', () => {
  it('shows the latest stored score, its change and the year of stored scores, no day range', () => {
    const r = fngStripRow([
      ['2025-12-01', 10],
      ['2025-12-03', 80],
      ['2026-11-30', 30],
      ['2026-12-01', 40],
      ['2026-12-02', 50],
    ]);
    expect(r).toMatchObject({
      symbol: 'F&G',
      state: 'close',
      last: 50,
      change: 10,
      changePct: 25,
      date: '2026-12-02',
      at: '2026-12-02T23:00:00.000Z',
      dayLow: null,
      dayRangeNote: 'one score a day',
      low52: 30,
      high52: 80,
      basis52: null,
    });
  });
  it('shows dashes with nothing stored', () => {
    expect(fngStripRow([])).toMatchObject({ last: null, date: null, low52: null });
  });
});

describe('live estimates from SPY and QQQ (N687, ADR 0190)', () => {
  // Tue 2026-12-01 closes; on Wed 2026-12-02 SPY trades at 741.50.
  const spyDays = [
    { date: '2026-11-30', close: 735 },
    { date: '2026-12-01', close: 740 },
  ];
  const base = estimateBase('SPY', { date: '2026-12-01', close: 7404.2 }, spyDays, '2026-12-02')!;

  it('builds the ratio on the index close and the ETF close of the same day', () => {
    expect(base.ratio).toBeCloseTo(7404.2 / 740, 10);
    expect(base.prevClose).toBeCloseTo(7404.2, 6); // previous session = ratio day
    expect(
      estimateBase('SPY', { date: '2026-12-01', close: 7404.2 }, spyDays.slice(0, 1), '2026-12-02'),
    ).toBeNull();
    expect(estimateBase('SPY', null, spyDays, '2026-12-02')).toBeNull();
  });

  it('prices on the NBBO midpoint when the spread is tight, else the last trade', () => {
    const trade = { price: 741.6, time: '2026-12-02T16:00:00Z' };
    expect(etfPrice(trade, { bid: 741.49, ask: 741.51, time: '2026-12-02T16:00:01Z' })).toEqual({
      price: 741.5,
      kind: 'mid',
      time: '2026-12-02T16:00:01Z',
    });
    expect(etfPrice(trade, { bid: 700, ask: 760, time: '2026-12-02T16:00:01Z' })?.kind).toBe(
      'trade',
    );
    expect(etfPrice(null, null)).toBeNull();
  });

  const at = new Date('2026-12-02T16:00:05Z'); // 11:00 New York
  const est = estimateFrom(base, { price: 741.5, kind: 'mid', time: '2026-12-02T16:00:01Z' }, at);

  it('shows the estimate live in the session, and takes it into the year', () => {
    expect(est.value).toBeCloseTo(741.5 * (7404.2 / 740), 6);
    const r = stripRow(spx, snapshot({ estimate: est }), at);
    expect(r.state).toBe('live');
    expect(r.proxy).toBe('SPY');
    expect(r.last).toBeCloseTo(est.value, 6);
    expect(r.changePct).toBeCloseTo((741.5 / 740 - 1) * 100, 6);
    expect(r.at).toBe('2026-12-02T16:00:01.000Z');
    expect(r).toMatchObject({ dayLow: null, dayHigh: null, low52: 5000 });
    expect(r.high52).toBe(7420);
    // Over 2 minutes old it is not shown.
    expect(stripRow(spx, snapshot({ estimate: est }), new Date('2026-12-02T20:15:40Z')).state).toBe(
      'unavailable',
    );
    // After the close the last close is shown, not the estimate.
    expect(stripRow(spx, snapshot({ estimate: est }), new Date('2026-12-02T21:05:00Z')).state).toBe(
      'close',
    );
  });

  it('after the close shows the last estimate until the file has the day (N935)', () => {
    const last = estimateFrom(
      base,
      { price: 742.1, kind: 'mid', time: '2026-12-02T20:59:58Z' },
      new Date('2026-12-02T20:59:59Z'),
    );
    const expected = 742.1 * (7404.2 / 740);
    for (const when of ['2026-12-02T21:00:30Z', '2026-12-02T23:30:00Z', '2026-12-03T13:00:00Z']) {
      const r = stripRow(spx, snapshot({ estimate: last }), new Date(when));
      expect(r).toMatchObject({
        state: 'estimate_close',
        proxy: 'SPY',
        date: '2026-12-02',
        afterHours: false,
      });
      expect(r.last).toBeCloseTo(expected, 6);
      expect(r.changePct).toBeCloseTo((742.1 / 740 - 1) * 100, 6);
      expect(r.at).toBe('2026-12-02T20:59:58.000Z');
    }
    expect(closingEstimate(last, '2026-12-01', new Date('2026-12-02T21:30:00Z'))).toBe(last);
    // The file has Dec 2: its close is shown.
    const filed = snapshot({
      estimate: last,
      daily: { ...snapshot().daily!, date: '2026-12-02', close: 7410, prevClose: 7404.2 },
    });
    expect(stripRow(spx, filed, new Date('2026-12-02T23:30:00Z'))).toMatchObject({
      state: 'close',
      last: 7410,
    });
    // In the next session the live rules apply again.
    expect(
      stripRow(spx, snapshot({ estimate: last }), new Date('2026-12-03T15:01:00Z')).state,
    ).toBe('unavailable');
    // The VIX has no estimate.
    expect(stripRow(vix, snapshot(), new Date('2026-12-02T21:30:00Z')).state).toBe('close');
  });

  it('after the close follows the after-hours estimate until 8 PM (N935)', () => {
    const late = estimateFrom(
      base,
      { price: 743, kind: 'trade', time: '2026-12-02T22:12:30Z' },
      new Date('2026-12-02T22:12:31Z'),
    );
    const r = stripRow(spx, snapshot({ estimate: late }), new Date('2026-12-02T22:12:35Z'));
    expect(r).toMatchObject({ state: 'estimate_close', afterHours: true, date: '2026-12-02' });
    expect(r.last).toBeCloseTo(743 * (7404.2 / 740), 6);
    // Without the ETF's regular close: from the previous close.
    expect(r.changePct).toBeCloseTo((743 / 740 - 1) * 100, 6);
    // With it, from today's 4 PM close (N937).
    const reset = stripRow(
      spx,
      snapshot({ estimate: { ...late, etfDayClose: { date: '2026-12-02', close: 742.5 } } }),
      new Date('2026-12-02T22:12:35Z'),
    );
    expect(reset.changePct).toBeCloseTo((743 / 742.5 - 1) * 100, 6);
    expect(reset.change).toBeCloseTo((743 - 742.5) * (7404.2 / 740), 6);
    // Read after 8 PM: not an estimate of anything.
    const night = estimateFrom(
      base,
      { price: 743, kind: 'trade', time: '2026-12-03T01:30:00Z' },
      new Date('2026-12-03T01:30:01Z'),
    );
    expect(
      stripRow(spx, snapshot({ estimate: night }), new Date('2026-12-03T02:00:00Z')).state,
    ).toBe('close');
  });

  it('after an early close takes the estimate read before 1 PM (N935)', () => {
    const b = estimateBase(
      'SPY',
      { date: '2026-12-23', close: 7400 },
      [
        { date: '2026-12-22', close: 735 },
        { date: '2026-12-23', close: 740 },
      ],
      '2026-12-24',
    )!;
    const e = estimateFrom(
      b,
      { price: 741, kind: 'trade', time: '2026-12-24T17:59:30Z' },
      new Date('2026-12-24T17:59:31Z'),
    );
    expect(
      stripRow(spx, snapshot({ estimate: e }), new Date('2026-12-28T14:00:00Z')),
    ).toMatchObject({ state: 'estimate_close', date: '2026-12-24' });
  });

  it("gives SPY's own real-time price, change against its previous close (N700)", () => {
    const withTrade = { ...est, etfTrade: { price: 741.6, at: '2026-12-02T16:00:02.000Z' } };
    const r = etfStripRow(snapshot({ estimate: withTrade }), at)!;
    expect(r).toMatchObject({ symbol: 'SPY', state: 'live', last: 741.6, etf: true });
    expect(r.at).toBe('2026-12-02T16:00:02.000Z');
    expect(r.changePct).toBeCloseTo((741.6 / 740 - 1) * 100, 6);
    // No trade: the midpoint the estimate used.
    expect(etfStripRow(snapshot({ estimate: est }), at)?.last).toBe(741.5);
    // After the session: the last price read, no longer live.
    const later = etfStripRow(snapshot({ estimate: withTrade }), new Date('2026-12-02T23:00:00Z'))!;
    expect(later.state).toBe('close');
    expect(later.last).toBe(741.6);
    expect(etfStripRow(snapshot({}), at)).toBeNull();
    expect(etfStripRow(null, at)).toBeNull();
  });

  it('after hours measures SPY from its regular close, as the watch list does (N937)', () => {
    const post = {
      ...est,
      etfTrade: { price: 742.2, at: '2026-12-02T22:29:41.000Z' },
      etfDayClose: { date: '2026-12-02', close: 742.0 },
    };
    const r = etfStripRow(snapshot({ estimate: post }), new Date('2026-12-02T22:30:00Z'))!;
    expect(r).toMatchObject({ state: 'close', post: true, last: 742.2 });
    expect(r.change).toBeCloseTo(0.2, 6);
    expect(r.changePct).toBeCloseTo((742.2 / 742 - 1) * 100, 6);
    // Without that day's bar: the change from the previous close, as before.
    const old = { ...post, etfDayClose: { date: '2026-12-01', close: 740 } };
    const o = etfStripRow(snapshot({ estimate: old }), new Date('2026-12-02T22:30:00Z'))!;
    expect(o.post).toBeUndefined();
    expect(o.changePct).toBeCloseTo((742.2 / 740 - 1) * 100, 6);
  });

  it('before the open shows the pre-market trade, from the last regular close (N942)', () => {
    const post = {
      ...est,
      etfTrade: { price: 742.2, at: '2026-12-03T00:59:41.000Z' },
      etfDayClose: { date: '2026-12-02', close: 742.0 },
    };
    const preMarket = {
      etf: 'SPY',
      price: 744.1,
      at: '2026-12-03T14:09:10.000Z',
      prevClose: 742.0,
      fetchedAt: '2026-12-03T14:09:12.000Z',
    };
    const morning = new Date('2026-12-03T14:09:20Z'); // 9:09 New York
    // Without a pre-market read: last night's 7:59 PM price, as before.
    expect(etfStripRow(snapshot({ estimate: post }), morning)).toMatchObject({
      post: true,
      last: 742.2,
    });
    const r = etfStripRow(snapshot({ estimate: post, preMarket }), morning)!;
    expect(r).toMatchObject({ symbol: 'SPY', state: 'close', pre: true, last: 744.1 });
    expect(r.post).toBeUndefined();
    expect(r.change).toBeCloseTo(2.1, 6);
    expect(r.changePct).toBeCloseTo((744.1 / 742 - 1) * 100, 6);
    // No close for the last session: the price without a change.
    const bare = etfStripRow(
      snapshot({ estimate: post, preMarket: { ...preMarket, prevClose: null } }),
      morning,
    )!;
    expect(bare).toMatchObject({ pre: true, change: null, changePct: null });
    // A newer price from the estimate wins (the session has started).
    const live = {
      ...est,
      etfTrade: { price: 745, at: '2026-12-03T14:31:00.000Z' },
      fetchedAt: '2026-12-03T14:31:01.000Z',
      etfAt: '2026-12-03T14:31:00.000Z',
    };
    const open = etfStripRow(
      snapshot({ estimate: live, preMarket }),
      new Date('2026-12-03T14:31:05Z'),
    )!;
    expect(open.pre).toBeUndefined();
    expect(open.last).toBe(745);
    // Yesterday morning's read is not shown today.
    expect(
      etfStripRow(snapshot({ estimate: post, preMarket }), new Date('2026-12-04T09:30:00Z'))!.pre,
    ).toBeUndefined();
    // Only the pre-market read: still a row.
    expect(etfStripRow(snapshot({ preMarket }), morning)).toMatchObject({ pre: true });
  });

  it('knows the pre-market: 4:00 to the open on a trading day (N942)', () => {
    expect(inPreMarket(new Date('2026-12-03T08:59:59Z'))).toBe(false);
    expect(inPreMarket(new Date('2026-12-03T09:00:00Z'))).toBe(true);
    expect(inPreMarket(new Date('2026-12-03T14:29:59Z'))).toBe(true);
    expect(inPreMarket(new Date('2026-12-03T14:30:00Z'))).toBe(false);
    expect(inPreMarket(new Date('2026-12-05T14:00:00Z'))).toBe(false); // Saturday
  });
});
