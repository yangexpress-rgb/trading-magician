import { describe, expect, it } from 'vitest';
import {
  addCalibration,
  addEstimateGap,
  calibrationFactor,
  dailyFigures,
  estimateBase,
  etfStripRow,
  estimateFrom,
  estimateGapSummary,
  etfPrice,
  liveEstimate,
  fngStripRow,
  indexQuotesDue,
  IndexQuoteShapeError,
  parseCboeQuote,
  stripListings,
  stripRow,
  type IndexSnapshot,
} from './index-quotes';
import { findIndexListing, indexListingBySymbol, parseCboeHistory } from './indices';

/** Cboe's _SPX.json as read on 2026-12-02 at 15:15 New York (review §2). */
const SPX_FILE = {
  timestamp: '2026-12-02 20:15:38',
  data: {
    symbol: '^SPX',
    security_type: 'index',
    current_price: 7418.9902,
    price_change: 14.7902,
    price_change_percent: 0.1998,
    open: 7390.6802,
    high: 7427.3599,
    low: 7381.75,
    prev_day_close: 7404.2002,
    last_trade_time: '2026-12-02T15:00:38',
    volume: 0,
  },
};

const spx = indexListingBySymbol('SPX')!;
const ndx = indexListingBySymbol('NDX')!;

const snapshot = (over: Partial<IndexSnapshot> = {}): IndexSnapshot => ({
  quote: parseCboeQuote(SPX_FILE),
  quoteFetchedAt: '2026-12-02T20:15:40Z',
  quoteError: null,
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

describe('quotes', () => {
  it("reads Cboe's file, its time as New York", () => {
    expect(parseCboeQuote(SPX_FILE)).toEqual({
      last: 7418.9902,
      change: 14.7902,
      changePct: 0.1998,
      open: 7390.6802,
      high: 7427.3599,
      low: 7381.75,
      prevClose: 7404.2002,
      lastTradeAt: '2026-12-02T20:00:38.000Z',
    });
  });

  it('refuses a changed shape', () => {
    expect(() => parseCboeQuote({ data: { current_price: 'n/a' } })).toThrow(IndexQuoteShapeError);
    expect(() =>
      parseCboeQuote({ data: { ...SPX_FILE.data, last_trade_time: 'yesterday' } }),
    ).toThrow(IndexQuoteShapeError);
  });

  it('polls in the session and its 15-minute tail, then once at 16:20, never on a holiday', () => {
    expect(indexQuotesDue(new Date('2026-12-02T14:29:00Z'), false)).toBeNull(); // 9:29
    expect(indexQuotesDue(new Date('2026-12-02T14:30:00Z'), false)).toBe('session');
    expect(indexQuotesDue(new Date('2026-12-02T21:15:00Z'), false)).toBe('session'); // 16:15
    expect(indexQuotesDue(new Date('2026-12-02T21:17:00Z'), false)).toBeNull();
    expect(indexQuotesDue(new Date('2026-12-02T21:20:00Z'), false)).toBe('final');
    expect(indexQuotesDue(new Date('2026-12-02T21:21:00Z'), true)).toBeNull();
    expect(indexQuotesDue(new Date('2026-12-25T16:00:00Z'), false)).toBeNull();
    // Day after Thanksgiving closes at 13:00.
    expect(indexQuotesDue(new Date('2026-11-27T18:20:00Z'), false)).toBe('final');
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
  it('shows a fresh delayed quote with its time and takes today into the year', () => {
    const r = stripRow(spx, snapshot(), new Date('2026-12-02T20:15:40Z'));
    expect(r).toMatchObject({
      state: 'delayed',
      last: 7418.9902,
      at: '2026-12-02T20:00:38.000Z',
      dayLow: 7381.75,
      dayHigh: 7427.3599,
      low52: 5000,
      high52: 7427.3599,
      basis52: 'closes',
    });
  });

  it('says quotes are unavailable when the last is over 30 minutes old in the session', () => {
    const r = stripRow(spx, snapshot(), new Date('2026-12-02T20:31:00Z'));
    expect(r).toMatchObject({ state: 'unavailable', last: 7404.2, date: '2026-12-01' });
    expect(r.dayRangeNote).toBe('range needs Cboe quotes');
  });

  it('shows the last close before the first delayed quote of the day is due', () => {
    const r = stripRow(spx, snapshot({ quote: null }), new Date('2026-12-02T14:50:00Z'));
    expect(r).toMatchObject({ state: 'close', last: 7404.2, date: '2026-12-01' });
    expect(stripRow(spx, snapshot({ quote: null }), new Date('2026-12-02T15:01:00Z')).state).toBe(
      'unavailable',
    );
  });

  it("after the close, today's final quote is today's close; a stale one is not", () => {
    const final = {
      ...parseCboeQuote(SPX_FILE),
      last: 7420.1,
      lastTradeAt: '2026-12-02T21:00:00.000Z',
    };
    const r = stripRow(spx, snapshot({ quote: final }), new Date('2026-12-02T22:00:00Z'));
    expect(r).toMatchObject({ state: 'close', last: 7420.1, date: '2026-12-02' });
    const stale = stripRow(spx, snapshot(), new Date('2026-12-02T22:00:00Z'));
    expect(stale).toMatchObject({ state: 'close', last: 7404.2, date: '2026-12-01' });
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

  it('shows the estimate live in the session with the official delayed value beside it', () => {
    expect(est.value).toBeCloseTo(741.5 * (7404.2 / 740), 6);
    const r = stripRow(spx, snapshot({ estimate: est }), at);
    expect(r.state).toBe('live');
    expect(r.proxy).toBe('SPY');
    expect(r.last).toBeCloseTo(est.value, 6);
    expect(r.changePct).toBeCloseTo((741.5 / 740 - 1) * 100, 6);
    expect(r.at).toBe('2026-12-02T16:00:01.000Z');
    // Cboe's quote in the fixture is struck at 15:00 NY, after 11:00: not a quote of now.
    expect(r.official).toBeNull();
    const fresh = stripRow(spx, snapshot({ estimate: est }), new Date('2026-12-02T20:15:40Z'));
    expect(fresh.state).toBe('delayed'); // the estimate is over 2 minutes old by then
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

  it('pairs a fresh official quote with the estimate, and drops stale or after-hours ones', () => {
    const late = estimateFrom(
      base,
      { price: 742, kind: 'mid', time: '2026-12-02T20:15:30Z' },
      new Date('2026-12-02T20:15:35Z'),
    );
    const r = stripRow(spx, snapshot({ estimate: late }), new Date('2026-12-02T20:15:40Z'));
    expect(r.state).toBe('live');
    expect(r.official).toEqual({ last: 7418.9902, at: '2026-12-02T20:00:38.000Z' });
    expect([r.dayLow, r.dayHigh]).toEqual([7381.75, 7427.3599]);
    // After the close the official close is shown, not the estimate.
    expect(
      stripRow(spx, snapshot({ estimate: late }), new Date('2026-12-02T21:05:00Z')).state,
    ).not.toBe('live');
    expect(liveEstimate(late, new Date('2026-12-02T20:18:00Z'))).toBeNull(); // > 2 min old
  });

  it('keeps a day record of the gap to the official value', () => {
    let gaps = addEstimateGap(undefined, '2026-12-02', 7405, 7400);
    gaps = addEstimateGap(gaps, '2026-12-02', 7398, 7400);
    const s = estimateGapSummary(gaps)!;
    expect(s.n).toBe(2);
    expect(s.maxAbsPct).toBeCloseTo((5 / 7400) * 100, 8);
    expect(s.meanAbsPct).toBeCloseTo((3.5 / 7400) * 100, 8);
    gaps = addEstimateGap(gaps, '2026-12-03', 7500, 7500);
    expect(gaps.map((g) => g.date)).toEqual(['2026-12-02', '2026-12-03']);
  });

  it('corrects by the median official/estimate factor of today, from 3 matches on (N695)', () => {
    let cal = addCalibration(null, '2026-12-02', 1.001);
    cal = addCalibration(cal, '2026-12-02', 1.002);
    expect(calibrationFactor(cal, '2026-12-02')).toEqual({ factor: 1, n: 2 });
    cal = addCalibration(cal, '2026-12-02', 1.0015);
    cal = addCalibration(cal, '2026-12-02', 1.5); // bad data: dropped
    expect(calibrationFactor(cal, '2026-12-02')).toEqual({ factor: 1.0015, n: 3 });
    // A new day starts over.
    expect(calibrationFactor(cal, '2026-12-03')).toEqual({ factor: 1, n: 0 });
    const corrected = estimateFrom(
      base,
      { price: 741.5, kind: 'mid', time: '2026-12-02T16:00:01Z' },
      at,
      calibrationFactor(cal, '2026-12-02'),
    );
    expect(corrected.rawValue).toBeCloseTo(est.value, 8);
    expect(corrected.value).toBeCloseTo(est.value * 1.0015, 8);
    expect(corrected.correctionN).toBe(3);
  });
});
