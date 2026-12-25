import type { BarRequest } from '@tm/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { VendorBar } from '../src/adjust';
import type { IndexMirrorSource, Instrument } from '../src/cloud';
import {
  closeVersion,
  connect,
  currentStoreVersion,
  ensureDatabase,
  migrate,
  openVersion,
  serverFromUrl,
  type Sql,
} from '../src/db';
import { createIndexStoreHistory, withIndexHistory } from '../src/index-history';
import { intradayThrough } from '../src/intraday';
import { fetchLacking, type OnDemandOptions } from '../src/on-demand';
import { createStoreHistory, readThroughOf } from '../src/read';
import { backfillDaily, updateNightly, withRunLock, type RunContext } from '../src/run';
import type { IntradayVendor, MarketDataVendor } from '../src/vendor';

/**
 * What a back test needs and the store lacks is fetched once, before the run (N834), on a real
 * Postgres (TEST_DATABASE_URL) in a database of its own, against a stand-in for Alpaca.
 */

const url = process.env.TEST_DATABASE_URL;
const server = url ? serverFromUrl(url) : null;
const DB = `tm_market_store_ondemand_${process.pid}`;

const DAYS = ['2024-06-10', '2024-06-11', '2024-06-12', '2024-06-13', '2024-06-14'];
const NOW = new Date('2024-06-15T03:00:00Z'); // 23:00 New York, 2024-06-14
const listed = (n: number, symbol: string): Instrument => ({
  id: `00000000-0000-4000-8000-00000000000${n}`,
  symbol,
  assetClass: 'stock',
  kind: 'tradable',
  displayName: symbol,
  venue: 'XNAS',
  currency: 'USD',
});

/** The symbols Alpaca has bars for, and the app lists. */
const traded = new Set(['KO', 'TQQQ', 'PEP', 'MSFT']);
let app: Instrument[] = [listed(1, 'KO')];
let calls: string[] = [];
let failOn: string | null = null;
const call = (what: string) => {
  calls.push(what);
  if (failOn && what.startsWith(failOn)) throw new Error('Alpaca went away');
};

const vendor: MarketDataVendor = {
  vendor: 'alpaca',
  feed: 'sip',
  async dailyBars(symbols, from, to, adjustment) {
    call(`${adjustment} ${symbols.join(',')}`);
    const bars = DAYS.filter((d) => d >= from && d <= to).map((d, i): VendorBar => ({
      t: `${d}T04:00:00Z`,
      o: 10 + i,
      h: 11 + i,
      l: 9 + i,
      c: 10.5 + i,
      v: 1000,
      n: 10,
      vw: 10.2 + i,
    }));
    return {
      data: new Map(symbols.filter((s) => traded.has(s)).map((s) => [s, bars])),
      requests: 1,
    };
  },
  async auctions() {
    return { data: new Map(), requests: 1 };
  },
  async corporateActions() {
    return { data: [], requests: 1 };
  },
  async listings() {
    return { data: [], requests: 0 };
  },
  async checkFeed() {
    return { ok: true, detail: 'fake' };
  },
};
const intraday: IntradayVendor = {
  vendor: 'alpaca',
  feed: 'sip',
  async intradayBars(symbols, timeframe, start, end, onPage) {
    call(`${timeframe} ${symbols.join(',')}`);
    const bars = DAYS.flatMap((d) =>
      ['13:30', '13:31', '13:35'].map((t): VendorBar => ({
        t: `${d}T${t}:00Z`,
        o: 5,
        h: 6,
        l: 4,
        c: 5,
        v: 100,
        n: 2,
        vw: 5,
      })),
    ).filter((b) => Date.parse(b.t) >= Date.parse(start) && Date.parse(b.t) <= Date.parse(end));
    await onPage(new Map(symbols.map((s) => [s, bars])));
    return { requests: 1 };
  },
};
const indices: IndexMirrorSource = {
  async indexPage() {
    return {
      dataset: 'index_history',
      next: null,
      rows: [
        {
          kind: 'file',
          symbol: 'VIX',
          source: 'cboe',
          digest: 'd1',
          skipped: 0,
          closeOnly: false,
          fredByDesign: false,
          days: DAYS.map((d) => [d, '12', '13', '11', '12.5']),
        },
      ],
    };
  },
};

let sql: Sql;
const ctx = (patch: Partial<RunContext> = {}): RunContext => ({
  sql,
  vendor,
  intraday,
  indices,
  universe: { allInstruments: async () => app, membership: async () => [] },
  now: () => NOW,
  log: () => {},
  scopeFrom: '2024-06-03',
  commit: 'test',
  ...patch,
});
const request = (symbol: string, patch: Partial<BarRequest> = {}): BarRequest => ({
  instrumentId: symbol,
  symbol,
  assetClass: 'stock',
  interval: '1d',
  from: '2024-06-10',
  to: '2024-06-14',
  adjustment: 'split_and_dividend',
  session: 'regular',
  ...patch,
});
const VIX = request('VIX', { assetClass: 'index' });
const now = () => NOW;
const ensure = (
  requests: BarRequest[],
  patch: Partial<RunContext> = {},
  options: Pick<OnDemandOptions, 'onFetched'> = {},
) => fetchLacking(sql, async () => ctx(patch), requests, { now, waitMs: 50, ...options });
/** Bars as a run reads them: pinned to the newest finished version. */
const read = async (r: BarRequest) => {
  const pinned = (await currentStoreVersion(sql))?.version ?? null;
  const asOfVersion = () => pinned;
  return withIndexHistory(
    createStoreHistory(sql, {
      now,
      asOfVersion,
      openingAuctions: true,
      rounding: { priceDecimals: 4, roundVolume: true },
    }),
    createIndexStoreHistory(sql, { now, asOfVersion }),
  ).getBars(r);
};

async function dropDb() {
  const admin = connect(server!, 'postgres', 1);
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  } finally {
    await admin.end();
  }
}

describe.skipIf(!server)('fetching what a back test needs and the store lacks (N834)', () => {
  beforeAll(async () => {
    await dropDb();
    await ensureDatabase(server!, DB);
    sql = connect(server!, DB);
    await migrate(sql);
    await backfillDaily(ctx());
  });
  afterAll(async () => {
    await sql?.end();
    if (server) await dropDb();
  });

  it('opens nothing when the store holds everything', async () => {
    const got = await fetchLacking(
      sql,
      () => Promise.reject(new Error('should not open')),
      [request('KO')],
      { now },
    );
    expect(got).toBeNull();
  });

  it('fetches a stock the app now lists and an index, once', async () => {
    app = [...app, listed(2, 'TQQQ')];
    await expect(read(request('TQQQ'))).rejects.toThrow(/does not hold TQQQ/);
    await expect(read(VIX)).rejects.toThrow(/does not hold VIX/);
    calls = [];
    expect(await ensure([request('KO'), request('TQQQ'), VIX])).toBeNull();
    expect(calls).toEqual(['raw TQQQ', 'split TQQQ', 'all TQQQ']); // KO is not read again
    expect((await read(request('TQQQ'))).bars).toHaveLength(5);
    expect((await read(VIX)).bars).toHaveLength(5);
    calls = [];
    expect(await ensure([request('KO'), request('TQQQ'), VIX])).toBeNull();
    expect(calls).toEqual([]);
    const [v] = await sql<{ kind: string; status: string; dataset: string }[]>`
      SELECT kind, status, detail->>'dataset' AS dataset FROM store.store_version
       ORDER BY version DESC LIMIT 1`;
    expect(v).toEqual({ kind: 'backfill', status: 'done', dataset: 'on-demand' });
  });

  it('says what the app does not list and what Alpaca has no bars for', async () => {
    app = [...app, listed(3, 'EMPTY')];
    expect(await ensure([request('NOPE'), request('EMPTY')])).toMatch(
      /^The Mac Studio's market store lacks data for this run\. The app lists no stock or ETF named NOPE/,
    );
    // Asked and answered: not asked again, and the run says so as Railway's does.
    calls = [];
    expect(await ensure([request('EMPTY')])).toBeNull();
    expect(calls).toEqual([]);
  });

  it('serves nothing of a history cut short, and reads it whole the next time', async () => {
    app = [...app, listed(4, 'PEP')];
    failOn = 'all PEP';
    const got = await ensure([request('PEP')]);
    failOn = null;
    expect(got).toMatch(/Whole daily history of PEP could not be fetched: Alpaca went away/);
    await expect(read(request('PEP', { adjustment: 'split_only' }))).rejects.toThrow(/PEP/);
    expect(await ensure([request('PEP')])).toBeNull();
    expect((await read(request('PEP'))).bars).toHaveLength(5);
  });

  it('fetches again what only an unfinished version holds', async () => {
    app = [...app, listed(5, 'MSFT')];
    await ensure([request('MSFT')]);
    // The version that brought it never finished (the Mac was restarted).
    await sql`UPDATE store.store_version SET status = 'running'
      WHERE version = (SELECT max(version) FROM store.store_version)`;
    await expect(read(request('MSFT'))).rejects.toThrow(/MSFT/);
    expect(await ensure([request('MSFT')])).toBeNull();
    expect((await read(request('MSFT'))).bars).toHaveLength(5);
  });

  it('fetches minute bars for the run, and leaves the nightly minute update unstarted', async () => {
    const five = request('KO', { interval: '5m', from: '2024-06-12', to: '2024-06-14' });
    await expect(read(five)).rejects.toThrow(/KO/);
    calls = [];
    expect(await ensure([five])).toBeNull();
    expect(calls).toEqual(['1Min KO']);
    expect((await read(five)).bars).toHaveLength(6); // 13:30 and 13:35 on three days
    expect(await ensure([five])).toBeNull();
    // N844: hourly bars are built from the same minutes, so nothing more is fetched.
    const hourly = { ...five, interval: '1h' as const };
    expect(await ensure([hourly])).toBeNull();
    expect(calls).toEqual(['1Min KO']);
    expect((await read(hourly)).bars).toHaveLength(3);
    expect(await intradayThrough(sql, 'bar_1m')).toBe('2024-06-14');
    calls = [];
    await updateNightly(ctx());
    expect(calls.filter((c) => c.startsWith('1Min'))).toEqual([]);
  });

  it('reads the days a run needs past the last update, and never runs short (N836)', async () => {
    // The store as an update two sessions ago left it: KO and VIX end on June 12.
    const cut = async () => {
      await sql`DELETE FROM store.bar_1d_raw WHERE day > '2024-06-12'`;
      await sql`DELETE FROM store.bar_1d_adj WHERE day > '2024-06-12'`;
      await sql`UPDATE store.coverage SET wanted_to = '2024-06-12' WHERE series = 'bar_1d'`;
      await sql`UPDATE store.index_history SET last_day = '2024-06-12', digest = 'older',
        days = (SELECT jsonb_agg(d) FROM jsonb_array_elements(days) d WHERE d->>0 <= '2024-06-12')`;
    };
    await cut();
    expect((await read(request('KO'))).bars).toHaveLength(3);
    // A run that ends inside what is held asks for nothing.
    calls = [];
    expect(await ensure([request('KO', { to: '2024-06-12' })])).toBeNull();
    expect(calls).toEqual([]);
    // Refused with the reason when the days cannot be read.
    failOn = 'raw KO';
    expect(await ensure([request('KO')])).toMatch(
      /Daily bars for 2024-06-13 and 2024-06-14 \(KO\) could not be fetched: Alpaca went away/,
    );
    failOn = null;
    calls = [];
    const fetched: string[] = [];
    const onFetched = (what: string) => void fetched.push(what);
    expect(await ensure([request('KO'), VIX], {}, { onFetched })).toBeNull();
    expect(calls).toEqual(['raw KO', 'split KO', 'all KO']);
    // What the run's record says, with the days.
    expect(fetched).toEqual([
      'the index history of VIX',
      'daily bars for 2024-06-13 and 2024-06-14 (KO)',
    ]);
    expect((await read(request('KO'))).bars).toHaveLength(5);
    expect((await read(VIX)).bars).toHaveLength(5);
    // Only the run's own stocks were read; its data-through day is theirs.
    expect(await readThroughOf(sql, ['KO'], '2024-06-14')).toBe('2024-06-14');
    expect(await readThroughOf(sql, ['KO', 'TQQQ'], '2024-06-14')).toBe('2024-06-12');
    calls = [];
    expect(await ensure([request('KO'), VIX])).toBeNull();
    expect(calls).toEqual([]);
  });

  it('refuses a run whose index copy is behind and cannot be copied (N836)', async () => {
    await sql`UPDATE store.index_history SET last_day = '2024-06-12'`;
    const broken: IndexMirrorSource = {
      indexPage: () => Promise.reject(new Error('Railway did not answer')),
    };
    expect(await ensure([VIX], { indices: broken })).toMatch(
      /The index history of VIX could not be fetched: Railway did not answer/,
    );
    // A fresh copy that ends as early is all there is: the run goes on, and its bars say so.
    const early: IndexMirrorSource = {
      indexPage: async () => {
        const page = await indices.indexPage({});
        return {
          ...page,
          rows: page.rows.map((r) =>
            r.kind === 'file' ? { ...r, digest: 'd2', days: r.days.slice(0, 3) } : r,
          ),
        };
      },
    };
    expect(await ensure([VIX], { indices: early })).toBeNull();
    expect((await read(VIX)).warnings.join()).toMatch(/copy of VIX ends on 2024-06-12/);
  });

  it('waits for another writer, then says so', async () => {
    const got = await withRunLock(sql, () => ensure([request('NEW')]));
    expect(got).toMatch(/could not fetch it: Another backfill or update/);
  });

  it('says when it cannot start, for example without the key', async () => {
    const got = await fetchLacking(
      sql,
      () => Promise.reject(new Error('The Keychain has no item')),
      [request('NEW')],
      { now },
    );
    expect(got).toMatch(/could not start a fetch: The Keychain has no item/);
  });

  it('counts only finished versions as held', async () => {
    const v = await openVersion(sql, 'backfill', {}, 'test');
    await closeVersion(sql, v, 'failed');
    expect(await ensure([request('KO')])).toBeNull();
  });
});
