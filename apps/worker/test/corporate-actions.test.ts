import { getScanState, heldSymbolOwners, provisionWorkspace, schema, withTenant } from '@tm/db';
import { createTestDatabase, type TestDatabase } from '@tm/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCorporateActionPass } from '../src/market-lists/corporate-actions-job';

const { instruments, notifications, positionSnapshots, tradingAccounts, users } = schema;

/**
 * Corporate actions on held symbols (N662, ADR 0181): asked once a New York
 * day for the symbols members hold (an option as its underlying), stored for
 * everyone, and each holder told once per action.
 */

let t: TestDatabase;
let userA: string;
let userB: string;
let clock = new Date('2026-12-09T14:00:00Z'); // Wednesday 9:00 New York
const asked: URLSearchParams[] = [];
const fetch = async (url: string) => {
  const u = new URL(url);
  asked.push(u.searchParams);
  const symbols = (u.searchParams.get('symbols') ?? '').split(',');
  const body = {
    corporate_actions: {
      forward_splits: symbols.includes('NVDA')
        ? [{ id: 'split-1', symbol: 'NVDA', new_rate: 10, old_rate: 1, process_date: '2026-12-15' }]
        : [],
      cash_mergers: symbols.includes('SML')
        ? [
            {
              id: 'merge-1',
              acquiree_symbol: 'SML',
              acquirer_symbol: 'BIG',
              rate: 42.5,
              process_date: '2026-12-19',
            },
          ]
        : [],
    },
    next_page_token: null,
  };
  return new Response(JSON.stringify(body), { status: 200 });
};
const opts = () => ({
  db: t.worker.db,
  credentials: { keyId: 'KEYKEYKEY', secretKey: 'SECRETSECRET' },
  fetch,
  fake: { tradingUrl: 'http://localhost:1', dataUrl: 'http://localhost:2' },
  logger: { info: () => undefined, warn: () => undefined },
  now: () => clock,
});

async function createUser(email: string): Promise<string> {
  const [row] = await t.auth.db
    .insert(users)
    .values({ name: email.split('@')[0] ?? email, email })
    .returning({ id: users.id });
  return row!.id;
}

async function stock(symbol: string): Promise<string> {
  const [row] = await t.owner.db
    .insert(instruments)
    .values({
      assetClass: 'stock',
      symbol,
      venue: 'NASDAQ',
      currency: 'USD',
      displayName: symbol,
      tickSize: '0.01',
    })
    .returning({ id: instruments.id });
  return row!.id;
}

async function hold(userId: string, instrumentId: string, quantity: string, asOf: string) {
  const [account] = await withTenant(t.app.db, { userId }, (tx) =>
    tx.select({ id: tradingAccounts.id }).from(tradingAccounts),
  );
  await t.owner.db.insert(positionSnapshots).values({
    userId,
    accountId: account!.id,
    instrumentId,
    quantity,
    source: 'app',
    asOf: new Date(asOf),
  });
}

const notes = (userId: string) =>
  withTenant(t.app.db, { userId }, (tx) =>
    tx
      .select({ kind: notifications.kind, title: notifications.title, body: notifications.body })
      .from(notifications),
  );

beforeAll(async () => {
  t = await createTestDatabase();
  userA = await createUser('ca-a@example.test');
  userB = await createUser('ca-b@example.test');
  await provisionWorkspace(t.app.db, { userId: userA, displayName: 'A' });
  await provisionWorkspace(t.app.db, { userId: userB, displayName: 'B' });
  const nvda = await stock('NVDA');
  const sml = await stock('SML');
  const msft = await stock('MSFT');
  const [smlPut] = await t.owner.db
    .insert(instruments)
    .values({
      assetClass: 'option',
      symbol: 'SML261218P00040000',
      venue: 'OPRA',
      currency: 'USD',
      displayName: 'SML put',
      tickSize: '0.01',
      multiplier: '100',
      underlyingId: sml,
      expiry: '2026-12-18',
      strike: '40',
      optionRight: 'put',
    })
    .returning({ id: instruments.id });
  await hold(userA, nvda, '10', '2026-12-08T21:00:00Z');
  // B sold MSFT: the latest snapshot is zero, so MSFT is not asked.
  await hold(userB, msft, '5', '2026-12-07T21:00:00Z');
  await hold(userB, msft, '0', '2026-12-08T21:00:00Z');
  // B's short put counts as SML.
  await hold(userB, smlPut!.id, '-1', '2026-12-08T21:00:00Z');
}, 60_000);

afterAll(async () => {
  await t?.drop();
});

describe('corporate actions', () => {
  it('lists held symbols for the worker only', async () => {
    const owners = await heldSymbolOwners(t.worker.db);
    expect(owners.map((o) => `${o.userId === userA ? 'A' : 'B'}:${o.symbol}`).sort()).toEqual([
      'A:NVDA',
      'B:SML',
    ]);
    await expect(t.appSql`select * from held_symbol_owners()`).rejects.toThrow(/permission denied/);
  });

  it('asks for held symbols, stores the actions and tells each holder once', async () => {
    expect(await runCorporateActionPass(opts())).toBe(2);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.get('symbols')!.split(',').sort()).toEqual(['NVDA', 'SML']);
    expect(asked[0]!.get('start')).toBe('2026-12-06');
    expect(asked[0]!.get('end')).toBe('2027-01-08');
    expect(await notes(userA)).toEqual([
      {
        kind: 'corporate_action',
        title: 'NVDA 10-for-1 split',
        body: 'Alpaca processes it on 2026-12-15. You hold NVDA in an account in the app.',
      },
    ]);
    expect((await notes(userB)).map((n) => n.title)).toEqual([
      'SML acquired for cash by BIG ($42.5 a share)',
    ]);
    const stored = await t.appSql<{ id: string; symbol: string; cash_rate: string | null }[]>`
      select id, symbol, cash_rate from corporate_action order by id`;
    expect(stored.map((r) => [r.id, r.symbol, r.cash_rate])).toEqual([
      ['merge-1', 'SML', '42.5'],
      ['split-1', 'NVDA', null],
    ]);
    expect(await getScanState(t.worker.db, 'corporate_actions')).toMatchObject({
      status: 'done',
      note: '2 held symbols, 2 actions',
    });
  });

  it('runs once a New York day and never repeats a notification', async () => {
    expect(await runCorporateActionPass(opts())).toBe(0);
    expect(asked).toHaveLength(1);
    clock = new Date('2026-12-10T14:00:00Z');
    await runCorporateActionPass(opts());
    expect(asked).toHaveLength(2);
    expect(await notes(userA)).toHaveLength(1);
    expect(await notes(userB)).toHaveLength(1);
  });
});
