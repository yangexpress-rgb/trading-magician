import Decimal from 'decimal.js';
import {
  abnormalVolume,
  closeLocation,
  regularSession,
  tradingDays,
  type Bar,
  type BarRequest,
  type HistoricalDataProvider,
} from '@tm/domain';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fillAbnormalVolume, fillCloseLocationFromRatios } from '../src/flow-fill';
import { registerInstrument } from '../src/instruments';
import { ROWS_FACTOR } from '../src/patterns';
import { factorCoverage, factorSnapshots } from '../src/schema';
import { createTestDatabase, type TestDatabase } from './harness';

/**
 * The flow signals historical fill (brief v0.2 §5, N558, ADR 0152): only
 * rows without the key gain it, nothing stored changes, coverage follows,
 * values are point in time, and a split inside the window doesn't move the
 * factor (check 8, against the stored-basis bars).
 */

let t: TestDatabase;
let ids: string[] = [];

const DAYS = tradingDays('2024-01-02', '2024-08-30');
const SPLIT = '2024-06-10';
const FIRST_ROW = DAYS[60] as string;

/** A deterministic daily series per instrument; `raw` is unadjusted around a 10:1 split. */
function series(k: number, raw = false) {
  let x = 7 + k;
  const rand = () => (x = (x * 16807) % 2147483647) / 2147483647;
  let price = 100 + k * 10;
  return DAYS.map((d, i) => {
    price *= 1 + (rand() - 0.5) * 0.04;
    const before = raw && k === 0 && d < SPLIT;
    const scale = before ? 10 : 1;
    const flat = k === 1 && i === 100; // a zero-range day
    const high = flat ? price : price * (1.01 + rand() * 0.01);
    const low = flat ? price : price * (0.99 - rand() * 0.01);
    const close = flat ? price : low + (high - low) * rand();
    // Instrument 0 trades 10× the shares after its 10:1 split; adjusted volumes restate the days before.
    const volume = Math.round(1_000 + rand() * 900) * (k === 0 && (d >= SPLIT || !raw) ? 10 : 1);
    return {
      d,
      open: price * scale,
      high: high * scale,
      low: low * scale,
      close: close * scale,
      volume,
    };
  });
}

function toBars(rows: ReturnType<typeof series>): Bar[] {
  return rows.map((r) => {
    const s = regularSession(r.d)!;
    return {
      start: s.open,
      end: s.close,
      open: new Decimal(r.open),
      high: new Decimal(r.high),
      low: new Decimal(r.low),
      close: new Decimal(r.close),
      volume: new Decimal(r.volume),
    };
  });
}

function provider(poisonAfter?: string, asked: BarRequest[] = []): HistoricalDataProvider {
  return {
    id: 'test',
    intervals: ['1d'],
    getBars: async (req) => {
      asked.push(req);
      const k = ids.indexOf(req.instrumentId);
      const bars = toBars(series(k)).filter((b) => {
        const d = b.end.slice(0, 10);
        return d >= req.from && d <= req.to;
      });
      return {
        bars: bars.map((b) =>
          poisonAfter && b.end.slice(0, 10) > poisonAfter
            ? { ...b, volume: b.volume.times(1000), high: b.high.times(3) }
            : b,
        ),
        dataVersion: 'test',
        warnings: [],
      };
    },
  };
}

/** Stores rows as the snapshot job did before P0: ratios, other factors, no flow keys. */
async function seed() {
  for (const [k, id] of ids.entries()) {
    const rows = series(k);
    const values: (typeof factorSnapshots.$inferInsert)[] = [];
    for (let i = 60; i < rows.length; i++) {
      const r = rows[i]!;
      const p = rows[i - 1]!.close;
      const v: Record<string, number> = { volume_ratio_60: 1 + i / 1000 };
      // One row already carries both keys from the daily job (after P0): they must stay.
      if (k === 2 && i === 150) Object.assign(v, { close_location: 0.123, abnormal_volume: 9.87 });
      values.push({
        asOf: r.d,
        instrumentId: id,
        values: v,
        // The first stored row of instrument 2 has no previous close.
        closeRet: k === 2 && i === 60 ? null : r.close / p - 1,
        highRel: k === 2 && i === 60 ? null : r.high / p - 1,
        lowRel: k === 2 && i === 60 ? null : r.low / p - 1,
        catalogueVersion: 1,
      });
    }
    await t.owner.db.insert(factorSnapshots).values(values);
  }
  const counts = new Map<string, number>();
  for (let k = 0; k < ids.length; k++)
    for (let i = 60; i < DAYS.length; i++) counts.set(DAYS[i]!, (counts.get(DAYS[i]!) ?? 0) + 1);
  await t.owner.db
    .insert(factorCoverage)
    .values([
      ...[...counts].map(([asOf, known]) => ({ factor: ROWS_FACTOR, asOf, known })),
      { factor: 'close_location', asOf: DAYS[150]!, known: 1 },
      { factor: 'abnormal_volume', asOf: DAYS[150]!, known: 1 },
    ]);
}

const rows = async () =>
  (
    await t.owner.db
      .select({
        asOf: factorSnapshots.asOf,
        id: factorSnapshots.instrumentId,
        values: factorSnapshots.values,
      })
      .from(factorSnapshots)
  )
    .map((r) => ({ ...r, k: ids.indexOf(r.id), values: r.values as Record<string, number> }))
    .sort((a, b) => a.asOf.localeCompare(b.asOf) || a.k - b.k);

const coverage = async (factor: string) =>
  new Map(
    (
      await t.owner.db
        .select({ asOf: factorCoverage.asOf, known: factorCoverage.known })
        .from(factorCoverage)
        .where(sql`${factorCoverage.factor} = ${factor}`)
    ).map((r) => [r.asOf, r.known]),
  );

beforeAll(async () => {
  t = await createTestDatabase();
  ids = [];
  for (const symbol of ['FSPLIT', 'FFLAT', 'FKEEP'])
    ids.push(
      await t.owner.db.transaction((tx) =>
        registerInstrument(tx, {
          assetClass: 'stock',
          symbol,
          venue: 'NYSE',
          displayName: symbol,
          provider: 'alpaca',
          providerId: `${symbol}-test`,
        }),
      ),
    );
  await seed();
}, 60_000);

afterAll(async () => {
  await t?.drop();
});

describe('flow fill (brief v0.2 §5)', () => {
  const refs = async (list: readonly string[]) =>
    new Map(
      list.map((id) => [id, { symbol: `S${ids.indexOf(id)}`, assetClass: 'stock', lotSize: '1' }]),
    );

  it('close_location from the stored ratios, in date batches, as the worker login', async () => {
    let after: string | null = null;
    let passes = 0;
    for (;;) {
      const r = await fillCloseLocationFromRatios(t.worker.db, { after, maxDates: 40 });
      passes++;
      after = r.through;
      if (r.pending === 0) break;
    }
    expect(passes).toBeGreaterThan(1);
    for (const r of await rows()) {
      const i = DAYS.indexOf(r.asOf);
      const bar = series(r.k)[i]!;
      if (r.k === 2 && i === 150) expect(r.values.close_location).toBe(0.123);
      else if ((r.k === 2 && i === 60) || (r.k === 1 && i === 100))
        expect(r.values.close_location).toBeUndefined();
      else
        // Check 6's second half: the ratio derivation equals the raw-bar formula.
        expect(r.values.close_location).toBeCloseTo(
          closeLocation(bar.close, bar.high, bar.low) as number,
          12,
        );
      expect(r.values.volume_ratio_60).toBe(1 + i / 1000);
    }
    // Coverage grew by exactly the rows that gained the key.
    const known = (await rows()).filter((r) => r.values.close_location !== undefined).length;
    const cov = [...(await coverage('close_location')).values()].reduce((a, b) => a + b, 0);
    expect(cov).toBe(known);
    // A repeat changes nothing.
    const again = await fillCloseLocationFromRatios(t.worker.db, {});
    expect(again.rows).toBe(0);
  });

  it('abnormal_volume from refetched bars: point in time, split-safe, never overwriting', async () => {
    const asked: BarRequest[] = [];
    const r = await fillAbnormalVolume({
      db: t.worker.db,
      history: provider(undefined, asked),
      refs,
      batchSize: 2,
      maxBatches: 5,
    });
    expect(r.instruments).toBe(3);
    expect(r.pending).toBe(0);
    // Same adjustment and session as the snapshot job; warm-up before the first row.
    for (const q of asked) {
      expect(q).toMatchObject({
        interval: '1d',
        adjustment: 'split_and_dividend',
        session: 'regular',
      });
      expect(q.from < FIRST_ROW).toBe(true);
    }
    const stored = await rows();
    for (const row of stored) {
      const i = DAYS.indexOf(row.asOf);
      const vols = series(row.k).map((b) => b.volume);
      if (row.k === 2 && i === 150) expect(row.values.abnormal_volume).toBe(9.87);
      else expect(row.values.abnormal_volume).toBeCloseTo(abnormalVolume(vols, i) as number, 12);
    }
    const known = stored.filter((x) => x.values.abnormal_volume !== undefined).length;
    const cov = [...(await coverage('abnormal_volume')).values()].reduce((a, b) => a + b, 0);
    expect(cov).toBe(known);

    // Check 8: on days whose window straddles the 10:1 split, the filled values equal the
    // factor worked out independently from unadjusted bars restated by the split ratio.
    const raw = series(0, true);
    const restated = raw.map((b) => (b.d < SPLIT ? b.volume * 10 : b.volume));
    const splitAt = DAYS.indexOf(SPLIT);
    const straddling = stored.filter((x) => {
      const i = DAYS.indexOf(x.asOf);
      return x.k === 0 && i >= splitAt && i < splitAt + 50;
    });
    expect(straddling.length).toBe(50);
    for (const x of straddling)
      expect(x.values.abnormal_volume).toBeCloseTo(
        abnormalVolume(restated, DAYS.indexOf(x.asOf)) as number,
        12,
      );
    // And unadjusted volumes would have shown a false ~10× spike: the test can fail.
    const first = straddling.find((x) => x.asOf === SPLIT)!;
    const unadjusted = abnormalVolume(
      raw.map((b) => b.volume),
      splitAt,
    ) as number;
    expect(unadjusted / first.values.abnormal_volume!).toBeGreaterThan(5);

    const again = await fillAbnormalVolume({
      db: t.worker.db,
      history: provider(),
      refs,
      maxBatches: 5,
    });
    expect(again.rows).toBe(0);
  });

  it('no lookahead: bars after a row’s date never reach its value (check 2, fill path)', async () => {
    // Recompute instrument 1 with every bar after T poisoned, then compare up to T.
    const T = DAYS[120] as string;
    const before = (await rows()).filter((r) => r.k === 1 && r.asOf <= T);
    await t.owner.db.execute(
      sql`update factor_snapshot set "values" = "values" - 'abnormal_volume' where instrument_id = ${ids[1]}`,
    );
    await fillAbnormalVolume({
      db: t.worker.db,
      history: provider(T),
      refs,
      batchSize: 3,
    });
    const after = (await rows()).filter((r) => r.k === 1 && r.asOf <= T);
    expect(after.map((r) => [r.asOf, r.values.abnormal_volume])).toEqual(
      before.map((r) => [r.asOf, r.values.abnormal_volume]),
    );
  });
});
