import { describe, expect, it } from 'vitest';
import { LAB_SYMBOL_BARS_MAX } from '@tm/db';
import {
  LAB_PRICE_SOURCES,
  chunkedSymbolBars,
  stitchSegments,
  tickersOf,
  type AlpacaBar,
} from '../src/lab-former';

const bar = (day: string, c: number, v = 100): AlpacaBar => ({
  t: `${day}T05:00:00Z`,
  o: c,
  h: c,
  l: c,
  c,
  v,
});

describe('price sources: members kept under other tickers (2016 gap)', () => {
  it('reads each stretch from its ticker and nothing past the joins', () => {
    const rows = stitchSegments([{ ticker: 'OLD', until: '2017-06-19' }, { ticker: 'NEW' }], {
      bars: {
        OLD: [bar('2017-06-15', 10), bar('2017-06-16', 11), bar('2017-06-19', 99)],
        NEW: [bar('2017-06-16', 77), bar('2017-06-19', 12)],
      },
      raw: {},
      adjusted: false,
    });
    expect(rows.map((r) => [r.t.slice(0, 10), r.c])).toEqual([
      ['2017-06-15', 10],
      ['2017-06-16', 11],
      ['2017-06-19', 12],
    ]);
  });

  it('continue: the later ticker’s adjustments carry back onto the earlier one', () => {
    // NEW's adjusted prices are half its raw (a later 2:1 split); OLD's are its raw.
    const rows = stitchSegments([{ ticker: 'OLD', until: '2017-06-19' }, { ticker: 'NEW' }], {
      bars: { OLD: [bar('2017-06-16', 40)], NEW: [bar('2017-06-19', 21)] },
      raw: { OLD: [bar('2017-06-16', 40)], NEW: [bar('2017-06-19', 42)] },
      adjusted: true,
    });
    expect(rows.map((r) => r.c)).toEqual([20, 21]);
  });

  it('dividend: a cash payment on the join day lowers the earlier prices', () => {
    const rows = stitchSegments(
      [{ ticker: 'BHI', until: '2017-07-05', join: { dividend: 17.5 } }, { ticker: 'BKR' }],
      {
        bars: { BHI: [bar('2017-07-03', 54)], BKR: [bar('2017-07-05', 37)] },
        raw: { BHI: [bar('2017-07-03', 54)], BKR: [bar('2017-07-05', 37)] },
        adjusted: true,
      },
    );
    expect(rows[0]?.c).toBeCloseTo(54 - 17.5, 9);
  });

  it('flat: a share distribution the feed doesn’t adjust reads flat on the join day', () => {
    const rows = stitchSegments(
      [{ ticker: 'UA', until: '2016-04-08', join: 'flat' }, { ticker: 'UAA' }],
      {
        bars: {
          UA: [bar('2016-04-06', 80, 100), bar('2016-04-07', 88, 100)],
          UAA: [bar('2016-04-08', 44)],
        },
        raw: { UA: [bar('2016-04-07', 88)], UAA: [bar('2016-04-08', 44)] },
        adjusted: true,
      },
    );
    expect(rows.map((r) => r.c)).toEqual([40, 44, 44]);
    expect(rows[0]?.v).toBe(200);
    // Raw bars stay as traded.
    const raw = stitchSegments(
      [{ ticker: 'UA', until: '2016-04-08', join: 'flat' }, { ticker: 'UAA' }],
      {
        bars: { UA: [bar('2016-04-07', 88)], UAA: [bar('2016-04-08', 44)] },
        raw: {},
        adjusted: false,
      },
    );
    expect(raw.map((r) => r.c)).toEqual([88, 44]);
  });

  it('the hand-kept list: ordered stretches, one entry per member', () => {
    expect(new Set(LAB_PRICE_SOURCES.map((p) => p.symbol)).size).toBe(LAB_PRICE_SOURCES.length);
    for (const p of LAB_PRICE_SOURCES) {
      const untils = p.segments.slice(0, -1).map((s) => s.until);
      expect(untils.every(Boolean), p.symbol).toBe(true);
      expect([...untils].sort(), p.symbol).toEqual(untils);
      expect(p.segments.at(-1)?.until, p.symbol).toBeUndefined();
    }
    expect(tickersOf('AABA')).toEqual(['YHOO', 'AABA']);
    expect(tickersOf('MSFT')).toEqual(['MSFT']);
    expect(tickersOf('CDAY')).toEqual(['CDAY', 'DAY']);
    expect(tickersOf('COG')).toEqual(['COG', 'CTRA']);
  });
});

describe('bar requests stay within the fetch limit', () => {
  it('ten members with four two-ticker sources ask in chunks and merge', async () => {
    const stitched = LAB_PRICE_SOURCES.slice(0, 4).map((p) => p.symbol);
    const members = [...stitched, 'AAA', 'BBB', 'CCC', 'DDD', 'EEE', 'FFF'];
    const tickers = [...new Set(members.flatMap(tickersOf))];
    expect(tickers.length).toBeGreaterThan(LAB_SYMBOL_BARS_MAX);
    const asked: string[][] = [];
    const fetch = chunkedSymbolBars(async ({ symbols }) => {
      if (symbols.length > LAB_SYMBOL_BARS_MAX) throw new Error('malformed');
      asked.push(symbols);
      return Object.fromEntries(symbols.map((s) => [s, `[${JSON.stringify({ s })}]`]));
    });
    const answer = await fetch({
      symbols: tickers,
      start: '2016-01-04',
      end: '2016-02-01',
      adjustment: 'raw',
    });
    expect(asked.every((a) => a.length <= LAB_SYMBOL_BARS_MAX)).toBe(true);
    expect(asked.flat()).toEqual(tickers);
    expect(Object.keys(answer).sort()).toEqual([...tickers].sort());
  });
});
