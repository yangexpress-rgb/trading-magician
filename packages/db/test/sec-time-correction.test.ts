import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_FOLDER } from '../src/migrate';
import {
  dealEvents,
  dealStatusHistory,
  earningsReleases,
  earningsSue,
  fundamentalCompanies,
  fundamentalObservations,
  secTimeCorrection,
} from '../src/schema';
import { createTestDatabase, type TestDatabase } from './harness';

/**
 * Migration 0188 (N797): stored SEC acceptance times were EDGAR's UTC clock
 * read as New York wall time. The migration reads each back as UTC, leaves
 * the 17:30 filing-date stand-ins alone, and keeps a row it can't correct.
 */
let t: TestDatabase;

/** Re-runs the migration's data statements (the table itself already exists). */
async function correct() {
  const text = readFileSync(join(MIGRATIONS_FOLDER, '0188_sec_acceptance_utc.sql'), 'utf8');
  const statements = text.split('--> statement-breakpoint').slice(1);
  await t.owner.db.transaction(async (tx) => {
    for (const s of statements) await tx.execute(sql.raw(s));
  });
}

// Apple's 2026-07-30 results 8-K: EDGAR gave 20:30:28Z (16:30:28 New York);
// read as New York wall time it was stored as 00:30:28Z the next day.
const APPLE_STORED = new Date('2026-07-31T00:30:28Z');
const APPLE_TRUE = new Date('2026-07-30T20:30:28Z');

beforeAll(async () => {
  t = await createTestDatabase({ seedLibrary: false });
  const db = t.owner.db;
  await db.insert(earningsReleases).values({
    symbol: 'AAPL',
    cik: '320193',
    fiscalQuarterEnd: '2026-06-27',
    announcedAt: APPLE_STORED,
    announcedDate: '2026-07-30',
    accession: '0000320193-26-000001',
    filingUrl: 'https://www.sec.gov/x',
  });
  await db.insert(earningsReleases).values([
    {
      // Unknown time: the 17:30 stand-in stays.
      symbol: 'ZZZ',
      cik: '1',
      fiscalQuarterEnd: '2026-06-30',
      announcedAt: new Date('2026-08-05T21:30:00Z'),
      announcedDate: '2026-08-05',
      timeKnown: false,
      accession: 'z-1',
      filingUrl: 'https://www.sec.gov/z',
    },
    {
      // Stored 07:30 New York; read back as UTC it would be 03:30 New York,
      // before EDGAR opens, so it is kept as it was.
      symbol: 'YYY',
      cik: '2',
      fiscalQuarterEnd: '2026-06-30',
      announcedAt: new Date('2026-08-05T11:30:00Z'),
      announcedDate: '2026-08-05',
      accession: 'y-1',
      filingUrl: 'https://www.sec.gov/y',
    },
    {
      // Accepted 21:15 New York (01:15Z next day), stored as 01:15 New York
      // the next day: the date moves back too. Winter: New York is UTC-5.
      symbol: 'XXX',
      cik: '3',
      fiscalQuarterEnd: '2025-12-31',
      announcedAt: new Date('2026-02-04T06:15:00Z'),
      announcedDate: '2026-02-04',
      accession: 'x-1',
      filingUrl: 'https://www.sec.gov/w',
    },
  ]);
  await db.insert(earningsSue).values({
    symbol: 'AAPL',
    fiscalQuarterEnd: '2026-06-27',
    announcedAt: APPLE_STORED,
    epsQ: '1.5',
    epsQMinus4: '1.4',
    source: 'recorded',
  });
  await db.insert(dealEvents).values({
    dealId: 'D00001',
    seq: 1,
    targetName: 'Target',
    announcedDate: '2026-06-01',
    announcedAt: new Date('2026-06-01T21:30:00Z'),
    consideration: 'cash',
    status: 'closed',
    sourceFilingUrl: 'https://www.sec.gov/d',
    accession: 'd-1',
    confidence: 'high',
    source: 'recorded',
  });
  await db.insert(dealStatusHistory).values([
    {
      dealId: 'D00001',
      // Accepted 16:05 New York (20:05Z), stored as 20:05 New York (00:05Z the next day).
      changedAt: new Date('2026-06-10T00:05:00Z'),
      changedDate: '2026-06-09',
      oldStatus: 'announced',
      newStatus: 'pending',
      sourceFilingUrl: 'https://www.sec.gov/d2',
      accession: 'd-2',
    },
    {
      dealId: 'D00001',
      changedAt: new Date('2026-06-20T21:30:00Z'), // the 17:30 stand-in
      changedDate: '2026-06-20',
      oldStatus: 'pending',
      newStatus: 'closed',
      sourceFilingUrl: 'https://www.sec.gov/d3',
      accession: 'd-3',
    },
  ]);
  await db
    .insert(fundamentalCompanies)
    .values({ cik: 320193, symbol: 'AAPL', syncedAt: new Date(), status: 'ok' });
  await db.insert(fundamentalObservations).values([
    {
      // 10-K accepted 06:01:26 New York = 10:01:26Z, stored as 10:01:26 New York = 14:01:26Z.
      cik: 320193,
      field: 'revenue',
      value: '1',
      periodEnd: '2025-09-27',
      availableFrom: new Date('2025-10-31T14:01:26Z'),
      accession: 'a-10k',
      form: '10-K',
    },
    {
      cik: 320193,
      field: 'revenue',
      value: '1',
      periodEnd: '2015-09-26',
      availableFrom: new Date('2015-10-28T21:30:00Z'), // the 17:30 stand-in
      accession: 'a-old',
      form: '10-K',
    },
  ]);
  await correct();
}, 120_000);

afterAll(async () => {
  await t?.drop();
});

describe('migration 0188: SEC acceptance times read as UTC (N797)', () => {
  it('moves a results 8-K back to its true instant, and its SUE with it', async () => {
    const rows = await t.owner.db.select().from(earningsReleases);
    const by = new Map(rows.map((r) => [r.symbol, r]));
    expect(by.get('AAPL')?.announcedAt.toISOString()).toBe(APPLE_TRUE.toISOString());
    expect(by.get('AAPL')?.announcedDate).toBe('2026-07-30');
    const [sue] = await t.owner.db.select().from(earningsSue);
    expect(sue?.announcedAt.toISOString()).toBe(APPLE_TRUE.toISOString());
  });

  it('moves the New York date back when the stored time had crossed midnight', async () => {
    const rows = await t.owner.db.select().from(earningsReleases);
    const x = rows.find((r) => r.symbol === 'XXX');
    expect(x?.announcedAt.toISOString()).toBe('2026-02-04T01:15:00.000Z');
    expect(x?.announcedDate).toBe('2026-02-03');
  });

  it('leaves unknown times, stand-ins and impossible corrections as they were', async () => {
    const rows = await t.owner.db.select().from(earningsReleases);
    const by = new Map(rows.map((r) => [r.symbol, r]));
    expect(by.get('ZZZ')?.announcedAt.toISOString()).toBe('2026-08-05T21:30:00.000Z');
    expect(by.get('YYY')?.announcedAt.toISOString()).toBe('2026-08-05T11:30:00.000Z');
    const history = await t.owner.db.select().from(dealStatusHistory);
    const h = new Map(history.map((r) => [r.accession, r]));
    expect(h.get('d-2')?.changedAt.toISOString()).toBe('2026-06-09T20:05:00.000Z');
    expect(h.get('d-2')?.changedDate).toBe('2026-06-09');
    expect(h.get('d-3')?.changedAt.toISOString()).toBe('2026-06-20T21:30:00.000Z');
    const obs = await t.owner.db.select().from(fundamentalObservations);
    const o = new Map(obs.map((r) => [r.accession, r]));
    expect(o.get('a-10k')?.availableFrom.toISOString()).toBe('2025-10-31T10:01:26.000Z');
    expect(o.get('a-old')?.availableFrom.toISOString()).toBe('2015-10-28T21:30:00.000Z');
  });

  it('records every value before and after, so the change can be undone', async () => {
    const audit = await t.owner.db.select().from(secTimeCorrection);
    const count = (table: string, applied: boolean) =>
      audit.filter((r) => r.tableName === table && r.applied === applied).length;
    expect(count('earnings_release', true)).toBe(2);
    expect(count('earnings_release', false)).toBe(1); // YYY
    expect(count('earnings_sue', true)).toBe(1);
    expect(count('deal_status_history', true)).toBe(1);
    expect(count('fundamental_observation', true)).toBe(1);
    expect(audit.length).toBe(6);
    const apple = audit.find((r) => r.tableName === 'earnings_sue');
    expect(apple?.oldAt.toISOString()).toBe(APPLE_STORED.toISOString());
  });
});
