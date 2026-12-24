import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { instrumentRefs } from '../src/backtests';
import {
  CORE_MIRROR_PAGE,
  MirrorRequestRefused,
  readCoreMirrorPage,
  type CoreMirrorAnswer,
  type CoreMirrorRequest,
} from '../src/core-mirror';
import { FETCH_REQUESTS } from '../src/companion-fetch';
import {
  insertDeal,
  loadEventData,
  loadRateSeries,
  loadRates,
  saveCalendar,
  saveEarningsRelease,
  saveRates,
} from '../src/events';
import { loadFundamentals, saveFundamentals } from '../src/fundamentals';
import { loadMlPredictions } from '../src/ml';
import { loadOptionSignals } from '../src/options';
import { instruments } from '../src/schema';
import { loadShortInterest } from '../src/short-interest';
import { createTestDatabase, type TestDatabase } from './harness';
import { RATE_SERIES } from '@tm/domain';

/**
 * The mirror of Core's non-bar inputs for the Mac Studio store (ADR 0223,
 * N816): each page equals what the back test's own loaders return, pages
 * cover the dataset once, and a changed pull lists only what moved.
 */

let t: TestDatabase;
let ids: string[];
const SYMBOLS = ['MIRA', 'MIRB', 'MIRC'];

const read = (request: CoreMirrorRequest) => readCoreMirrorPage(t.worker.db, request);

/** Every page of a pull, following `next`. */
async function walk(request: CoreMirrorRequest): Promise<CoreMirrorAnswer[]> {
  const pages: CoreMirrorAnswer[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 1000; i += 1) {
    const page = await read({ ...request, ...(cursor ? { cursor } : {}) });
    pages.push(page);
    if (!page.next) return pages;
    cursor = page.next;
  }
  throw new Error('the pull never ended');
}

beforeAll(async () => {
  t = await createTestDatabase();
  const db = t.owner.db;
  const rows = await db
    .insert(instruments)
    .values(
      SYMBOLS.map((symbol) => ({
        assetClass: 'stock' as const,
        symbol,
        venue: 'XNAS',
        currency: 'USD',
        displayName: `${symbol} Inc`,
        tickSize: '0.01',
        shortable: true,
      })),
    )
    .returning({ id: instruments.id });
  ids = rows.map((r) => r.id);
  for (const [i, symbol] of SYMBOLS.entries()) {
    await saveEarningsRelease(db, {
      symbol,
      cik: String(900_000 + i),
      fiscalQuarterEnd: '2025-09-30',
      announcedAt: '2025-10-28T20:05:00Z',
      announcedDate: '2025-10-28',
      timeKnown: true,
      reportedEps: 1.25 + i,
      accession: `0000900000-25-00000${i}`,
      filingUrl: 'https://www.sec.gov/x',
    });
  }
  await saveCalendar(
    db,
    'fmp',
    [{ symbol: 'MIRA', date: '2026-01-28', timeHint: 'amc', estimatedEps: 1.4 }],
    new Date('2025-12-01T00:00:00Z'),
  );
  await insertDeal(db, {
    targetSymbol: 'MIRB',
    targetCik: '900001',
    targetName: 'MIRB Inc',
    acquirerName: 'Buyer Co',
    announcedDate: '2025-11-03',
    announcedAt: '2025-11-03T12:00:00Z',
    offerPrice: 42.5,
    consideration: 'cash',
    sourceFilingUrl: 'https://www.sec.gov/y',
    accession: '0000900001-25-000100',
    confidence: 'high',
    parseNote: null,
    source: 'recorded',
  });
  await saveRates(
    db,
    [
      { date: '2025-12-01', rate: 0.0421 },
      { date: '2025-12-02', rate: 0.0419 },
    ],
    '2016-01-01',
  );
  for (const [i, id] of ids.entries()) {
    await db.execute(sql`
      insert into short_interest (instrument_id, settlement_date, available_date, symbol, short_shares)
      values (${id}::uuid, '2025-11-14', '2025-11-25', ${SYMBOLS[i]!}, ${String(1_000_000 * (i + 1))})`);
    for (const day of ['2025-12-01', '2025-12-02']) {
      await db.execute(sql`
        insert into option_daily_signal (underlying_id, as_of_date, iv30, source, feed, computed_at)
        values (${id}::uuid, ${day}::date, ${0.3 + i / 100}, 'recorded', 'opra', now())`);
    }
  }
  for (const [i, symbol] of SYMBOLS.entries()) {
    await saveFundamentals(
      db,
      { cik: 900_000 + i, symbol, syncedAt: new Date('2025-12-01T00:00:00Z'), status: 'ok' },
      [
        {
          field: 'revenue_ttm',
          value: String(1e9 * (i + 1)),
          periodEnd: '2025-09-30',
          availableFrom: '2025-10-29T21:00:00.000Z',
          accession: `0000900000-25-10000${i}`,
          form: '10-Q',
        },
      ] as never,
    );
  }
  const [model] = await db.execute<{ id: string }>(
    sql`select id::text from ml_model where model_key = 'mf-ranker-ridge'`,
  );
  const [run] = await db.execute<{ id: string }>(sql`
    insert into ml_model_run (model_id, run_no, prediction_date, training_start, training_end,
      max_label_end, rows_trained, cross_sections, hyperparams, coefficients, code_version)
    values (${model!.id}::uuid, 900, '2025-11-28', '2016-01-29', '2025-10-31', '2025-10-31',
      100, 10, '{}'::jsonb, '{}'::jsonb, 'test')
    returning id::text`);
  for (const [i, id] of ids.entries()) {
    await db.execute(sql`
      insert into ml_prediction (model_run_id, instrument_id, as_of, score)
      values (${run!.id}::uuid, ${id}::uuid, '2025-11-28', ${i / 10})`);
  }
});

afterAll(async () => {
  await t?.drop();
});

const rowsOf = <T>(pages: CoreMirrorAnswer[]) => pages.flatMap((p) => p.rows as T[]);

describe('Core mirror for the Studio store (N816)', () => {
  it('takes the request shape the companion sends', () => {
    expect(FETCH_REQUESTS.core_mirror.safeParse({ dataset: 'earnings' }).success).toBe(true);
    expect(
      FETCH_REQUESTS.core_mirror.safeParse({
        dataset: 'option_signals',
        cursor: ids?.[0] ?? '00000000-0000-4000-8000-000000000001',
        updatedSince: '2026-12-23T02:00:00Z',
        limit: 5,
      }).success,
    ).toBe(true);
    expect(FETCH_REQUESTS.core_mirror.safeParse({ dataset: 'bars' }).success).toBe(false);
  });

  it('pages earnings as loadEventData gives them to a back test', async () => {
    const pages = await walk({ dataset: 'earnings', limit: 1 });
    expect(pages.length).toBeGreaterThanOrEqual(3);
    expect(pages[0]!.total).toBe(pages.reduce((n, p) => n + p.count, 0));
    expect(pages.every((p) => p.mode === 'full' && p.format === 1)).toBe(true);
    const got = new Map(rowsOf<[string, { earnings: unknown[]; calendar: unknown[] }]>(pages));
    const want = await loadEventData(
      t.worker.db,
      new Map(ids.map((id) => [id, new Set(['earnings.sue_ts'])])),
    );
    for (const id of ids) {
      expect(got.get(id)).toEqual({
        earnings: want.earnings.get(id) ?? [],
        calendar: want.calendar.get(id) ?? [],
      });
    }
    expect(got.get(ids[0]!)!.calendar).toHaveLength(1);
  });

  it('pages deals, short interest and option signals as the back test reads them', async () => {
    const deals = await walk({ dataset: 'deals' });
    const wantDeals = await loadEventData(
      t.worker.db,
      new Map(ids.map((id) => [id, new Set(['deals.spread'])])),
    );
    expect(new Map(rowsOf<[string, unknown]>(deals)).get(ids[1]!)).toEqual(
      wantDeals.deals.get(ids[1]!),
    );
    expect(deals[0]!.meta?.dealsFrom ?? null).toEqual(wantDeals.dealsFrom ?? null);

    const short = new Map(rowsOf<[string, unknown]>(await walk({ dataset: 'short_interest' })));
    const wantShort = await loadShortInterest(t.worker.db, ids);
    for (const id of ids) expect(short.get(id)).toEqual(wantShort.get(id));

    const signals = await walk({ dataset: 'option_signals', limit: 2 });
    expect(signals.every((p) => p.count <= 2)).toBe(true);
    const got = new Map(rowsOf<[string, unknown[]]>(signals));
    const want = await loadOptionSignals(t.worker.db, ids);
    for (const id of ids) {
      expect(got.get(id)).toEqual(want.get(id));
      expect(got.get(id)).toHaveLength(2);
    }
  });

  it('sends rates and the FRED series whole, in one page', async () => {
    const [page] = await walk({ dataset: 'rates' });
    const rows = page!.rows as { rates: unknown; rateSeries: [string, unknown][] }[];
    expect(page!.next).toBeNull();
    expect(rows[0]!.rates).toEqual(await loadRates(t.worker.db));
    expect(new Map(rows[0]!.rateSeries)).toEqual(
      await loadRateSeries(
        t.worker.db,
        RATE_SERIES.map((s) => s.metric),
      ),
    );
    await expect(read({ dataset: 'rates', cursor: 'x' })).rejects.toBeInstanceOf(
      MirrorRequestRefused,
    );
  });

  it('pages filings by company, as stored and as loadFundamentals reads them', async () => {
    const pages = await walk({ dataset: 'fundamentals', limit: 2 });
    const rows = rowsOf<{ cik: number; symbol: string; observations: unknown }>(pages);
    const stored = await loadFundamentals(t.worker.db, [900_000, 900_001, 900_002]);
    for (const [i, symbol] of SYMBOLS.entries()) {
      const row = rows.find((r) => r.cik === 900_000 + i);
      expect(row?.symbol).toBe(symbol);
      expect(row?.observations).toEqual(stored.get(900_000 + i));
    }
    expect(new Set(rows.map((r) => r.cik)).size).toBe(rows.length);
  });

  it('pages ML predictions per model and instrument, active runs only', async () => {
    const pages = await walk({ dataset: 'ml_predictions', limit: 2 });
    const rows = rowsOf<[string, string, unknown]>(pages).filter(
      ([key]) => key === 'mf-ranker-ridge',
    );
    const want = (
      await loadMlPredictions(t.worker.db, new Map([['mf-ranker-ridge', new Set(ids)]]))
    ).get('mf-ranker-ridge')!;
    for (const id of ids) expect(rows.find(([, i]) => i === id)?.[2]).toEqual(want.get(id));
    expect(pages[0]!.meta?.models?.some((m) => m.modelKey === 'mf-ranker-ridge')).toBe(true);
  });

  it('mirrors instruments with the back test’s refs, and membership in key order', async () => {
    const pages = await walk({ dataset: 'instruments', limit: 50 });
    const rows = rowsOf<{ id: string; symbol: string; ref: unknown; isDemo: boolean }>(pages);
    expect(rows.length).toBe(pages[0]!.total);
    const refs = await t.worker.db.transaction((tx) => instrumentRefs(tx, ids));
    for (const id of ids) expect(rows.find((r) => r.id === id)?.ref).toEqual(refs.get(id));
    expect([...rows.map((r) => r.id)].sort()).toEqual(rows.map((r) => r.id));

    await t.owner.db.execute(sql`
      insert into group_membership_period (group_id, symbol, instrument_id, from_date, to_date, source)
      values ('sp500', 'MIRA', ${ids[0]!}::uuid, '2018-01-02', null, 'test'),
             ('sp500', 'MIRB', ${ids[1]!}::uuid, '2018-01-02', '2020-03-02', 'test')`);
    const members = await walk({ dataset: 'group_membership', limit: 1 });
    const periods = rowsOf<{ symbol: string }>(members);
    expect(periods.length).toBe(members[0]!.total);
    expect(periods.filter((p) => p.symbol.startsWith('MIR'))).toHaveLength(2);
    await expect(
      read({ dataset: 'group_membership', cursor: 'not-a-cursor' }),
    ).rejects.toBeInstanceOf(MirrorRequestRefused);
  });

  it('lists only what changed since the last pull, and stamps each page', async () => {
    const first = await read({ dataset: 'short_interest' });
    expect(Date.parse(first.nextUpdatedSince)).toBeLessThan(Date.parse(first.asOf));
    const later = new Date(Date.parse(first.asOf) + 60_000).toISOString();
    const none = await read({ dataset: 'short_interest', updatedSince: later });
    expect(none).toMatchObject({ mode: 'changed', count: 0, next: null, rows: [] });
    const rates = await read({ dataset: 'rates', updatedSince: later });
    expect(rates).toMatchObject({ mode: 'changed', count: 0 });

    await t.owner.db.execute(sql`
      update short_interest set short_shares = 7, recorded_at = now() + interval '2 minutes'
      where instrument_id = ${ids[2]!}::uuid`);
    const moved = await read({ dataset: 'short_interest', updatedSince: later });
    expect(moved.mode).toBe('changed');
    expect(moved.rows).toEqual([
      [ids[2], (await loadShortInterest(t.worker.db, [ids[2]!])).get(ids[2]!)],
    ]);
    expect(moved.digest).toMatch(/^[0-9a-f]{64}$/);
    expect((await read({ dataset: 'short_interest', updatedSince: later })).digest).toBe(
      moved.digest,
    );
  });

  it('keeps pages within the dataset’s bound and refuses a cursor of another kind', async () => {
    const page = await read({ dataset: 'option_signals', limit: 5000 });
    expect(page.count).toBeLessThanOrEqual(CORE_MIRROR_PAGE.option_signals);
    await expect(read({ dataset: 'earnings', cursor: '12345' })).rejects.toBeInstanceOf(
      MirrorRequestRefused,
    );
    await expect(read({ dataset: 'fundamentals', cursor: ids[0]! })).rejects.toBeInstanceOf(
      MirrorRequestRefused,
    );
  });
});
