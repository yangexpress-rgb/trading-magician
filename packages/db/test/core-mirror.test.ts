import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { instrumentRefs } from '../src/backtests';
import {
  CORE_MIRROR_CHAIN_ROWS,
  CORE_MIRROR_PAGE,
  MirrorRequestRefused,
  type MirrorOptionChainRow,
  type MirrorChainDayCount,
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
import { saveSentimentDays } from '../src/sentiment';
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

  it('pages the index histories one index at a time, an unreadable one by its error (N834)', async () => {
    await saveSentimentDays(
      t.owner.db,
      [
        {
          date: '2024-06-12',
          score: 45,
          rating: 'neutral',
          knownAt: '2024-06-12T22:00:00.000Z',
        },
      ],
      { fetchedAt: new Date('2024-06-12T22:00:00Z'), via: 'backfill' },
    );
    const asked: string[] = [];
    const indexHistory = async (id: string) => {
      asked.push(id);
      if (id === 'SPX') throw new Error('CBOE answered 503 for SPX');
      return {
        days: [{ date: '2024-06-12', open: '1.5', high: '2', low: '1', close: '1.75' }],
        digest: `file-${id}`,
        source: 'cboe' as const,
        skipped: 1,
        closeOnly: false,
        fredByDesign: id === 'NDX',
      };
    };
    const rows = [];
    let cursor: string | undefined;
    do {
      const page = await readCoreMirrorPage(
        t.worker.db,
        { dataset: 'index_history', ...(cursor ? { cursor } : {}) },
        { indexHistory },
      );
      expect(page.count).toBe(1);
      rows.push(...page.rows);
      cursor = page.next ?? undefined;
    } while (cursor);
    expect(asked).toEqual(['VIX', 'SPX', 'NDX']);
    expect(rows).toEqual([
      {
        symbol: 'VIX',
        kind: 'file',
        digest: 'file-VIX',
        source: 'cboe',
        skipped: 1,
        closeOnly: false,
        fredByDesign: false,
        days: [['2024-06-12', '1.5', '2', '1', '1.75']],
      },
      { symbol: 'SPX', kind: 'error', error: 'CBOE answered 503 for SPX' },
      expect.objectContaining({ symbol: 'NDX', kind: 'file', fredByDesign: true }),
      {
        symbol: 'FNG',
        kind: 'platform',
        days: [
          {
            date: '2024-06-12',
            score: '45',
            rating: 'neutral',
            knownAt: '2024-06-12T22:00:00.000Z',
          },
        ],
      },
    ]);
    await expect(read({ dataset: 'index_history' })).rejects.toBeInstanceOf(MirrorRequestRefused);
    await expect(
      readCoreMirrorPage(
        t.worker.db,
        { dataset: 'index_history', cursor: 'NOPE' },
        { indexHistory },
      ),
    ).rejects.toBeInstanceOf(MirrorRequestRefused);
  });

  it('pages recorded option chains by underlying-day, whole days only (N818)', async () => {
    const db = t.owner.db;
    // Three underlyings × two days; MIRB's second day has three contracts.
    for (const [i, id] of ids.entries()) {
      for (const [d, day] of ['2025-12-01', '2025-12-02'].entries()) {
        const strikes = i === 1 && d === 1 ? [100, 105, 110] : [100, 105];
        for (const strike of strikes) {
          const [c] = await db.execute<{ id: string }>(sql`
            insert into option_contract (underlying_id, expiry, strike, "right", occ_symbol)
            values (${id}::uuid, '2026-01-16', ${String(strike)}, 'call',
                    ${`${SYMBOLS[i]}260116C00${strike}000`})
            on conflict (underlying_id, expiry, strike, "right") do update set last_seen_at = now()
            returning id::text`);
          await db.execute(sql`
            insert into option_chain_snapshot (contract_id, underlying_id, as_of_date, underlying_close,
              bid, ask, volume, open_interest, iv, source, feed, file_timestamp, fetched_at, data_version)
            values (${c!.id}::uuid, ${id}::uuid, ${day}::date, '101.5', ${String(strike / 50)},
              ${String(strike / 50 + 0.1)}, ${strike}, 10, '0.25', 'alpaca',
              ${i === 2 ? 'cboe' : 'opra'}, '2025-12-01T21:00:00Z', now() - interval '1 day',
              ${`v-${day}`})`);
        }
      }
    }
    const pages = await walk({ dataset: 'option_chains', limit: 2 });
    expect(pages.length).toBe(3);
    expect(pages.every((p) => p.count <= 2 && p.mode === 'full')).toBe(true);
    const days = rowsOf<MirrorOptionChainRow>(pages);
    // Every underlying-day once, in (day, underlying) order, with all its contracts.
    expect(days.map((d) => `${d.asOfDate}|${d.symbol}`)).toEqual(
      [...ids.entries()]
        .flatMap(([i, id]) =>
          ['2025-12-01', '2025-12-02'].map((day) => ({ day, id, symbol: SYMBOLS[i]! })),
        )
        .sort((a, b) => (a.day + a.id < b.day + b.id ? -1 : 1))
        .map((x) => `${x.day}|${x.symbol}`),
    );
    const mirb = days.find((d) => d.symbol === 'MIRB' && d.asOfDate === '2025-12-02')!;
    expect(mirb.contracts.map((c) => [c[0], c[2], c[4], c[7]])).toEqual([
      ['MIRB260116C00100000', '100', '2', 100],
      ['MIRB260116C00105000', '105', '2.1', 105],
      ['MIRB260116C00110000', '110', '2.2', 110],
    ]);
    expect(mirb).toMatchObject({ feed: 'opra', source: 'alpaca', underlyingClose: '101.5' });
    expect(days.find((d) => d.symbol === 'MIRC')!.feed).toBe('cboe');
    expect(CORE_MIRROR_CHAIN_ROWS).toBeGreaterThan(1000);

    // Changed: only days fetched since (and the resend window before it).
    const later = new Date(Date.now() + 60_000).toISOString();
    await db.execute(sql`
      update option_chain_snapshot set fetched_at = now() + interval '2 minutes'
      where underlying_id = ${ids[0]!}::uuid and as_of_date = '2025-12-02'`);
    const changed = await walk({ dataset: 'option_chains', updatedSince: later });
    expect(changed[0]!.mode).toBe('changed');
    expect(rowsOf<MirrorOptionChainRow>(changed).map((d) => `${d.asOfDate}|${d.symbol}`)).toEqual([
      '2025-12-02|MIRA',
    ]);
    await expect(read({ dataset: 'option_chains', cursor: ids[0]! })).rejects.toBeInstanceOf(
      MirrorRequestRefused,
    );

    // N991: the count per underlying and day, which says what a copy lacks, and only those days.
    const counts = await walk({ dataset: 'option_chain_days', limit: 4 });
    expect(counts.length).toBe(2);
    const fresh = rowsOf<MirrorOptionChainRow>(await walk({ dataset: 'option_chains' }));
    expect(rowsOf<MirrorChainDayCount>(counts)).toEqual(
      fresh.map((d) => [d.asOfDate, d.underlyingId, d.contracts.length, d.fetchedAt]),
    );
    const two: [string, string][] = [
      ['2025-12-01', ids[2]!],
      ['2025-12-02', ids[1]!],
    ];
    const named = await walk({ dataset: 'option_chains', days: two, limit: 1 });
    expect(named.length).toBe(2);
    expect(rowsOf<MirrorOptionChainRow>(named)).toEqual(
      fresh.filter((d) => two.some(([day, id]) => d.asOfDate === day && d.underlyingId === id)),
    );
  });
});
