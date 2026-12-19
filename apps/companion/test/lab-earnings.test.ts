import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { localDatabase } from '../src/features';
import { LAB_SCHEMA } from '../src/lab';
import { earningsCoverage, fetchEarningsReleases, releaseSession } from '../src/lab-earnings';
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

  it("stores the app's 8-K releases by session and the checked foreign table", async () => {
    const asked: string[][] = [];
    const cloud = {
      events: async (reads: ReadonlyMap<string, ReadonlySet<string>>) => {
        asked.push([...reads.keys()].sort());
        return {
          earnings: new Map([
            [
              MSFT,
              [
                { announcedAt: '2024-01-30T21:05:00Z' },
                // A second filing the same day is one release.
                { announcedAt: '2024-01-30T21:40:00Z' },
                { announcedAt: '2024-04-25T15:00:00Z' },
              ],
            ],
          ]),
        };
      },
    };
    const r = await fetchEarningsReleases(store.sql, cloud);
    expect(asked).toEqual([[MSFT, ASML].sort()]);
    expect(r.withReleases).toBe(1);
    expect(r.edgarRows).toBe(2);
    expect(r.foreignRows).toBeGreaterThan(30);
    const rows = await store.sql<{ day: string; session: string; confidence: string }[]>`
      select day::text, session, confidence from lab.earnings_release
       where instrument_id = ${MSFT} order by day`;
    expect(rows).toEqual([
      { day: '2024-01-30', session: 'after_close', confidence: 'confirmed' },
      // Accepted during the session: it may have gone out earlier, so assumed.
      { day: '2024-04-25', session: 'during_session', confidence: 'assumed' },
    ]);
    const [asml] = await store.sql<{ n: number; confirmed: number }[]>`
      select count(*)::int as n, count(*) filter (where confidence = 'confirmed')::int as confirmed
        from lab.earnings_release where instrument_id = ${ASML} and source = 'foreign'`;
    expect(asml!.n).toBe(asml!.confirmed);
    // A second fetch replaces the rows, it does not add to them.
    await fetchEarningsReleases(store.sql, cloud);
    const [again] = await store.sql<{ n: number }[]>`
      select count(*)::int as n from lab.earnings_release where instrument_id = ${MSFT}`;
    expect(again!.n).toBe(2);
    expect(Array.isArray(await earningsCoverage(store.sql))).toBe(true);
  });
});
