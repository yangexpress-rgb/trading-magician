import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { localDatabase } from '../src/features';
import { LAB_SCHEMA } from '../src/lab';
import {
  acceptedAt,
  earningsCoverage,
  fetchEarningsReleases,
  refreshRecentReleases,
  releaseSession,
  secReader,
  type SecRead,
} from '../src/lab-earnings';
import { startLocalStore, type LocalStore } from '../src/store';
import { freePort } from './free-port';

/** Index outlook Phase 2 step 1: members' earnings releases for the earnings feature. */
describe('where a release falls in its New York day', () => {
  it('reads the acceptance time in New York time, summer and winter', () => {
    // Winter (UTC-5): 13:59Z is 08:59; 14:30Z is 09:30.
    expect(releaseSession(new Date('2024-01-25T13:59:00Z'))).toEqual({
      day: '2024-01-25',
      session: 'before_open',
    });
    expect(releaseSession(new Date('2024-01-25T14:30:00Z')).session).toBe('during_session');
    expect(releaseSession(new Date('2024-01-25T21:00:00Z')).session).toBe('after_close');
    // Summer (UTC-4): 20:05Z is 16:05; 03:30Z the next day is still the evening before in New York.
    expect(releaseSession(new Date('2024-07-25T20:05:00Z'))).toEqual({
      day: '2024-07-25',
      session: 'after_close',
    });
    expect(releaseSession(new Date('2024-07-26T03:30:00Z'))).toEqual({
      day: '2024-07-25',
      session: 'after_close',
    });
  });
});

describe("EDGAR's acceptance time", () => {
  it('is read as the instant it is (UTC), never as New York wall time', () => {
    // Apple's 2026-07-30 release went out at 16:30 New York; EDGAR shows 20:30:28Z.
    const at = acceptedAt('2026-07-30T20:30:28.000Z')!;
    expect(releaseSession(at)).toEqual({ day: '2026-07-30', session: 'after_close' });
    // A 07:00 New York release in winter (12:00Z) is before the open, not at noon.
    expect(releaseSession(acceptedAt('2024-01-25T12:00:00.000Z')!).session).toBe('before_open');
    expect(acceptedAt('2024-01-25T12:00:00')).toBeNull();
    expect(acceptedAt(undefined)).toBeNull();
  });

  it('asks data.sec.gov with a contact in the User-Agent and tries again when throttled', async () => {
    expect(() => secReader('not an email')).toThrow(/not an email/);
    const calls: { url: string; ua: string }[] = [];
    let n = 0;
    const fake = (async (url: string, init: RequestInit) => {
      calls.push({ url, ua: (init.headers as Record<string, string>)['user-agent']! });
      n++;
      if (n === 1) return new Response('slow down', { status: 429 });
      if (url.endsWith('CIK0000000001.json')) return new Response('', { status: 404 });
      return Response.json({ ok: true });
    }) as typeof fetch;
    const read = secReader('owner@example.com', fake, 0);
    await expect(read('/submissions/CIK0000789019.json')).resolves.toEqual({ ok: true });
    await expect(read('/submissions/CIK0000000001.json')).resolves.toBeNull();
    expect(calls[0]!.url).toBe('https://data.sec.gov/submissions/CIK0000789019.json');
    expect(calls[0]!.ua).toBe('TradingMagicianCompanion/1.0 (owner@example.com)');
  }, 15_000);
});

const isRoot = process.getuid?.() === 0;
const port = await freePort();
const MSFT = '00000000-0000-4000-8000-00000000000b';
const ASML = '00000000-0000-4000-8000-00000000000c';
let dir: string;
let store: LocalStore;

describe.skipIf(isRoot)('the earnings store on the host', () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tm-earnings-'));
    await chmod(dir, 0o700);
    store = await startLocalStore({ home: join(dir, 'home'), port, password: 'test-password' });
    localDatabase(store.sql);
    for (const ddl of LAB_SCHEMA) await store.sql.unsafe(ddl);
    await store.sql`
      insert into companion.membership_period (group_id, symbol, instrument_id, from_date, to_date)
      values ('sp500', 'MSFT', ${MSFT}, '2000-01-03', null),
             ('ndx', 'MSFT', ${MSFT}, '2000-01-03', null),
             ('ndx', 'ASML', ${ASML}, '2007-01-01', null)`;
  });
  afterAll(async () => {
    await store?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("stores each member's 8-K item 2.02 releases from the SEC and the checked foreign table", async () => {
    const asked: string[] = [];
    const page = (rows: [string, string, string, string][]) => ({
      accessionNumber: rows.map((_, i) => `0000789019-${i}`),
      filingDate: rows.map((r) => r[0]),
      acceptanceDateTime: rows.map((r) => r[1]),
      form: rows.map((r) => r[2]),
      items: rows.map((r) => r[3]),
    });
    const read: SecRead = async (path) => {
      asked.push(path);
      if (path === '/submissions/CIK0000789019.json')
        return {
          filings: {
            recent: page([
              ['2024-01-30', '2024-01-30T21:05:00.000Z', '8-K', '2.02,9.01'],
              // A second filing the same day is one release; an amendment and other items are not.
              ['2024-01-30', '2024-01-30T21:40:00.000Z', '8-K', '2.02'],
              ['2024-02-02', '2024-02-02T21:40:00.000Z', '8-K/A', '2.02'],
              ['2024-03-01', '2024-03-01T21:40:00.000Z', '8-K', '5.02'],
              ['2024-04-25', '2024-04-25T15:00:00.000Z', '8-K', '2.02'],
            ]),
            files: [
              {
                name: 'CIK0000789019-submissions-001.json',
                filingFrom: '2014-01-01',
                filingTo: '2016-06-30',
              },
              {
                name: 'CIK0000789019-submissions-002.json',
                filingFrom: '2001-01-01',
                filingTo: '2013-12-31',
              },
            ],
          },
        };
      if (path === '/submissions/CIK0000789019-submissions-001.json')
        return page([
          ['2016-01-28', '2016-01-28T21:04:00.000Z', '8-K', '2.02'],
          ['2015-10-22', '2015-10-22T20:04:00.000Z', '8-K', '2.02'],
        ]);
      return null;
    };
    const r = await fetchEarningsReleases(store.sql, read);
    // The older page, all before 2016, is never read; ASML (6-K filer) is asked and has none.
    expect(asked).not.toContain('/submissions/CIK0000789019-submissions-002.json');
    expect(asked).toContain('/submissions/CIK0000937966.json');
    expect(r.outsideFilingHours).toBe(0);
    expect(r.withReleases).toBe(1);
    expect(r.edgarRows).toBe(3);
    expect(r.foreignRows).toBeGreaterThan(30);
    const rows = await store.sql<{ day: string; session: string; confidence: string }[]>`
      select day::text, session, confidence from lab.earnings_release
       where instrument_id = ${MSFT} and source = 'edgar_8k' order by day`;
    expect(rows).toEqual([
      { day: '2016-01-28', session: 'after_close', confidence: 'confirmed' },
      { day: '2024-01-30', session: 'after_close', confidence: 'confirmed' },
      // Accepted during the session: it may have gone out earlier, so assumed.
      { day: '2024-04-25', session: 'during_session', confidence: 'assumed' },
    ]);
    const [asml] = await store.sql<{ n: number; confirmed: number }[]>`
      select count(*)::int as n, count(*) filter (where confidence = 'confirmed')::int as confirmed
        from lab.earnings_release where instrument_id = ${ASML} and source = 'foreign'`;
    expect(asml!.n).toBe(asml!.confirmed);
    // A second fetch replaces the rows, it does not add to them.
    await fetchEarningsReleases(store.sql, read);
    const [again] = await store.sql<{ n: number }[]>`
      select count(*)::int as n from lab.earnings_release where instrument_id = ${MSFT}`;
    expect(again!.n).toBe(3);
    expect(Array.isArray(await earningsCoverage(store.sql))).toBe(true);
  });

  it("adds the current members' releases of the last week before the pre-open model, once per session", async () => {
    const asked: string[] = [];
    const read: SecRead = async (path) => {
      asked.push(path);
      if (path !== '/submissions/CIK0000789019.json') return null;
      return {
        filings: {
          recent: {
            accessionNumber: ['a', 'b', 'c'],
            filingDate: ['2026-12-21', '2026-12-10', '2024-01-30'],
            // 07:30 New York on the session: a release before the open.
            acceptanceDateTime: [
              '2026-12-21T12:30:00.000Z',
              '2026-12-10T21:05:00.000Z',
              '2024-01-30T21:05:00.000Z',
            ],
            form: ['8-K', '8-K', '8-K'],
            items: ['2.02', '2.02', '2.02'],
          },
          files: [{ name: 'older.json', filingFrom: '2016-01-01', filingTo: '2020-01-01' }],
        },
      };
    };
    const now = new Date('2026-12-21T14:10:00Z');
    const doneAfter = new Date('2026-12-21T14:05:00Z');
    const r = await refreshRecentReleases(store.sql, read, now, { doneAfter });
    // Only the recent list, each SEC number once; only the last week's release is added.
    expect(asked.filter((p) => p.includes('older'))).toEqual([]);
    expect(new Set(asked).size).toBe(asked.length);
    expect(r).toEqual({ members: 2, added: 1 });
    const [row] = await store.sql<{ session: string; confidence: string }[]>`
      select session, confidence from lab.earnings_release
       where instrument_id = ${MSFT} and day = '2026-12-21'`;
    expect(row).toEqual({ session: 'before_open', confidence: 'confirmed' });
    const [log] = await store.sql<{ rows_added: number; done: boolean; failed: string | null }[]>`
      select rows_added, finished_at is not null as done, failed from lab.earnings_refresh`;
    expect(log).toEqual({ rows_added: 1, done: true, failed: null });
    // A second pre-open try the same session does not read the SEC again.
    asked.length = 0;
    expect(
      await refreshRecentReleases(store.sql, read, new Date('2026-12-21T14:12:00Z'), { doneAfter }),
    ).toMatchObject({ skipped: 'already refreshed' });
    expect(asked).toEqual([]);
    // A failure is logged, and the model's step sees no good refresh in it.
    const failing: SecRead = async () => {
      throw new Error('SEC EDGAR answered 503');
    };
    await expect(
      refreshRecentReleases(store.sql, failing, new Date('2026-12-22T14:10:00Z')),
    ).rejects.toThrow('503');
    const [bad] = await store.sql<{ failed: string }[]>`
      select failed from lab.earnings_refresh where started_at = '2026-12-22T14:10:00Z'`;
    expect(bad!.failed).toContain('503');
  });
});
