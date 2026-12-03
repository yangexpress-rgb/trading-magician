import { AlpacaRequestError, type AlpacaClient } from '@tm/alpaca';
import {
  addSeedUnderlyings,
  loadOptionVolumeDay,
  registerInstrument,
  saveOptionSnapshot,
  type SnapshotRowInput,
} from '@tm/db';
import { createTestDatabase, type TestDatabase } from '@tm/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alpacaStockVolumes, type StockVolumes } from '../src/options/stock-volume';
import {
  captureOptionVolumeDay,
  runOptionVolumeCapture,
  volumeCaptureFrom,
  type VolumeCaptureOptions,
  type VolumeDayResult,
} from '../src/options/volume';

/**
 * The daily options-volume capture (N555, ADR 0151) against a real database
 * with the worker's login: one row per underlying per day from that day's
 * own snapshot, calls and puts apart, labelled with the chain's feed; a
 * re-run replaces the day; no day before the first is filled in.
 */

let t: TestDatabase;
let spy: string;
let nke: string;
const quiet = { info: () => undefined, warn: () => undefined };

const DAY = '2026-12-03'; // Thursday, the first captured day
const NEXT = '2026-12-04'; // Friday
const BEFORE = '2026-12-02'; // before the capture started

function row(
  expiry: string,
  strike: number,
  right: 'call' | 'put',
  volume: number | null,
): SnapshotRowInput {
  return {
    occSymbol: null,
    expiry,
    strike,
    right,
    bid: 1,
    ask: 1.1,
    last: null,
    volume,
    openInterest: 10,
    iv: null,
    delta: null,
    gamma: null,
    vega: null,
    theta: null,
    rho: null,
    theo: null,
    ivCalc: null,
    deltaCalc: null,
    gammaCalc: null,
  };
}

/** SPY's chain: calls 120 + 30 + 0 = 150, puts 75 + 5 = 80, one contract with no volume field. */
const spyRows = [
  row('2026-12-18', 600, 'call', 120),
  row('2026-12-18', 610, 'call', 30),
  row('2026-12-18', 620, 'call', 0),
  row('2026-12-18', 600, 'put', 75),
  row('2026-12-18', 590, 'put', 5),
  row('2026-12-18', 580, 'put', null),
];

async function store(underlyingId: string, day: string, rows: SnapshotRowInput[], at: string) {
  await saveOptionSnapshot(t.worker.db, {
    underlyingId,
    asOfDate: day,
    underlyingClose: null,
    rows,
    source: 'alpaca',
    feed: 'alpaca_indicative',
    fileTimestamp: new Date(`${day}T21:14:00Z`),
    fetchedAt: new Date(at),
    dataVersion: 'test',
  });
}

const stockVolumes: StockVolumes = async (symbols) =>
  new Map(symbols.map((s) => [s, { volume: s === 'SPY' ? 70_000_000 : 0, source: 'alpaca_sip' }]));

const options = (now: string, over: Partial<VolumeCaptureOptions> = {}): VolumeCaptureOptions => ({
  db: t.worker.db,
  stockVolumes,
  logger: quiet,
  now: () => new Date(now),
  ...over,
});

beforeAll(async () => {
  t = await createTestDatabase();
  const reg = (symbol: string) =>
    t.worker.db.transaction((tx) =>
      registerInstrument(tx, {
        assetClass: symbol === 'SPY' ? 'etf' : 'stock',
        symbol,
        venue: 'ARCA',
        displayName: symbol,
        provider: 'alpaca',
        providerId: `${symbol}-vol-test`,
      }),
    );
  spy = await reg('SPY');
  nke = await reg('NKE');
  await addSeedUnderlyings(t.worker.db, [spy, nke]);
}, 60_000);

afterAll(async () => {
  await t?.drop();
});

describe('options volume capture', () => {
  it('waits for the evening session to end', () => {
    expect(new Date(volumeCaptureFrom(DAY)!).toISOString()).toBe('2026-12-04T01:15:00.000Z');
    expect(volumeCaptureFrom('2026-12-05')).toBeUndefined(); // Saturday
  });

  it('captures each underlying from the day’s own snapshot, labelled with its feed', async () => {
    await store(spy, BEFORE, spyRows, `${BEFORE}T21:45:00Z`);
    await store(spy, DAY, spyRows, `${DAY}T21:45:00Z`);

    // 20:14 New York: not yet.
    const state = { failedAt: new Map() };
    expect(await runOptionVolumeCapture(options('2026-12-04T01:14:00Z'), state)).toEqual([]);

    const [result] = await runOptionVolumeCapture(options('2026-12-04T01:16:00Z'), state);
    expect(result).toMatchObject<Partial<VolumeDayResult>>({
      day: DAY,
      rows: 1,
      sources: ['alpaca_indicative'],
      noChain: ['NKE'],
      stockVolume: { sip: 1, iex: 0, missing: [] },
    });
    expect(result!.check).toMatchObject({ symbol: 'SPY', tie: true });

    const [stored] = await loadOptionVolumeDay(t.worker.db, DAY);
    expect(stored).toMatchObject({
      underlyingId: spy,
      callVolume: 150,
      putVolume: 80,
      totalVolume: 230,
      contractCount: 6,
      contractsWithoutVolume: 1,
      stockVolume: 70_000_000,
      stockVolumeSource: 'alpaca_sip',
      source: 'alpaca_indicative',
    });
    // The day before the capture started is never filled in.
    expect(await loadOptionVolumeDay(t.worker.db, BEFORE)).toEqual([]);
    // Nothing left to do on the next pass.
    expect(await runOptionVolumeCapture(options('2026-12-04T01:20:00Z'), state)).toEqual([]);
  });

  it('replaces the day’s rows when the day’s snapshot is stored again', async () => {
    await store(
      nke,
      DAY,
      [row('2026-12-18', 90, 'call', 7), row('2026-12-18', 90, 'put', 3)],
      `${DAY}T22:15:00Z`,
    );
    await store(spy, DAY, spyRows.slice(0, 4), `${DAY}T22:15:00Z`);
    const [result] = await runOptionVolumeCapture(options('2026-12-04T01:30:00Z'), {
      failedAt: new Map(),
    });
    expect(result).toMatchObject({ day: DAY, rows: 2, noChain: [] });
    const rows = await loadOptionVolumeDay(t.worker.db, DAY);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.underlyingId === spy)).toMatchObject({
      callVolume: 150,
      putVolume: 75,
      contractCount: 4,
      contractsWithoutVolume: 0,
    });
    expect(rows.find((r) => r.underlyingId === nke)).toMatchObject({
      callVolume: 7,
      putVolume: 3,
      stockVolume: 0,
    });
  });

  it('never takes a day from a later day’s snapshot', async () => {
    await store(spy, NEXT, [row('2026-12-18', 600, 'call', 999)], `${NEXT}T21:45:00Z`);
    const results = await runOptionVolumeCapture(options('2026-12-05T01:20:00Z'), {
      failedAt: new Map(),
    });
    expect(results.map((r) => r.day)).toEqual([NEXT]);
    const day = await loadOptionVolumeDay(t.worker.db, DAY);
    expect(day.find((r) => r.underlyingId === spy)?.callVolume).toBe(150);
    const next = await loadOptionVolumeDay(t.worker.db, NEXT);
    expect(next).toHaveLength(1);
    expect(next[0]).toMatchObject({ underlyingId: spy, callVolume: 999, putVolume: 0 });
  });

  it('stores no stock volume when none is had, and retries a failed day later', async () => {
    const r = await captureOptionVolumeDay(
      options('2026-12-05T02:00:00Z', { stockVolumes: undefined }),
      NEXT,
    );
    expect(r.stockVolume.missing).toEqual(['SPY']);
    const [stored] = await loadOptionVolumeDay(t.worker.db, NEXT);
    expect(stored).toMatchObject({ stockVolume: null, stockVolumeSource: null });

    // A re-recorded snapshot makes the day due again; a failing stock-volume fetch leaves the rows.
    await store(spy, NEXT, [row('2026-12-18', 600, 'call', 1000)], '2026-12-05T02:05:00Z');
    const failing: StockVolumes = async () => {
      throw new Error('Alpaca did not answer in time');
    };
    const state = { failedAt: new Map() };
    expect(
      await runOptionVolumeCapture(
        options('2026-12-05T02:10:00Z', { stockVolumes: failing }),
        state,
      ),
    ).toEqual([]);
    expect(state.failedAt.has(NEXT)).toBe(true);
    expect((await loadOptionVolumeDay(t.worker.db, NEXT))[0]?.callVolume).toBe(999);
    // Not tried again within 15 minutes; tried after.
    expect(await runOptionVolumeCapture(options('2026-12-05T02:20:00Z'), state)).toEqual([]);
    const [again] = await runOptionVolumeCapture(options('2026-12-05T02:26:00Z'), state);
    expect(again?.day).toBe(NEXT);
    expect((await loadOptionVolumeDay(t.worker.db, NEXT))[0]?.callVolume).toBe(1000);
  });
});

describe('the stock volume', () => {
  const bar = (day: string, v: number) => ({ t: `${day}T05:00:00Z`, v });

  it('asks for the consolidated (SIP) daily bar', async () => {
    const asked: Record<string, unknown>[] = [];
    const client = {
      data: async (_path: string, query: Record<string, unknown>) => {
        asked.push(query);
        return { bars: { SPY: [bar(DAY, 71_234_567)], NKE: [bar('2026-12-02', 5)] } };
      },
    } as unknown as AlpacaClient;
    const got = await alpacaStockVolumes(client)(['SPY', 'NKE'], DAY);
    expect(asked[0]).toMatchObject({ feed: 'sip', timeframe: '1Day', adjustment: 'raw' });
    expect(got.get('SPY')).toEqual({ volume: 71_234_567, source: 'alpaca_sip' });
    expect(got.has('NKE')).toBe(false); // another day's bar is not this day's volume
  });

  it('falls back to IEX, labelled as such, when SIP is refused', async () => {
    const client = {
      data: async (_path: string, query: Record<string, unknown>) => {
        if (query.feed === 'sip')
          throw new AlpacaRequestError(
            403,
            42210000,
            'subscription does not permit querying recent SIP data',
          );
        return { bars: { SPY: [bar(DAY, 1_500_000)] } };
      },
    } as unknown as AlpacaClient;
    const got = await alpacaStockVolumes(client)(['SPY'], DAY);
    expect(got.get('SPY')).toEqual({ volume: 1_500_000, source: 'alpaca_iex' });
  });
});
