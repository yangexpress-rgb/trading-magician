import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, ensureDatabase, migrate, openVersion, serverFromUrl, type Sql } from '../src/db';
import { MIGRATIONS } from '../src/migrations';
import { copyValue, loadOptionFiles, optionFiles } from '../src/option-load';
import { optionMinuteBars, optionSlotQuotes } from '../src/read';
import type { QuoteSnapshotFile } from '../src/option-quotes';

/**
 * Loading the option files (N927) on Postgres 18 (TEST_DATABASE_URL): 1-minute bars and recorded
 * quotes into their tables, new contracts added from their symbols, every file once.
 */

const url = process.env.TEST_DATABASE_URL;
const server = url ? serverFromUrl(url) : null;
const DB = `tm_market_store_option_files_${process.pid}`;
let sql: Sql;

async function dropDb(name: string) {
  const admin = connect(server!, 'postgres', 1);
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  } finally {
    await admin.end();
  }
}

async function gz(path: string, body: unknown) {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, gzipSync(JSON.stringify(body)));
}

const SPY_C = 'SPY240216C00500000';
const SPY_P = 'SPY240216P00490000';

describe('copyValue', () => {
  it('writes COPY text', () => {
    expect(copyValue(null)).toBe('\\N');
    expect(copyValue(1.5)).toBe('1.5');
    expect(copyValue('a\tb\\c')).toBe('a\\tb\\\\c');
    expect(copyValue(new Date('2024-02-01T14:30:00Z'))).toBe('2024-02-01T14:30:00.000Z');
  });
});

describe.skipIf(!server)('option files into the store (N927)', () => {
  beforeAll(async () => {
    await dropDb(DB);
    await ensureDatabase(server!, DB);
    sql = connect(server!, DB);
    expect(await migrate(sql)).toEqual(MIGRATIONS.map((m) => m.id));
  });
  afterAll(async () => {
    await sql?.end();
    if (server) await dropDb(DB);
  });

  it('loads minute bars and quotes once, adding unknown contracts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'option-files-'));
    const minutes = join(root, 'option-minutes');
    const quotes = join(root, 'option-quotes');
    await gz(join(minutes, 'SPY', '2024-02-16', '0.json.gz'), {
      format: 'tm-option-minutes/1',
      vendor: 'alpaca',
      feed: 'opra',
      timeframe: '1Min',
      fetchedAt: '2026-12-28T07:10:00.000Z',
      requests: 1,
      batch: { underlying: 'SPY', expiry: '2024-02-16', n: 0 },
      bars: {
        [SPY_C]: [
          { t: '2024-02-01T14:30:00Z', o: 1, h: 1.2, l: 0.9, c: 1.1, v: 10, n: 3, vw: 1.05 },
          { t: '2024-02-01T14:31:00Z', o: 1.1, h: 1.1, l: 1.1, c: 1.1, v: 1 },
        ],
        [SPY_P]: [{ t: '2024-02-01T14:30:00Z', o: 2, h: 2, l: 2, c: 2, v: 5, n: 1, vw: 2 }],
      },
    });
    const quoteFile: QuoteSnapshotFile = {
      format: 'tm-option-quotes/1',
      vendor: 'alpaca',
      feed: 'opra',
      date: '2026-12-28',
      slot: '2026-12-28T14:30:00.000Z',
      startedAt: '2026-12-28T14:30:00.500Z',
      finishedAt: '2026-12-28T14:30:01.000Z',
      settings: { underlyings: ['SPY'], strikeBandPct: 10, maxDays: 60, everyMinutes: 5 },
      requests: 2,
      underlyings: [
        {
          underlying: 'SPY',
          price: { p: 600.12, t: '2026-12-28T14:29:59Z' },
          band: null,
          contracts: [
            {
              symbol: 'SPY270115C00600000',
              quote: {
                bp: 10.1,
                bs: 5,
                bx: 'C',
                ap: 10.3,
                as: 7,
                ax: 'X',
                t: '2026-12-28T14:29:58Z',
              },
              trade: { p: 10.2, s: 1, t: '2026-12-28T14:29:30Z' },
              iv: 0.15,
              greeks: { delta: 0.52, gamma: 0.01, theta: -0.2, vega: 0.6 },
            },
            { symbol: 'SPY270115P00600000', quote: null, trade: null, iv: null, greeks: null },
          ],
        },
      ],
    };
    await gz(join(quotes, '2026-12-28', '0930.json.gz'), quoteFile);
    await gz(join(quotes, 'trial', '0146.json.gz'), quoteFile);
    expect(await optionFiles(quotes)).toEqual(['2026-12-28/0930.json.gz']);

    const version = await openVersion(sql, 'backfill', { dataset: 'option-files' });
    const m = await loadOptionFiles(sql, 'option_1m', minutes, version);
    expect(m).toMatchObject({ files: 1, rows: 3, contractsAdded: 2 });
    const q = await loadOptionFiles(sql, 'option_quote', quotes, version);
    expect(q).toMatchObject({ files: 1, rows: 1, contractsAdded: 1 });

    const bars = await sql<
      { symbol: string; ts: Date; c: string; n: string | null; fetched_at: Date }[]
    >`
      SELECT c.symbol, b.ts, b.c, b.n, b.fetched_at FROM store.option_bar_1m_raw b
        JOIN store.option_contract c USING (contract_id) ORDER BY c.symbol, b.ts`;
    expect(bars.map((b) => [b.symbol, b.ts.toISOString(), b.c, b.n])).toEqual([
      [SPY_C, '2024-02-01T14:30:00.000Z', '1.1', '3'],
      [SPY_C, '2024-02-01T14:31:00.000Z', '1.1', null],
      [SPY_P, '2024-02-01T14:30:00.000Z', '2', '1'],
    ]);
    expect(bars[0]?.fetched_at.toISOString()).toBe('2026-12-28T07:10:00.000Z');
    const [contract] = await sql<
      { underlying_symbol: string; expiry: string; strike: string; option_right: string }[]
    >`
      SELECT underlying_symbol, expiry::text AS expiry, strike::text AS strike, option_right
        FROM store.option_contract WHERE symbol = ${SPY_P}`;
    expect(contract).toEqual({
      underlying_symbol: 'SPY',
      expiry: '2024-02-16',
      strike: '490',
      option_right: 'put',
    });
    const [quote] = await sql<Record<string, unknown>[]>`
      SELECT bid::text, ask::text, ask_size::text, bid_exchange, underlying_price::text, delta::text,
             quote_at, slot FROM store.option_quote_raw`;
    expect(quote).toMatchObject({
      bid: '10.1',
      ask: '10.3',
      ask_size: '7',
      bid_exchange: 'C',
      underlying_price: '600.12',
      delta: '0.52',
    });

    const read = await optionMinuteBars(sql, [SPY_C, SPY_P], '2024-02-01', '2024-02-01');
    expect(read.get(SPY_C)?.map((b) => [b.t, b.c, b.vw])).toEqual([
      ['2024-02-01T14:30:00.000Z', 1.1, 1.05],
      ['2024-02-01T14:31:00.000Z', 1.1, null],
    ]);
    expect((await optionMinuteBars(sql, [SPY_C], '2024-02-02', '2024-02-05')).size).toBe(0);
    const qs = await optionSlotQuotes(sql, ['SPY270115C00600000'], '2026-12-28', '2026-12-28');
    expect(qs.get('SPY270115C00600000')).toEqual([
      {
        slot: '2026-12-28T14:30:00.000Z',
        bid: 10.1,
        ask: 10.3,
        quoteAt: '2026-12-28T14:29:58.000Z',
      },
    ]);

    const again = await loadOptionFiles(sql, 'option_1m', minutes, version);
    expect(again).toMatchObject({ files: 0, skipped: 1, rows: 0 });
    const [n] = await sql<{ n: string }[]>`SELECT count(*) AS n FROM store.option_bar_1m_raw`;
    expect(n?.n).toBe('3');
  });
});
