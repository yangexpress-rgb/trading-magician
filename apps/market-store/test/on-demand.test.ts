import { nyDate, readsEarlierShare, type BarRequest } from '@tm/domain';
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
import { earlierShareLacks, earlierShares } from '../src/earlier-share';
import { createIndexStoreHistory, withIndexHistory } from '../src/index-history';
import { intradayThrough } from '../src/intraday';
import { fetchLacking, type OnDemandOptions } from '../src/on-demand';
import { storeOptionUnderlyings } from '../src/options-store';
import { createStoreHistory, createStoreOptionsHistory, readThroughOf } from '../src/read';
import { backfillDaily, updateNightly, withRunLock, type RunContext } from '../src/run';
import type { IntradayVendor, MarketDataVendor, OptionsVendor } from '../src/vendor';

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
const traded = new Set(['KO', 'TQQQ', 'PEP', 'MSFT', 'NEWCO']);
/** A share that replaced another under its ticker: asked past this day, Alpaca gives it alone. */
const PRESENT = { symbol: 'NEWCO', from: '2024-06-12' };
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
      data: new Map(
        symbols
          .filter((s) => traded.has(s))
          .map((s) => [
            s,
            s === PRESENT.symbol && to >= PRESENT.from
              ? bars.filter((b) => b.t >= PRESENT.from)
              : bars,
          ]),
      ),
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
/** KO's contracts: symbol, expiry, and the day each was first listed. */
const CONTRACTS = [
  ['KO240517C00060000', '2024-05-17', '2024-04-01'],
  ['KO240613C00061000', '2024-06-13', '2024-06-13'],
  ['KO240719C00062000', '2024-07-19', '2024-05-01'],
] as const;
/** The day the vendor's answers stand at. */
let optionsAsOf = '2024-06-14';
const optionsVendor: OptionsVendor = {
  vendor: 'alpaca',
  optionsFeed: 'opra',
  async optionContracts(underlying, q, onPage) {
    call(`${q.status} ${underlying} from ${q.expirationGte}`);
    await onPage(
      CONTRACTS.filter(
        ([s, expiry, from]) =>
          s.startsWith(underlying) &&
          from <= optionsAsOf &&
          (expiry < optionsAsOf ? 'inactive' : 'active') === q.status &&
          expiry >= q.expirationGte &&
          expiry <= q.expirationLte,
      ).map(([symbol, expiry]) => ({
        symbol,
        underlying,
        rootSymbol: underlying,
        expiry,
        right: 'call',
        strike: symbol.slice(-7, -3).replace(/^0+/, ''),
        status: q.status,
        payload: {},
      })),
    );
    return { requests: 1 };
  },
  async optionBars(symbols, timeframe, from, to, onPage) {
    call(`${timeframe} ${symbols.join(',')} ${from} to ${to}`);
    const at = timeframe === '1Day' ? '04:00' : '13:30';
    const days = DAYS.filter((d) => d >= from && d <= to);
    await onPage(
      new Map(
        symbols.map((s) => [
          s,
          days.map((d) => ({
            t: `${d}T${at}:00Z`,
            o: 1,
            h: 2,
            l: 1,
            c: 1.5,
            v: 10,
            n: 2,
            vw: 1.2,
          })),
        ]),
      ),
    );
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
  options: Pick<OnDemandOptions, 'onFetched' | 'onLeftOut' | 'optionNeeds' | 'queueMs'> = {},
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

  it('fetches the minutes of a 1-minute run it does not hold (N946)', async () => {
    const one = request('KO', { interval: '1m', from: '2024-05-06', to: '2024-05-08' });
    await expect(read(one)).rejects.toThrow(/KO/);
    calls = [];
    expect(await ensure([one])).toBeNull();
    expect(calls).toEqual(['1Min KO']);
    await expect(read(one)).resolves.toBeDefined();
    calls = [];
    expect(await ensure([one])).toBeNull();
    expect(calls).toEqual([]);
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

  it('fetches the option contracts and bars an options run trades (N846)', async () => {
    const history = createStoreOptionsHistory(sql, { now });
    const list = () =>
      history.contracts({
        underlying: 'KO',
        expirationGte: '2024-02-01',
        expirationLte: '2024-12-31',
      });
    const need = (to: string) => ({ optionNeeds: [{ underlying: 'KO', to }] });
    const patch = { options: optionsVendor };
    await expect(list()).rejects.toThrow(/Not held by the market store: option contracts of KO/);
    // Two nights before: one contract is not listed yet.
    const before = { ...patch, now: () => new Date('2024-06-13T03:00:00Z') };
    optionsAsOf = '2024-06-12';
    calls = [];
    const fetched: string[] = [];
    expect(
      await ensure([request('KO', { to: '2024-06-12' })], before, {
        ...need('2024-06-12'),
        onFetched: (w) => void fetched.push(w),
      }),
    ).toBeNull();
    expect(calls).toEqual([
      'inactive KO from 2024-02-01',
      'active KO from 2024-02-01',
      '1Day KO240517C00060000 2024-02-01 to 2024-05-31',
      '1Day KO240719C00062000 2024-02-01 to 2024-06-12',
      '30Min KO240517C00060000 2024-02-01 to 2024-05-31',
      '30Min KO240719C00062000 2024-02-01 to 2024-06-12',
    ]);
    expect(fetched).toEqual(['option contracts and their bars through 2024-06-12 (KO)']);
    expect((await list()).map((c) => c.symbol)).toEqual(['KO240517C00060000', 'KO240719C00062000']);
    calls = [];
    expect(await ensure([request('KO')], patch, need('2024-06-12'))).toBeNull();
    expect(calls).toEqual([]);

    // A later run: the new contracts, one listed and expired in between, and only the new days.
    optionsAsOf = '2024-06-14';
    expect(await ensure([request('KO')], patch, need('2024-06-14'))).toBeNull();
    expect(calls).toEqual([
      'inactive KO from 2024-06-12',
      'active KO from 2024-06-14',
      '1Day KO240613C00061000 2024-02-01 to 2024-06-14',
      '1Day KO240719C00062000 2024-06-13 to 2024-06-14',
      '30Min KO240613C00061000 2024-02-01 to 2024-06-14',
      '30Min KO240719C00062000 2024-06-13 to 2024-06-14',
    ]);
    const all = (await list()).map((c) => c.symbol);
    expect(all).toEqual(CONTRACTS.map(([s]) => s));
    const bars = await history.bars(all, '2024-06-10', '2024-06-14');
    expect(bars.get('KO240719C00062000')).toHaveLength(5);
    const vwap = await history.openingVwap(all, '2024-06-10', '2024-06-14');
    expect(vwap.get('KO240719C00062000')?.get('2024-06-14')).toBe(1.2);

    // One run's contracts do not start the whole options backfill at night.
    calls = [];
    await updateNightly(ctx(patch));
    expect(calls.filter((c) => /active|1Day|30Min/.test(c))).toEqual([]);
    // Without a source the run says what it lacks.
    expect(
      await ensure([request('KO')], {}, { optionNeeds: [{ underlying: 'PEP', to: '2024-06-14' }] }),
    ).toMatch(/\(PEP\) could not be fetched: no source for option bars/);
  });

  it('keeps up the options of an underlying one back test had fetched (N873)', async () => {
    expect(await storeOptionUnderlyings(sql)).not.toContain('TQQQ');
    const need = { optionNeeds: [{ underlying: 'TQQQ', to: '2024-06-14' }] };
    expect(await ensure([request('TQQQ')], { options: optionsVendor }, need)).toBeNull();
    expect(await storeOptionUnderlyings(sql)).toContain('TQQQ');
  });

  it('lacks nothing while the nightly update is still writing (N873)', async () => {
    const before = (await currentStoreVersion(sql))!.version;
    const during: (string | null)[] = [];
    // The index copy comes after the daily bars and before the update ends.
    const slow: IndexMirrorSource = {
      indexPage: async (q) => {
        expect((await currentStoreVersion(sql))?.version).toBe(before);
        during.push(await ensure([request('KO')]));
        return indices.indexPage(q);
      },
    };
    const r = await updateNightly(ctx({ indices: slow }));
    expect(during).toEqual([null]);
    expect((await currentStoreVersion(sql))?.version).toBe(r.version);
    const [row] = await sql<{ version: string }[]>`
      SELECT min(store_version) AS version FROM store.coverage WHERE series = 'bar_1d'`;
    expect(Number(row?.version)).toBe(r.version);
    expect(await ensure([request('KO')])).toBeNull();
  });

  it('fetches nothing while the nightly update writes, and names what a run goes without (N949)', async () => {
    const update = await openVersion(sql, 'update', {}, 'test');
    const left: string[][] = [];
    const told: string[] = [];
    const opened: string[] = [];
    const got = await fetchLacking(
      sql,
      async () => {
        opened.push('ctx');
        return ctx();
      },
      [request('NEW'), request('KO')],
      { now, waitMs: 50, onLeftOut: (s) => left.push(s), onFetched: (w) => told.push(w) },
    );
    expect(got).toBeNull();
    expect(opened).toEqual([]);
    expect(left).toEqual([['NEW']]);
    await closeVersion(sql, update, 'failed');
    // Once it has ended, the run asks the app as before (which lists no NEW here).
    expect(await ensure([request('NEW')], {}, { onLeftOut: (s) => left.push(s) })).toMatch(
      /lists no stock or ETF named NEW/,
    );
    expect(left).toHaveLength(1);
  });

  it('waits for another writer, then says so', async () => {
    const got = await withRunLock(sql, () => ensure([request('NEW')]));
    expect(got).toMatch(/could not fetch it: Another backfill or update/);
  });

  it('waits longer behind another back test’s own fetch, to a limit (N868)', async () => {
    const fetching = (dataset: string) => openVersion(sql, 'backfill', { dataset }, 'test');
    const own = await fetching('on-demand');
    // Longer than the 50 ms it waits for a download; the fetch then ends and its turn comes.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    // The download has its turn before the two ask, or one of them could take the lock first.
    let locked!: () => void;
    const turn = new Promise<void>((resolve) => (locked = resolve));
    const writer = withRunLock(sql, () => {
      locked();
      return held;
    });
    await turn;
    const started = Date.now();
    const waiting = ensure([request('KO')], {}, {});
    const lacking = ensure([request('NEW')]);
    setTimeout(release, 400);
    expect(await waiting).toBeNull();
    expect(await lacking).not.toMatch(/Another backfill or update/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(400);
    await writer;

    await closeVersion(sql, own, 'failed');
    const again = await fetching('on-demand');
    expect(await withRunLock(sql, () => ensure([request('NEW')], {}, { queueMs: 200 }))).toMatch(
      /Another backfill or update/,
    );
    await closeVersion(sql, again, 'failed');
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

  it('serves a ticker’s present share alone, and leaves an earlier one to Railway (N902)', async () => {
    app = [...app, listed(6, 'NEWCO')];
    const five = (from: string, to: string, symbol = 'NEWCO') =>
      request(symbol, { interval: '5m', from, to });
    const across = five('2024-06-10', '2024-06-14');
    expect(await ensure([request('NEWCO'), across])).toBeNull();
    // The store holds minutes of all five days, daily bars of the last three.
    const [m] = await sql<{ days: number }[]>`
      SELECT count(DISTINCT ts::date)::int AS days FROM store.bar_1m_raw
       WHERE instrument_id = (SELECT instrument_id FROM store.instrument WHERE symbol = 'NEWCO')`;
    expect(m?.days).toBe(5);
    expect((await read(request('NEWCO'))).bars).toHaveLength(3);
    const bars = (await read(across)).bars;
    expect(bars).toHaveLength(6); // 13:30 and 13:35 on three days
    expect(nyDate(bars[0]!.start)).toBe('2024-06-12');
    expect(await earlierShareLacks(sql, [request('NEWCO'), across])).toBeNull();

    const before = [request('KO'), request('NEWCO', { to: '2024-06-10' })];
    const text = await earlierShareLacks(sql, before);
    expect(text).toMatch(/NEWCO \(its present share trades since 2024-06-12\)/);
    expect(readsEarlierShare(text!)).toBe(true);
    // N949: what a back test leaves out and names instead.
    expect(await earlierShares(sql, before)).toEqual([{ symbol: 'NEWCO', first: '2024-06-12' }]);
    // Asked to the start of the second day after its last, so this one reaches the 12th.
    expect(await earlierShareLacks(sql, [five('2024-06-10', '2024-06-11')])).toBeNull();
    // Not listed yet: no minutes before the first daily bar, and nothing for Railway to read.
    const early = { from: '2024-05-01', to: '2024-05-31' };
    expect(await earlierShareLacks(sql, [request('KO', early), VIX])).toBeNull();
  });
});
