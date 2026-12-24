import {
  answerCompanionFetches,
  pairCompanion,
  queueCompanionFetch,
  readCoreMirrorPage,
  saveRates,
  schema,
  sql,
  takeCompanionFetch,
  withTenant,
  type CoreMirrorAnswer,
  type Transaction,
} from '@tm/db';
import { createTestDatabase, type TestDatabase } from '@tm/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { companionFetchAnswerer, type CompanionFetchDeps } from '../src/companion-fetch';

/**
 * The Studio store's mirror of Core's inputs through the companion fetch
 * (ADR 0223, N816): queued as the admin's companion, answered by the worker
 * with the same reader, handed over once; refused for anyone but an admin.
 */

let t: TestDatabase;
let admin: string;
let conn: string;

const asUser = <T>(userId: string, fn: (tx: Transaction) => Promise<T>) =>
  withTenant(t.app.db, { userId }, fn);

const deps = (isAdmin: boolean): CompanionFetchDeps => ({
  db: t.worker.db,
  history: () => {
    throw new Error('no bars are read for the mirror');
  },
  fundamentals: (async () => {
    throw new Error('no filings are fetched for the mirror');
  }) as never,
  members: async () => [],
  patternMembers: async () => ({ members: [], sessionMembers: [], from: '2016-01-04' }),
  isAdmin: async () => isAdmin,
});

beforeAll(async () => {
  t = await createTestDatabase();
  const [user] = await t.auth.db
    .insert(schema.users)
    .values({ name: 'mirror-admin', email: 'mirror-admin@example.com' })
    .returning({ id: schema.users.id });
  admin = user!.id;
  await t.owner.db.execute(sql`insert into platform_admin (user_id) values (${admin})`);
  conn = (await asUser(admin, (tx) => pairCompanion(tx, admin))).connection.id;
  await saveRates(t.owner.db, [{ date: '2025-12-01', rate: 0.0421 }], '2016-01-01');
});

afterAll(async () => {
  await t?.drop();
});

describe('core_mirror requests (N816)', () => {
  it('answers a page through the queue with what the reader returns', async () => {
    const { id } = await asUser(admin, (tx) =>
      queueCompanionFetch(tx, { connectionId: conn, userId: admin }, 'core_mirror', {
        dataset: 'rates',
      }),
    );
    const done = await answerCompanionFetches({
      core: t.worker.db,
      answer: companionFetchAnswerer(deps(true)),
    });
    expect(done).toEqual([{ id, kind: 'core_mirror' }]);
    const state = await asUser(admin, (tx) => takeCompanionFetch(tx, conn, id));
    expect(state?.status).toBe('done');
    const answer = (state as { answer: CoreMirrorAnswer }).answer;
    const direct = await readCoreMirrorPage(t.worker.db, { dataset: 'rates' });
    expect(answer.digest).toBe(direct.digest);
    expect(answer.rows).toEqual(direct.rows);
    expect(answer).toMatchObject({ dataset: 'rates', format: 1, mode: 'full', next: null });
  });

  it('pages instruments through the answerer', async () => {
    const answer = companionFetchAnswerer(deps(true));
    const first = await answer('core_mirror', { dataset: 'instruments', limit: 2 }, admin);
    expect(first.count).toBe(2);
    expect(first.next).not.toBeNull();
    const second = await answer(
      'core_mirror',
      { dataset: 'instruments', limit: 2, cursor: first.next! },
      admin,
    );
    const a = first.rows as { id: string }[];
    const b = second.rows as { id: string }[];
    expect(b[0]!.id > a[1]!.id).toBe(true);
  });

  it('refuses anyone but a platform admin', async () => {
    await expect(
      companionFetchAnswerer(deps(false))('core_mirror', { dataset: 'earnings' }, admin),
    ).rejects.toThrow(/admin/);
  });

  it('fails a request whose cursor does not fit, with the reason', async () => {
    const { id } = await asUser(admin, (tx) =>
      queueCompanionFetch(tx, { connectionId: conn, userId: admin }, 'core_mirror', {
        dataset: 'earnings',
        cursor: 'not-an-id',
      }),
    );
    await answerCompanionFetches({
      core: t.worker.db,
      answer: companionFetchAnswerer(deps(true)),
    });
    expect(await asUser(admin, (tx) => takeCompanionFetch(tx, conn, id))).toEqual({
      status: 'failed',
      error: 'The cursor does not fit this dataset',
    });
  });
});
