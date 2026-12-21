import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  fetchIndexQuoteCloses,
  fetchIndexSeries,
  fredApiCsv,
  fredApiUrl,
  indexSeriesMissing,
  indexSeriesRows,
  indexSeriesStatus,
  indexSeriesUrl,
  LAB_INDEX_SERIES,
  PublisherStatusError,
  quoteClose,
  type IndexQuoteRead,
} from '../src/lab-index';
import { startLocalStore, type LocalStore } from '../src/store';
import { freePort } from './free-port';

/**
 * The index outlook's daily series (spec §3, §5): the publishers' files as
 * dated values, kept with the time this computer first saw each day.
 */

const series = (key: string) => LAB_INDEX_SERIES.find((s) => s.series === key)!;

describe('index series files', () => {
  it("reads Cboe's close-only S&P 500 file and its candle files, and FRED's spreads below zero", () => {
    expect(
      indexSeriesRows(series('spx'), 'DATE,SPX\n12/16/2026,6800.25\n12/17/2026,6855.5\n').rows,
    ).toEqual([
      { day: '2026-12-16', value: 6800.25 },
      { day: '2026-12-17', value: 6855.5 },
    ]);
    expect(
      indexSeriesRows(series('vix'), 'DATE,OPEN,HIGH,LOW,CLOSE\n12/17/2026,22.1,23.0,20.0,20.38\n')
        .rows,
    ).toEqual([{ day: '2026-12-17', value: 20.38 }]);
    expect(
      indexSeriesRows(series('t10y2y'), 'observation_date,T10Y2Y\n2023-07-03,-1.08\n2023-07-04,.\n')
        .rows,
    ).toEqual([{ day: '2023-07-03', value: -1.08 }]);
  });

  it('asks Cboe and FRED for the files', () => {
    expect(indexSeriesUrl(series('spx'))).toBe(
      'https://cdn.cboe.com/api/global/us_indices/daily_prices/SPX_History.csv',
    );
    expect(indexSeriesUrl(series('ndx'))).toBe(
      'https://fred.stlouisfed.org/graph/fredgraph.csv?id=NASDAQ100',
    );
  });
});

// 2026-12-17: the close is 16:00 New York, 21:00 UTC.
const quote = (over: Partial<IndexQuoteRead> = {}): IndexQuoteRead => ({
  symbol: 'SPX',
  last: 6855.5,
  prevClose: 6800.25,
  lastTradeAt: '2026-12-17T21:00:03.000Z',
  error: null,
  ...over,
});

describe("a quote as the session's close (reading 29)", () => {
  it('counts from 31 minutes after the close, when its value was struck at the close', () => {
    expect(quoteClose(quote(), '2026-12-17T21:31:00.000Z')).toEqual({
      day: '2026-12-17',
      value: 6855.5,
    });
    // The VIX trades to 16:15: its last value is struck then.
    expect(
      quoteClose(
        quote({ symbol: 'VIX', last: 20.38, lastTradeAt: '2026-12-17T21:15:00.000Z' }),
        '2026-12-17T21:40:00.000Z',
      ),
    ).toEqual({ day: '2026-12-17', value: 20.38 });
  });

  it('is not taken when read too early, too late, on a day without a session, or struck at another time', () => {
    const reason = (q: IndexQuoteRead, at: string) =>
      (quoteClose(q, at) as { reason: string }).reason;
    expect(reason(quote(), '2026-12-17T21:20:00.000Z')).toMatch(/too early/);
    expect(reason(quote(), '2026-12-18T01:30:00.000Z')).toMatch(/too late/);
    expect(reason(quote(), '2026-12-19T21:31:00.000Z')).toMatch(/not a trading day/);
    // A value from mid-session (a feed that stopped), and the VIX's evening session.
    expect(
      reason(quote({ lastTradeAt: '2026-12-17T19:30:00.000Z' }), '2026-12-17T21:31:00.000Z'),
    ).toMatch(/not at the close/);
    expect(
      reason(
        quote({ symbol: 'VIX', lastTradeAt: '2026-12-17T22:20:00.000Z' }),
        '2026-12-17T22:40:00.000Z',
      ),
    ).toMatch(/not at the close/);
    expect(
      reason(
        quote({ last: null, lastTradeAt: null, error: 'Cboe refused the request' }),
        '2026-12-17T21:31:00.000Z',
      ),
    ).toBe('Cboe refused the request');
  });
});

const isRoot = process.getuid?.() === 0;
const port = await freePort();
let dir: string;
let store: LocalStore;

describe.skipIf(isRoot)('index series on the host', () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tm-index-'));
    await chmod(dir, 0o700);
    store = await startLocalStore({ home: join(dir, 'home'), port, password: 'test-password' });
  }, 120_000);
  afterAll(async () => {
    await store?.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it('stores new days once, keeps the first value of a day the publisher later changes, and survives a failing publisher', async () => {
    const files: Record<string, string> = {
      SPX: 'DATE,SPX\n12/16/2026,6800.25\n',
      NASDAQ100: 'observation_date,NASDAQ100\n2026-12-16,25000.5\n',
    };
    const fetchText = async (url: string) => {
      const hit = Object.entries(files).find(([id]) => url.includes(id));
      if (!hit) throw new Error('the publisher is down');
      return hit[1];
    };
    const only = ['spx', 'ndx', 'vix'];
    const first = await fetchIndexSeries(store.sql, { only, fetchText });
    expect(first.map((r) => [r.series, r.added, r.changed, r.last, r.error ?? null])).toEqual([
      ['spx', 1, 0, '2026-12-16', null],
      ['ndx', 1, 0, '2026-12-16', null],
      ['vix', 0, 0, null, 'the publisher is down'],
    ]);

    files.SPX = 'DATE,SPX\n12/16/2026,6800.75\n12/17/2026,6855.5\n';
    const lines: string[] = [];
    const second = await fetchIndexSeries(store.sql, {
      only,
      fetchText,
      log: (l) => lines.push(l),
    });
    expect(second[0]).toMatchObject({ series: 'spx', added: 1, changed: 1, last: '2026-12-17' });
    expect(second[1]).toMatchObject({ series: 'ndx', added: 0, changed: 0 });
    expect(lines).toEqual(["spx 2026-12-16: 6800.25 is now 6800.75 in the publisher's file"]);
    const rows = await store.sql<
      { day: string; value: number; first_value: number; changed: boolean }[]
    >`
      select day::text, value, first_value, changed_at is not null as changed
        from lab.index_series where series = 'spx' order by day`;
    expect(rows.map((r) => ({ ...r }))).toEqual([
      { day: '2026-12-16', value: 6800.75, first_value: 6800.25, changed: true },
      { day: '2026-12-17', value: 6855.5, first_value: 6855.5, changed: false },
    ]);
    const status = await indexSeriesStatus(store.sql);
    expect(status.map((s) => [s.series, s.first, s.last, s.days])).toEqual([
      ['ndx', '2026-12-16', '2026-12-16', 1],
      ['spx', '2026-12-16', '2026-12-17', 2],
    ]);
  });
  it('reads FRED files a few seconds apart and tries a 403 once more, logging each refusal', async () => {
    const calls: Record<string, number> = {};
    const fetchText = async (url: string) => {
      const id = url.includes('NASDAQ100') ? 'NASDAQ100' : url.includes('BAA10Y') ? 'BAA10Y' : '';
      calls[id] = (calls[id] ?? 0) + 1;
      // NASDAQ100 refused once, then answered; BAA10Y refused both times.
      if (id === 'BAA10Y' || calls[id] === 1)
        throw new PublisherStatusError('fred.stlouisfed.org', 403);
      return 'observation_date,NASDAQ100\n2026-12-15,24900.5\n';
    };
    const slept: number[] = [];
    const lines: string[] = [];
    const results = await fetchIndexSeries(store.sql, {
      only: ['ndx', 'baa10y'],
      fetchText,
      log: (l) => lines.push(l),
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    expect(calls).toEqual({ NASDAQ100: 2, BAA10Y: 2 });
    // The retry pause, the spacing before the next FRED file, its retry pause.
    expect(slept).toEqual([15_000, 3_000, 15_000]);
    expect(results.map((r) => [r.series, r.error ?? null])).toEqual([
      ['ndx', null],
      ['baa10y', 'fred.stlouisfed.org answered 403'],
    ]);
    expect(lines.filter((l) => l.startsWith('FRED refused'))).toHaveLength(3);
    expect(lines[0]).toMatch(
      /^FRED refused NASDAQ100 \(ndx\) at 20\d\d-.*with 403; trying once more in 15 s$/,
    );
    expect(lines.at(-1)).toMatch(/^FRED refused BAA10Y \(baa10y\) again at .* with 403$/);
  });
  it('reads the FRED series from the official service with a key: the same rows as the download', async () => {
    const KEY = 'k'.repeat(32); // a made-up key of the right shape
    // A sample of days as FRED's CSV download gives them and as its official service does
    // (a holiday's "." in both; values below zero kept).
    const csv =
      'observation_date,T10Y2Y\n2026-12-10,0.52\n2026-12-11,.\n2026-12-14,-0.03\n2026-12-15,0.55\n';
    const json = JSON.stringify({
      observations: [
        {
          realtime_start: '2026-12-19',
          realtime_end: '2026-12-19',
          date: '2026-12-10',
          value: '0.52',
        },
        {
          realtime_start: '2026-12-19',
          realtime_end: '2026-12-19',
          date: '2026-12-11',
          value: '.',
        },
        {
          realtime_start: '2026-12-19',
          realtime_end: '2026-12-19',
          date: '2026-12-14',
          value: '-0.03',
        },
        {
          realtime_start: '2026-12-19',
          realtime_end: '2026-12-19',
          date: '2026-12-15',
          value: '0.55',
        },
      ],
    });
    expect(indexSeriesRows(series('t10y2y'), fredApiCsv('T10Y2Y', json))).toEqual(
      indexSeriesRows(series('t10y2y'), csv),
    );
    const stored = async () =>
      (
        await store.sql<{ day: string; value: number; first_value: number; changed: boolean }[]>`
          select day::text, value, first_value, changed_at is not null as changed
            from lab.index_series where series = 't10y2y' order by day`
      ).map((r) => ({ ...r }));
    const urls: string[] = [];
    await fetchIndexSeries(store.sql, {
      only: ['t10y2y'],
      fetchText: async (url) => (urls.push(url), csv),
    });
    const viaDownload = await stored();
    await store.sql`delete from lab.index_series where series = 't10y2y'`;
    await fetchIndexSeries(store.sql, {
      only: ['t10y2y'],
      fredKey: KEY,
      fetchText: async (url) => (urls.push(url), json),
    });
    expect(await stored()).toEqual(viaDownload);
    expect(viaDownload).toHaveLength(3);
    expect(urls[0]).toContain('fred.stlouisfed.org/graph/fredgraph.csv');
    expect(urls[1]).toBe(fredApiUrl('T10Y2Y', KEY));
    expect(urls[1]).toMatch(/^https:\/\/api\.stlouisfed\.org\/fred\/series\/observations\?/);
  });

  it('never prints the FRED key: errors and log lines name the host only', async () => {
    const KEY = 'q'.repeat(32); // a made-up key of the right shape
    const lines: string[] = [];
    let calls = 0;
    const results = await fetchIndexSeries(store.sql, {
      only: ['spx', 'vxn_fred', 'baa10y'],
      fredKey: KEY,
      log: (l) => lines.push(l),
      sleep: async () => {},
      fetchText: async (url) => {
        // Cboe keeps its plain file and never sees the key.
        if (url.includes('cboe')) {
          expect(url).not.toContain(KEY);
          return 'DATE,SPX\n12/10/2026,6700\n';
        }
        calls += 1;
        // A network error quoting the whole address, then 403s.
        if (url.includes('VXNCLS')) throw new Error(`request to ${url} failed, reason: reset`);
        throw new PublisherStatusError('api.stlouisfed.org', 403);
      },
    });
    expect(calls).toBe(3);
    const text = JSON.stringify(results) + lines.join('\n');
    expect(text).not.toContain(KEY);
    expect(results.find((r) => r.series === 'vxn_fred')?.error).toContain('api_key=[key]');
    expect(results.find((r) => r.series === 'baa10y')?.error).toBe(
      'api.stlouisfed.org answered 403',
    );
  });
  it("holds a quote's close until the publisher's row replaces it, keeping the quote as the first value", async () => {
    const read = {
      fetchedAt: '2026-12-18T21:32:00.000Z',
      quotes: [
        quote({ symbol: 'SPX', last: 6900.1, lastTradeAt: '2026-12-18T21:00:02.000Z' }),
        quote({ symbol: 'NDX', last: 25300, lastTradeAt: '2026-12-18T21:00:02.000Z' }),
        quote({ symbol: 'VIX', last: null, lastTradeAt: null, error: 'Cboe answered 500' }),
      ],
    };
    expect(await indexSeriesMissing(store.sql, '2026-12-18', ['spx', 'ndx', 'vix'])).toEqual([
      'spx',
      'ndx',
      'vix',
    ]);
    const taken = await fetchIndexQuoteCloses(store.sql, async () => read);
    expect(taken.map((t) => [t.series, t.status, t.value, t.reason ?? null])).toEqual([
      ['spx', 'stored', 6900.1, null],
      ['ndx', 'stored', 25300, null],
      ['vix', 'not_taken', null, 'Cboe answered 500'],
    ]);
    expect(await indexSeriesMissing(store.sql, '2026-12-18', ['spx', 'ndx', 'vix'])).toEqual([
      'vix',
    ]);
    // A second read changes nothing: the first value held stands.
    const again = await fetchIndexQuoteCloses(store.sql, async () => ({
      ...read,
      quotes: [quote({ symbol: 'SPX', last: 6901, lastTradeAt: '2026-12-18T21:00:02.000Z' })],
    }));
    expect(again.map((t) => [t.series, t.status])).toEqual([['spx', 'held']]);

    // The publishers' files arrive: SPX a touch different, NDX the same.
    const files: Record<string, string> = {
      SPX: 'DATE,SPX\n12/18/2026,6900.25\n',
      NASDAQ100: 'observation_date,NASDAQ100\n2026-12-18,25300\n',
    };
    const lines: string[] = [];
    const results = await fetchIndexSeries(store.sql, {
      only: ['spx', 'ndx'],
      fetchText: async (url) => Object.entries(files).find(([id]) => url.includes(id))![1],
      log: (l) => lines.push(l),
    });
    expect(results.map((r) => [r.series, r.added, r.changed])).toEqual([
      ['spx', 0, 1],
      ['ndx', 0, 0],
    ]);
    expect(lines).toEqual(["spx 2026-12-18: 6900.1 is now 6900.25 in the publisher's file"]);
    const rows = await store.sql<
      { series: string; value: number; first_value: number; source: string; changed: boolean }[]
    >`
      select series, value, first_value, source, changed_at is not null as changed
        from lab.index_series where day = '2026-12-18' order by series`;
    expect(rows.map((r) => ({ ...r }))).toEqual([
      { series: 'ndx', value: 25300, first_value: 25300, source: 'fred', changed: false },
      { series: 'spx', value: 6900.25, first_value: 6900.1, source: 'cboe', changed: true },
    ]);
  });
});
