import {
  addSeedUnderlyings,
  getOptionScreenRun,
  listOptionScreenRuns,
  registerInstrument,
  saveOptionSignal,
  saveOptionSnapshot,
  type SnapshotRowInput,
} from '@tm/db';
import { createTestDatabase, type TestDatabase } from '@tm/db/testing';
import {
  addDays,
  IV_RV_SCREEN_ID,
  OPTION_SIGNAL_FIELDS,
  regularSession,
  type Bar,
  type OptionSignalValues,
} from '@tm/domain';
import Decimal from 'decimal.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ivRvScanFrom,
  runIvRvScan,
  scanIvRvDay,
  type IvRvScanOptions,
} from '../src/options/iv-rv-screen';
import type { MarketInputs } from '../src/options/market-inputs';

/**
 * The IV/RV premium-selling screen's daily scan (N644, ADR 0172) against a
 * real database: stored signal rows give the IV measures, bars give the calm
 * tests, the day's stored chain gives the Δ≈0.3 put; the output is stored
 * once per day and lists every symbol somewhere.
 */

let t: TestDatabase;
const ids: Record<string, string> = {};
const quiet = { info: () => undefined, warn: () => undefined };
const DAY = '2026-12-04'; // Friday, the first scanned day

const signalValues = (over: Partial<OptionSignalValues>): OptionSignalValues =>
  ({
    ...Object.fromEntries(OPTION_SIGNAL_FIELDS.map((f) => [f, null])),
    ...over,
  }) as OptionSignalValues;

async function signal(
  symbol: string,
  day: string,
  source: 'recorded' | 'rebuilt',
  over: Partial<OptionSignalValues>,
) {
  await saveOptionSignal(t.worker.db, {
    underlyingId: ids[symbol]!,
    asOfDate: day,
    values: signalValues(over),
    ivHistoryDays: 0,
    expiries: [],
    underlyingClose: 100,
    riskFreeRate: 0.04,
    dividendYield: 0,
    source,
    feed: source === 'rebuilt' ? 'alpaca_bars' : 'alpaca_indicative',
    computedAt: new Date(`${day}T22:00:00Z`),
  });
}

function put(expiry: string, strike: number, delta: number, bid: number, ask: number) {
  return {
    occSymbol: null,
    expiry,
    strike,
    right: 'put',
    bid,
    ask,
    last: null,
    volume: 1,
    openInterest: 10,
    iv: null,
    delta: null,
    gamma: null,
    vega: null,
    theta: null,
    rho: null,
    theo: null,
    ivCalc: null,
    deltaCalc: delta,
    gammaCalc: null,
  } satisfies SnapshotRowInput;
}

async function chain(symbol: string, rows: SnapshotRowInput[]) {
  await saveOptionSnapshot(t.worker.db, {
    underlyingId: ids[symbol]!,
    asOfDate: DAY,
    underlyingClose: 100,
    rows,
    source: 'alpaca',
    feed: 'alpaca_indicative',
    fileTimestamp: new Date(`${DAY}T21:44:00Z`),
    fetchedAt: new Date(`${DAY}T21:45:00Z`),
    dataVersion: 'test',
  });
}

/** Trading days up to DAY, oldest first. */
function sessions(n: number): string[] {
  const out: string[] = [];
  for (let d = DAY; out.length < n; d = addDays(d, -1)) if (regularSession(d)) out.unshift(d);
  return out;
}

/** Daily closes alternating ±`move` around 100: RV ≈ move × √252. */
function bars(days: string[], move: (i: number) => number): Bar[] {
  let close = 100;
  return days.map((d, i) => {
    close = close * (1 + (i % 2 === 0 ? 1 : -1) * move(i));
    const c = new Decimal(close);
    return {
      start: `${d}T14:30:00Z`,
      end: `${d}T21:00:00Z`,
      open: c,
      high: c,
      low: c,
      close: c,
      volume: new Decimal(1000),
    };
  });
}

const barDays = sessions(80);
const inputs: MarketInputs = {
  hasCloses: true,
  riskFreeRate: async () => 0.04,
  async dailyBars(u, _from, to) {
    // CALM: quiet lately (0.5% moves) after a livelier stretch (1.5%): RV20 < RV60, both under 25%.
    // LOUD: 3% moves lately after 1%: RV20 ≈ 48%, above RV60.
    const days = barDays.filter((d) => d <= to);
    if (u.symbol === 'LOUD') return bars(days, (i) => (i >= days.length - 20 ? 0.03 : 0.01));
    return bars(days, (i) => (i >= days.length - 20 ? 0.005 : 0.015));
  },
};

const options = (now: string, over: Partial<IvRvScanOptions> = {}): IvRvScanOptions => ({
  db: t.worker.db,
  inputs,
  logger: quiet,
  now: () => new Date(now),
  env: {},
  ...over,
});

const rich = {
  iv30: 0.3,
  iv_percentile_252d: 90,
  iv_rv_ratio: 1.6,
  term_structure: 0.95,
  skew_30d: 0.04,
};

beforeAll(async () => {
  t = await createTestDatabase();
  for (const symbol of ['CALM', 'LOUD', 'THIN', 'GAP', 'NOCHAIN', 'SHORT']) {
    ids[symbol] = await t.worker.db.transaction((tx) =>
      registerInstrument(tx, {
        assetClass: 'stock',
        symbol,
        venue: 'NYSE',
        displayName: symbol,
        provider: 'alpaca',
        providerId: `${symbol}-ivrv-test`,
      }),
    );
  }
  await addSeedUnderlyings(t.worker.db, Object.values(ids));
  // 125 rebuilt days before the scan day for everyone but SHORT (30 days).
  const history = sessions(126).slice(0, -1);
  for (const symbol of Object.keys(ids)) {
    const days = symbol === 'SHORT' ? history.slice(-30) : history;
    for (const d of days) await signal(symbol, d, 'rebuilt', { iv30: 0.2 });
  }
  await signal('CALM', DAY, 'recorded', rich);
  await signal('LOUD', DAY, 'recorded', rich);
  await signal('THIN', DAY, 'recorded', rich);
  await signal('GAP', DAY, 'recorded', { iv30: null }); // derived, but no IV30
  await signal('SHORT', DAY, 'recorded', { iv30: 0.25 });
  const good = [put('2026-12-31', 95, -0.31, 1.0, 1.2), put('2026-12-31', 90, -0.18, 0.4, 0.5)];
  await chain('CALM', good);
  await chain('LOUD', good);
  await chain('THIN', [put('2027-01-15', 95, -0.3, 1.0, 1.6)]); // 46% spread
  await chain('GAP', good);
  await chain('SHORT', good);
}, 120_000);

afterAll(async () => {
  await t?.drop();
});

describe('IV/RV screen scan', () => {
  it('waits until 20:30 New York on the scan day', () => {
    expect(new Date(ivRvScanFrom(DAY)!).toISOString()).toBe('2026-12-05T01:30:00.000Z');
    expect(ivRvScanFrom('2026-12-05')).toBeUndefined(); // Saturday
  });

  it('scans a day from the stored rows, bars and chain, and lists every symbol', async () => {
    const out = await scanIvRvDay(options('2026-12-05T02:00:00Z'), DAY);
    expect(out.universe).toBe(6);
    expect(out.qualifiers.map((r) => r.symbol)).toEqual(['CALM']);
    const calm = out.qualifiers[0]!;
    // The stored measures, as strategies see them.
    expect(calm).toMatchObject({
      iv30: 0.3,
      ivPercentile: 90,
      ivRvRatio: 1.6,
      termStructure: 0.95,
    });
    expect(calm.rv20!).toBeLessThan(calm.rv60!);
    expect(calm.ivDays).toEqual({ recorded: 1, rebuilt: 125 });
    expect(calm.put).toMatchObject({ found: true, strike: 95, delta: -0.31 });
    expect(out.nearMisses.map((r) => [r.symbol, r.failed])).toEqual([['THIN', ['tradeable']]]);
    expect(out.unranked.map((r) => [r.symbol, r.ivDays])).toEqual([
      ['SHORT', { recorded: 1, rebuilt: 30 }],
    ]);
    expect(out.noReading.map((r) => [r.symbol, r.reason])).toEqual([
      ['GAP', 'chain stored and signal row derived, but IV30 is empty'],
      ['NOCHAIN', `no chain stored for ${DAY}`],
    ]);
    // LOUD fails both calm tests: neither a qualifier nor a near miss, but counted.
    expect(out.ranked).toBe(3);
    expect(out.passCounts.rv20).toBe(2);

    const stored = await getOptionScreenRun(t.worker.db, IV_RV_SCREEN_ID, DAY);
    expect(stored?.output.qualifiers.map((r) => r.symbol)).toEqual(['CALM']);
    expect(stored?.output.limitations).toHaveLength(3);
    expect(stored?.output.settings.thresholds.maxPutSpreadPct).toBe(30);
  });

  it('scans each due day once, and never under the production profile', async () => {
    await t.ownerSql`delete from option_screen_run`;
    expect(
      await runIvRvScan(
        options('2026-12-05T02:00:00Z', { env: { DEPLOY_PROFILE: 'production' } }),
        {
          failedAt: new Map(),
        },
      ),
    ).toEqual([]);
    expect(await listOptionScreenRuns(t.worker.db, IV_RV_SCREEN_ID)).toEqual([]);

    const state = { failedAt: new Map<string, number>() };
    expect(await runIvRvScan(options('2026-12-05T01:00:00Z'), state)).toEqual([]); // before 20:30
    const first = await runIvRvScan(options('2026-12-05T02:00:00Z'), state);
    expect(first.map((o) => o.scanDate)).toEqual([DAY]);
    expect(await runIvRvScan(options('2026-12-06T02:00:00Z'), state)).toEqual([]); // stored
    const list = await listOptionScreenRuns(t.worker.db, IV_RV_SCREEN_ID);
    expect(list).toMatchObject([
      {
        scanDate: DAY,
        universe: 6,
        ranked: 3,
        qualifiers: 1,
        nearMisses: 1,
        unranked: 1,
        noReading: 2,
      },
    ]);
  });
});
