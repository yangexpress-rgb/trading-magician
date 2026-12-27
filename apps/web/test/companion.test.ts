import {
  createTokenConnection,
  pairCompanion,
  revokeAgentConnection,
  schema,
  withTenant,
  type Transaction,
} from '@tm/db';
import { createTestDatabase, type TestDatabase } from '@tm/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { handleMcpRequest } from '@/lib/server/agents/mcp';
import {
  COMPANION_ADMIN_CALLS_PER_MINUTE,
  COMPANION_CALLS_PER_MINUTE,
  handleHello,
  handleInstruments,
  handleMembership,
} from '@/lib/server/companion/api';

/**
 * The Local Companion API (storage separation S2, ADR 0116): only a
 * research_sync pairing gets in, and that pairing gets nothing from the AI
 * agent endpoint.
 */

const APP_URL = 'https://app.example.test';
let t: TestDatabase;
let userA: string;
let companionToken: string;
let companionId: string;
let agentToken: string;

const as = <T>(userId: string, fn: (tx: Transaction) => Promise<T>) =>
  withTenant(t.app.db, { userId }, fn);

const req = (path: string, token: string | null, body?: unknown) =>
  new Request(`${APP_URL}/api/companion/v1/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

beforeAll(async () => {
  t = await createTestDatabase();
  const [row] = await t.auth.db
    .insert(schema.users)
    .values({ name: 'companion', email: 'companion-web@example.com' })
    .returning({ id: schema.users.id });
  userA = row!.id;
  const paired = await as(userA, (tx) => pairCompanion(tx, userA));
  companionToken = paired.token;
  companionId = paired.connection.id;
  agentToken = (
    await as(userA, (tx) =>
      createTokenConnection(tx, userA, {
        profileId: 'claude-code',
        name: 'Agent',
        scope: 'operate',
        expiry: 'none',
      }),
    )
  ).token;
});

afterAll(async () => {
  await t?.drop();
});

describe('Local Companion API (ADR 0116)', () => {
  it('says hello with a pairing token', async () => {
    const r = await handleHello(
      req('hello', companionToken, { version: '0.1.0', platform: 'darwin-arm64' }),
      {
        db: t.app.db,
      },
    );
    expect(r.status).toBe(200);
    const body = (await r.json()) as { connectionId: string; seenAt: string };
    expect(body.connectionId).toBe(companionId);
    expect(Date.parse(body.seenAt)).not.toBeNaN();
  });

  it('keeps a Setup report from the hello, twice in a row, through the app role (N909)', async () => {
    const setup = {
      madeAt: '2026-12-27T16:40:00.000Z',
      startedAt: '2026-12-27T16:43:00.000Z',
      jobs: [],
      switches: [{ id: 'lab.copy', value: 'on', since: null }],
      data: [{ id: 'outlook_features_v2', version: 'outlook-features 2 (14c2d0b7)' }],
      disk: { freeBytes: 1, totalBytes: 2 },
    };
    for (const madeAt of [setup.madeAt, '2026-12-27T16:45:00.000Z']) {
      const r = await handleHello(
        req('hello', companionToken, {
          version: '0.1.0',
          platform: 'darwin-arm64',
          setup: { ...setup, madeAt },
        }),
        { db: t.app.db },
      );
      expect(r.status).toBe(200);
    }
    const [row] = await as(userA, (tx) =>
      tx
        .select({ setup: schema.researchCompanions.setup, at: schema.researchCompanions.setupAt })
        .from(schema.researchCompanions),
    );
    expect((row?.setup as { madeAt: string } | null)?.madeAt).toBe('2026-12-27T16:45:00.000Z');
    expect(row?.at).toBeInstanceOf(Date);
  });

  it('refuses no token, a bad body and an AI agent token', async () => {
    expect((await handleHello(req('hello', null, {}), { db: t.app.db })).status).toBe(401);
    expect(
      (await handleHello(req('hello', companionToken, { version: '' }), { db: t.app.db })).status,
    ).toBe(400);
    const r = await handleInstruments(req('instruments', agentToken), { db: t.app.db });
    expect(r.status).toBe(401);
  });

  it('pulls reference data', async () => {
    const r = await handleInstruments(req('instruments', companionToken), { db: t.app.db });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { instruments: unknown[]; next: string | null };
    expect(Array.isArray(body.instruments)).toBe(true);
    expect(
      (await handleInstruments(req('instruments?after=x', companionToken), { db: t.app.db }))
        .status,
    ).toBe(400);
    const m = await handleMembership(req('membership', companionToken), { db: t.app.db });
    expect(m.status).toBe(200);
    // The market store asks for the corrected list; without a name the held one answers (N880).
    for (const [list, status] of [
      ['corrected', 200],
      ['held', 200],
      ['newest', 400],
    ] as const)
      expect(
        (await handleMembership(req(`membership?list=${list}`, companionToken), { db: t.app.db }))
          .status,
      ).toBe(status);
  });

  it('a pairing token is refused by the AI agent endpoint', async () => {
    const r = await handleMcpRequest(
      new Request(`${APP_URL}/api/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${companionToken}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      }),
      { db: t.app.db, appUrl: APP_URL, enabled: true, sleep: async () => undefined },
    );
    expect(r.status).toBe(401);
  });

  it('caps calls a minute, higher for a platform admin’s companion (N706)', async () => {
    const pair = async (email: string, admin: boolean) => {
      const [u] = await t.auth.db
        .insert(schema.users)
        .values({ name: email, email })
        .returning({ id: schema.users.id });
      if (admin) await t.ownerSql`insert into platform_admin (user_id) values (${u!.id})`;
      return (await as(u!.id, (tx) => pairCompanion(tx, u!.id))).token;
    };
    const hello = (token: string) =>
      handleHello(req('hello', token, { version: '0.1.0', platform: 'x' }), { db: t.app.db });
    // Up to n calls, stopping at the first refusal.
    const calls = async (token: string, n: number) => {
      const out: number[] = [];
      while (out.length < n && out.at(-1) !== 429) out.push((await hello(token)).status);
      return out;
    };
    expect(COMPANION_ADMIN_CALLS_PER_MINUTE).toBeGreaterThan(COMPANION_CALLS_PER_MINUTE);
    // The window is a fixed minute, so a run that crosses its edge gets two minutes' worth.
    const member = await calls(
      await pair('cap-member@example.com', false),
      2 * COMPANION_CALLS_PER_MINUTE + 1,
    );
    expect(member.slice(0, COMPANION_CALLS_PER_MINUTE).every((s) => s === 200)).toBe(true);
    expect(member).toContain(429);
    const admin = await calls(
      await pair('cap-admin@example.com', true),
      COMPANION_CALLS_PER_MINUTE + 1,
    );
    expect(admin).toHaveLength(COMPANION_CALLS_PER_MINUTE + 1);
    expect(admin.every((s) => s === 200)).toBe(true);
    // Hundreds of calls one after another: 8 to 18 s on CI's runners, over 30 s on a slow one.
  }, 90_000);

  it('stops working once unpaired', async () => {
    await as(userA, (tx) => revokeAgentConnection(tx, userA, companionId));
    const r = await handleHello(req('hello', companionToken, { version: '0.1.0', platform: 'x' }), {
      db: t.app.db,
    });
    expect(r.status).toBe(401);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe('connection_revoked');
  });
});
