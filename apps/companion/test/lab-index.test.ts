import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  fetchIndexSeries,
  indexSeriesRows,
  indexSeriesStatus,
  indexSeriesUrl,
  LAB_INDEX_SERIES,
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
});
