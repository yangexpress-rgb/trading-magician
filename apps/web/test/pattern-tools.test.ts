import {
  applyCompanionPushes,
  chooseLabHost,
  companionHello,
  pairCompanion,
  queueCompanionPush,
  requestLabRun,
  saveLabEvent,
  schema,
  sql,
  withTenant,
  type Transaction,
} from '@tm/db';
import { createTestDatabase, type TestDatabase } from '@tm/db/testing';
import { LAB_DEFAULT_OBJECTIVE, labEventFamily } from '@tm/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PATTERN_TOOLS } from '@/lib/server/agents/pattern-tools';
import type { ToolContext } from '@/lib/server/agents/tools';

/**
 * The Patterns read tools (N979, ADR 0249) against a real database with the app's roles and
 * row-level security: an event run with its result and saved event, read as a member, with no
 * per-event row and nothing the pages don't show; Setup refused to anyone but the owner.
 */

let t: TestDatabase;
let admin: string;
let member: string;
let host: string;
let runNo: number;
let seq = 0;

const asUser = <T>(userId: string, fn: (tx: Transaction) => Promise<T>) =>
  withTenant(t.app.db, { userId }, fn);
const apply = () => applyCompanionPushes({ core: t.worker.db, research: t.research!.worker.db });

async function createUser(email: string): Promise<string> {
  const [row] = await t.auth.db
    .insert(schema.users)
    .values({ name: email.split('@')[0] ?? email, email })
    .returning({ id: schema.users.id });
  return row!.id;
}

const ctxFor = (userId: string): ToolContext => ({
  userId,
  tx: (fn) => asUser(userId, fn),
  research: (fn) => withTenant(t.research!.app.db, { userId }, fn),
  appUrl: 'https://app.example.test',
  now: () => new Date('2026-12-31T20:00:00.000Z'),
  sleep: async () => undefined,
  rateLimit: async () => 0,
});

const call = (userId: string, name: string, args: Record<string, unknown> = {}) => {
  const tool = PATTERN_TOOLS.find((x) => x.name === name)!;
  return tool.run(ctxFor(userId), tool.input.parse(args) as never) as Promise<
    Record<string, unknown>
  >;
};

const push = async (kind: string, payload: unknown) => {
  seq += 1;
  await asUser(admin, (tx) =>
    queueCompanionPush(
      tx,
      { connectionId: host, userId: admin },
      { kind: kind as never, clientKey: `${kind}:${seq}`, payload },
    ),
  );
  const [out] = await apply();
  return out!;
};

const QQQ = '00000000-0000-4000-8000-00000000e001';
const objective = {
  ...LAB_DEFAULT_OBJECTIVE,
  win: { kind: 'spike' as const, movePct: 3, bars: 10 },
  source: {
    kind: 'event' as const,
    event: {
      kind: 'group' as const,
      id: 'g',
      op: 'and' as const,
      negate: false,
      children: [
        {
          kind: 'comparison' as const,
          id: 'c',
          left: {
            kind: 'indicator' as const,
            id: 'e',
            name: 'STREAK',
            params: { direction: 'down', minPct: 0 },
            field: 'close' as const,
            offset: 0,
            instrumentId: QQQ,
            interval: '1d' as const,
            adjustment: 'split_and_dividend' as const,
            session: 'regular' as const,
          },
          operator: 'gte' as const,
          right: { kind: 'constant' as const, id: 'k', value: '3' },
        },
      ],
    },
    symbols: { [QQQ]: 'QQQ' },
    on: { kind: 'named' as const, symbol: 'QQQ' },
    watch: { kind: 'same' as const },
    count: 'first' as const,
    cooldown: 10,
  },
};

beforeAll(async () => {
  t = await createTestDatabase({ research: true });
  admin = await createUser('pattern-tools-admin@example.com');
  member = await createUser('pattern-tools-member@example.com');
  await t.owner.db.execute(sql`insert into platform_admin (user_id) values (${admin})`);
  host = (await asUser(admin, (tx) => pairCompanion(tx, admin))).connection.id;
  await asUser(admin, (tx) =>
    companionHello(
      tx,
      { connectionId: host, userId: admin },
      { version: '0.9.0', platform: 'darwin-arm64' },
    ),
  );
  await chooseLabHost(t.app.db, { producerUserId: admin, connectionId: host, byUserId: admin });
  const run = await asUser(admin, (tx) =>
    requestLabRun(tx, {
      objective,
      lockbox: { from: '2025-01-02', to: '2026-12-16' },
      seed: 7,
      trialCap: 50_000,
      maxConditions: 3,
    }),
  );
  runNo = run.runNo;
  await push('lab_run_result', {
    runId: run.runId,
    madeAt: '2026-12-31T12:00:00.000Z',
    result: {
      kind: 'event',
      runId: run.runId,
      engine: 'lab-event 1',
      seconds: { load: 0.4, total: 0.9 },
      count: {
        events: 41,
        apart: 41,
        years: 9,
        firstDay: '2016-01-12',
        lastDay: '2024-12-18',
        instruments: 1,
        bars: 2264,
        trueBars: 120,
        unknownBars: 0,
        minimum: { events: 30, years: 3 },
        enough: true,
      },
      list: [{ symbol: 'QQQ', day: '2019-07-23', entryDay: '2019-07-24' }],
      verdict: { code: 'counted', text: 'Counted: 41 separate events in 9 years.' },
      notes: [],
    },
  });
  const savedId = await asUser(admin, (tx) =>
    saveLabEvent(tx, {
      runId: run.runId,
      family: labEventFamily(objective.source, 'day'),
      definition: {
        source: objective.source,
        period: 'day',
        win: objective.win,
        costs: { slippageBps: 5 },
        searchFrom: '2016-01-04',
        searchTo: '2024-12-31',
        lockbox: { from: '2025-01-02', to: '2026-12-16' },
      },
      engine: 'lab-event 1',
    }),
  );
  await push('lab_event_update', {
    savedEventId: savedId,
    madeAt: '2026-12-31T13:00:00.000Z',
    engine: 'lab-event 1',
    update: {
      kind: 'forward',
      from: '2026-12-17',
      to: '2026-12-31',
      rows: [{ symbol: 'QQQ', day: '2026-12-18', kind: 'outcome', move: 0.0123457 }],
    },
  });
});

afterAll(async () => {
  await t?.drop();
});

describe('Patterns read tools (N979)', () => {
  it('lists discovery runs with their type, source and verdict', async () => {
    const out = await call(member, 'list_discovery_runs');
    const runs = out.runs as Record<string, unknown>[];
    expect(runs[0]).toMatchObject({
      runNo,
      type: 'event',
      barSize: 'day',
      status: 'done',
      engine: 'lab-event 1',
      events: 41,
      verdict: { code: 'counted' },
      ranOn: { connectionId: host, isMlHost: true, companionVersion: '0.9.0' },
      objective: { source: { kind: 'event', lookedFor: { words: 'QQQ' } } },
    });
    expect(JSON.stringify(out)).not.toContain('2019-07-23');
  });

  it('gives one run with its count line and saved event, no per-event rows', async () => {
    const out = await call(member, 'get_discovery_run', { run: runNo });
    expect(out.result).toMatchObject({
      verdict: { code: 'counted' },
      countLine: expect.stringContaining('41 events'),
    });
    expect(out.savedEvent).toMatchObject({
      lockbox: { state: 'not_counted', opensAt: 30 },
      forward: { events: 1, windowComplete: 1, sharePositive: 1 },
    });
    const text = JSON.stringify(out);
    expect(text).not.toContain('2019-07-23');
    expect(text).not.toContain('2026-12-18');
    await expect(call(member, 'get_discovery_run', { run: 999 })).rejects.toThrow(
      /No discovery run/,
    );
  });

  it('lists saved events with counts and percentages', async () => {
    const out = await call(member, 'list_saved_events');
    expect(out.savedEvents).toEqual([
      expect.objectContaining({ runNo, forward: expect.objectContaining({ events: 1 }) }),
    ]);
  });

  it('reads the outlook record, models and studies', async () => {
    const outlook = await call(member, 'get_index_outlook_record');
    expect(outlook.record).toEqual([]);
    const reports = await call(member, 'get_model_and_study_reports');
    expect(Array.isArray(reports.models)).toBe(true);
    expect(Array.isArray(reports.studies)).toBe(true);
  });

  it('shows Setup to the owner only', async () => {
    await expect(call(member, 'get_patterns_setup')).rejects.toThrow(/Only the owner/);
    const out = await call(admin, 'get_patterns_setup');
    expect(Array.isArray(out.jobs)).toBe(true);
    expect(Array.isArray(out.data)).toBe(true);
  });
});
