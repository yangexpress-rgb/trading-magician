import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { localDatabase } from '../src/features';

const url = process.env.TEST_DATABASE_URL;

/**
 * Arrays on the companion's own connection once drizzle has it (N988). featuresAt's query for
 * each-stock runs, `day = any(…::date[])`, failed with "Received an instance of Array" on the
 * Studio (runs 31 to 43) because drizzle's pass-through serializer left a JS array for
 * postgres.js to write as text.
 */
describe.skipIf(!url)('arrays on a connection shared with drizzle (N988)', () => {
  let sql: postgres.Sql;
  beforeAll(async () => {
    sql = postgres(url as string, { max: 1, onnotice: () => undefined });
    await sql`select 1`;
    localDatabase(sql);
  });
  afterAll(async () => {
    await sql?.end();
  });

  it('takes a date[] as featuresAt sends it', async () => {
    const days = ['2024-01-02', '2024-01-03'];
    const [row] = await sql<{ n: number }[]>`
      select count(*)::int as n from unnest('{2024-01-02,2024-01-03,2024-01-04}'::date[]) d
       where d = any(${days}::date[])`;
    expect(row?.n).toBe(2);
  });

  it('takes a timestamptz[] of times, as the hourly path sends it', async () => {
    const ends = ['2024-01-02T15:00:00Z', '2024-01-02T16:00:00Z'];
    const [row] = await sql<{ n: number; first: string }[]>`
      select cardinality(x)::int as n, (x[1] at time zone 'UTC')::text as first
        from (select ${ends as never}::timestamptz[] as x) s`;
    expect(row).toEqual({ n: 2, first: '2024-01-02 15:00:00' });
  });

  it('still writes a single date and json as before (N952, N967)', async () => {
    const [row] = await sql<{ d: string; j: string }[]>`
      select ${new Date('2024-01-02T00:00:00Z')}::timestamptz::text as d,
             jsonb_typeof(${{ a: 1 } as never}::jsonb) as j`;
    expect(row?.j).toBe('object');
    expect(row?.d).toMatch(/^2024-01-0[12]/);
  });
});
