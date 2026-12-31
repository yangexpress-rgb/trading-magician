import {
  createCredential,
  createPlatform,
  generateCredentialKeyPair,
  listSimChecklistRuns,
  provisionWorkspace,
  receiveSignInCode,
  requestSimChecklist,
  schema,
  SimChecklistRefusedError,
  startSignIn,
  withTenant,
  type Transaction,
} from '@tm/db';
import { createTestDatabase, type TestDatabase } from '@tm/db/testing';
import { TradeStationBudget, TradeStationClient } from '@tm/tradestation';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  checklistMayStart,
  runOneSimChecklist,
  runSimChecklist,
  SIM_CHECKLIST_SKIPPED,
  SimChecklistStop,
} from '../src/sim-checklist';
import { TradeStationSessions } from '../src/tradestation';
import { fakeTradeStationSim } from './fake-tradestation-sim';

/**
 * The SIM test checklist (N965, ADR 0246) against a fake TradeStation SIM:
 * every item runs, the account ends as it started, only SIM accounts take
 * orders, the live address is only read, and a run is asked for, claimed
 * and stored per platform.
 */

const noSleep = async () => undefined;
const quiet = { info: () => undefined, warn: () => undefined };

function clients(fetch: ReturnType<typeof fakeTradeStationSim>['fetch']) {
  const budget = new TradeStationBudget(1);
  const make = (environment: 'paper' | 'live') =>
    new TradeStationClient({
      environment,
      accessToken: async () => 'at-test',
      userKey: 'u',
      budget,
      fetch,
    });
  return { client: make('paper'), liveClient: make('live') };
}

const outcomes = (results: { item: string; outcome: string }[]) =>
  Object.fromEntries(results.map((r) => [r.item, r.outcome]));

describe('SIM checklist against the fake SIM', () => {
  it('runs every item and ends flat', async () => {
    const fake = fakeTradeStationSim();
    const results = await runSimChecklist({ ...clients(fake.fetch), sleep: noSleep });
    expect(outcomes(results)).toMatchObject({
      sim_accounts: 'pass',
      live_address: 'pass',
      quote: 'pass',
      limit_waits: 'answered',
      replace_keeps_id: 'answered',
      cancel: 'pass',
      market_buy: 'pass',
      position_shows: 'pass',
      market_sell: 'pass',
      balances_move: 'answered',
    });
    expect(results.find((r) => r.item === 'limit_waits')?.detail).toMatch(/^It waited/);
    expect(results.find((r) => r.item === 'replace_keeps_id')?.detail).toMatch(/^Yes/);
    expect(results.slice(-SIM_CHECKLIST_SKIPPED.length)).toEqual(SIM_CHECKLIST_SKIPPED);
    expect(fake.state.held.toString()).toBe('0');
    // The live address is read once (the account list) and never sent an order.
    expect(fake.state.liveCalls).toEqual(['GET /brokerage/accounts']);
    // No order on SIM names anything but the SIM account.
    expect(fake.state.orders.every((o) => o.AccountID.startsWith('SIM'))).toBe(true);
    // Details never carry a whole account number.
    expect(JSON.stringify(results)).not.toContain('SIM2468001M');
  });

  it('says so when the SIM sign-in also opens the live address', async () => {
    const fake = fakeTradeStationSim({ liveAcceptsSimSignIn: true, replaceGivesNewId: true });
    const results = await runSimChecklist({ ...clients(fake.fetch), sleep: noSleep });
    const live = results.find((r) => r.item === 'live_address')!;
    expect(live.outcome).toBe('answered');
    expect(live.detail).toMatch(/^Yes: .*2 account\(s\), 1 of them not SIM/);
    expect(JSON.stringify(results)).not.toContain('11223344');
    expect(results.find((r) => r.item === 'replace_keeps_id')?.detail).toMatch(/^No/);
  });

  it('records a limit that fills at once, and skips replace and cancel', async () => {
    const fake = fakeTradeStationSim({ limitsFillAtOnce: true });
    const results = await runSimChecklist({ ...clients(fake.fetch), sleep: noSleep });
    expect(results.find((r) => r.item === 'limit_waits')?.detail).toMatch(/filled at once/);
    expect(results.map((r) => r.item)).not.toContain('cancel');
    // The limit's share and the market buy's are both sold back.
    expect(results.find((r) => r.item === 'position_shows')?.outcome).toBe('pass');
    expect(fake.state.held.toString()).toBe('0');
  });

  it('stops and says a share is left when the sell is refused', async () => {
    const fake = fakeTradeStationSim({ refuseSells: 'Sells are closed' });
    const results: Parameters<typeof runSimChecklist>[1] = [];
    await expect(
      runSimChecklist({ ...clients(fake.fetch), sleep: noSleep }, results),
    ).rejects.toThrow(/are left on the SIM account/);
    expect(results.find((r) => r.item === 'market_sell')?.outcome).toBe('fail');
  });

  it('refuses a live client in the SIM seat', async () => {
    const fake = fakeTradeStationSim();
    const { liveClient } = clients(fake.fetch);
    await expect(
      runSimChecklist({ client: liveClient, liveClient, sleep: noSleep }),
    ).rejects.toBeInstanceOf(SimChecklistStop);
    expect(fake.state.liveCalls).toEqual([]);
  });

  it('starts only in the regular session, not in its last 15 minutes', () => {
    expect(checklistMayStart(new Date('2027-01-05T15:00:00Z'))).toBe(true); // 10:00 NY Tue
    expect(checklistMayStart(new Date('2027-01-05T20:50:00Z'))).toBe(false); // 15:50 NY
    expect(checklistMayStart(new Date('2027-01-05T14:00:00Z'))).toBe(false); // 09:00 NY
    expect(checklistMayStart(new Date('2027-01-09T15:00:00Z'))).toBe(false); // Saturday
  });
});

describe('SIM checklist runs in the database', () => {
  let t: TestDatabase;
  let userId: string;
  let simPlatform: string;
  let paperAlpaca: string;
  const keys = generateCredentialKeyPair();
  const fake = fakeTradeStationSim();
  const as = <T>(fn: (tx: Transaction) => Promise<T>) => withTenant(t.app.db, { userId }, fn);

  beforeAll(async () => {
    t = await createTestDatabase();
    const [row] = await t.auth.db
      .insert(schema.users)
      .values({ name: 'SCL', email: 'scl@example.test' })
      .returning({ id: schema.users.id });
    userId = row!.id;
    await provisionWorkspace(t.app.db, { userId, displayName: 'SCL' });
    const key = await as((tx) =>
      createCredential(tx, {
        userId,
        provider: 'tradestation',
        label: 'TradeStation key',
        fields: { clientId: 'ts-client-scl', clientSecret: 'fake-secret' },
        publicKey: keys.publicKey,
      }),
    );
    simPlatform = (
      await as((tx) =>
        createPlatform(tx, {
          userId,
          name: 'TS SIM',
          provider: 'tradestation',
          credentialId: key.id,
        }),
      )
    ).id;
    const alpacaKey = await as((tx) =>
      createCredential(tx, {
        userId,
        provider: 'alpaca',
        label: 'Alpaca key',
        fields: { keyId: 'PKTEST', secretKey: 'fake-secret' },
        publicKey: keys.publicKey,
      }),
    );
    paperAlpaca = (
      await as((tx) =>
        createPlatform(tx, {
          userId,
          name: 'Alpaca paper',
          provider: 'alpaca',
          credentialId: alpacaKey.id,
        }),
      )
    ).id;
    const start = await as((tx) =>
      startSignIn(tx, {
        userId,
        platformId: simPlatform,
        redirectUri: 'https://app.example.test/api/integrations/tradestation/callback',
        now: new Date(),
      }),
    );
    await as((tx) =>
      receiveSignInCode(tx, {
        userId,
        state: start.state,
        code: 'code-scl',
        publicKey: keys.publicKey,
        now: new Date(),
      }),
    );
  }, 60_000);

  afterAll(async () => {
    await t?.drop();
  });

  it('runs on a TradeStation SIM platform only, one open run at a time', async () => {
    await expect(
      as((tx) => requestSimChecklist(tx, { userId, platformId: paperAlpaca })),
    ).rejects.toBeInstanceOf(SimChecklistRefusedError);
    const first = await as((tx) => requestSimChecklist(tx, { userId, platformId: simPlatform }));
    const again = await as((tx) => requestSimChecklist(tx, { userId, platformId: simPlatform }));
    expect(again.id).toBe(first.id);
    expect(first.state).toBe('waiting');
  });

  it('waits outside the session, then runs, stores the results and ends done', async () => {
    const sessions = new TradeStationSessions({
      db: t.worker.db,
      privateKey: keys.privateKey,
      publicKeyPem: keys.publicKey,
      fetch: fake.fetch,
    });
    const options = {
      db: t.worker.db,
      privateKey: keys.privateKey,
      signIns: sessions,
      logger: quiet,
      fetch: fake.fetch,
      sleep: noSleep,
    };
    expect(
      await runOneSimChecklist({ ...options, now: () => new Date('2027-01-09T15:00:00Z') }),
    ).toBe(false);
    expect(
      await runOneSimChecklist({ ...options, now: () => new Date('2027-01-05T15:00:00Z') }),
    ).toBe(true);
    const [run] = await as((tx) => listSimChecklistRuns(tx, simPlatform));
    expect(run?.state).toBe('done');
    expect(run?.results.length).toBe(10 + SIM_CHECKLIST_SKIPPED.length);
    expect(run?.finishedAt).not.toBeNull();
    // Nothing left to claim.
    expect(
      await runOneSimChecklist({ ...options, now: () => new Date('2027-01-05T15:00:00Z') }),
    ).toBe(false);
  });
});
