/**
 * Prepares a load-test environment (load/README.md): mints one invite code per
 * account, signs up N accounts through the app's own API with those codes (so the
 * server can stay invite-only), marks their email verified, and gives each one M
 * saved strategies. Writes the accounts to load/users.json for k6 to sign in with.
 *
 *   APP_URL=http://localhost:3000 DATABASE_URL=… \
 *     pnpm --filter @tm/db load:seed [users] [strategiesPerUser]
 *
 * It refuses a non-local APP_URL unless LOAD_SEED_ALLOW_REMOTE names its host, and production always.
 * The accounts' password is LOAD_SEED_PASSWORD, or a new random one per run; it is kept only
 * in load/users.json (git ignores it). The end of the run prints how to remove the accounts.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createDefinition } from '@tm/domain';
import { eq, sql } from 'drizzle-orm';
import { createDb } from '../src/client';
import { loadOwnerDbEnv } from '../src/env';
import { mintInvites } from '../src/invites';
import { assertSeedTarget, removalInstructions, seedPassword } from '../src/load-seed';
import { users } from '../src/schema';

/** journey.js back-tests the strategy with this name. */
const LOAD_BACKTEST_NAME = 'Load back test SPY';

/**
 * The app limits sign-up to 5 and sign-in to 10 a minute per address, and every seed
 * request comes from one machine: on a 429, wait out the window and try again.
 */
async function withRetry(send: () => Promise<Response>): Promise<Response> {
  for (let attempt = 0; ; attempt += 1) {
    const res = await send();
    if (res.status !== 429 || attempt >= 6) return res;
    const wait = Number(res.headers.get('x-retry-after') ?? res.headers.get('retry-after') ?? 30);
    process.stdout.write(`rate limited, waiting ${wait} s\n`);
    await new Promise((done) =>
      setTimeout(done, (Number.isFinite(wait) ? wait : 30) * 1000 + 1000),
    );
  }
}

/**
 * A strategy that passes validation, so the k6 back-test step can run it: buy 10 SPY when
 * its daily close crosses above its 20-day average, sell 10 when it crosses back below.
 */
function backTestableDefinition(instrumentId: string, accountId: string) {
  const def = createDefinition();
  const close = (id: string) => ({
    kind: 'market' as const,
    id,
    instrumentId,
    field: 'close' as const,
    interval: '1d' as const,
    adjustment: 'split_and_dividend' as const,
    session: 'regular' as const,
    offset: 0,
  });
  const sma = (id: string) => ({
    kind: 'indicator' as const,
    id,
    name: 'SMA',
    params: { period: 20 },
    instrumentId,
    field: 'close' as const,
    interval: '1d' as const,
    adjustment: 'split_and_dividend' as const,
    session: 'regular' as const,
    offset: 0,
  });
  const order = (id: string, side: 'buy' | 'sell') => ({
    id,
    legLabel: id,
    instrumentId,
    accountId,
    side,
    quantity: { type: 'units' as const, value: '10', rounding: 'down' as const },
    orderType: 'market' as const,
    timeInForce: 'day' as const,
    timing: { mode: 'immediate' as const },
  });
  def.entry.condition.children = [
    {
      kind: 'comparison',
      id: 'entry-cross',
      left: close('m1'),
      operator: 'crosses_above',
      right: sma('i1'),
    },
  ] as typeof def.entry.condition.children;
  def.entry.orders = [order('buy-spy', 'buy')] as typeof def.entry.orders;
  def.exit.condition.children = [
    {
      kind: 'comparison',
      id: 'exit-cross',
      left: close('m2'),
      operator: 'crosses_below',
      right: sma('i2'),
    },
  ] as typeof def.exit.condition.children;
  def.exit.orders = [order('sell-spy', 'sell')] as typeof def.exit.orders;
  return def;
}

async function main(): Promise<void> {
  const appUrl = process.env.APP_URL ?? 'http://localhost:3000';
  assertSeedTarget(appUrl, process.env);
  const count = Number(process.argv[2] ?? '20');
  const perUser = Number(process.argv[3] ?? '5');
  const env = loadOwnerDbEnv();
  const { db, close } = createDb(env.DATABASE_URL, { max: 1 });
  const stamp = Date.now().toString(36);
  const accounts: { email: string; password: string }[] = [];
  try {
    const [spy] = await db.execute<{ id: string }>(
      sql`select id from instrument where symbol = 'SPY' order by asset_class limit 1`,
    );
    if (!spy)
      throw new Error('SPY is not in the instrument table; look it up in the app once first');
    // LOAD_SEED_REUSE=1 keeps the accounts already in load/users.json and only adds the
    // back-testable strategy to each; otherwise new accounts are signed up.
    const out = resolve(import.meta.dirname, '../../../load/users.json');
    const reuse = process.env.LOAD_SEED_REUSE === '1';
    const existing = reuse
      ? (JSON.parse(await readFile(out, 'utf8')) as { email: string; password: string }[])
      : [];
    const total = reuse ? existing.length : count;
    // New accounts share this run's password; reused ones keep the one users.json holds.
    const runPassword = reuse ? '' : seedPassword(process.env);
    // Invite-only servers (SIGNUP_MODE=invite, required with EMAIL_VERIFICATION=off) admit
    // each sign-up by a code; an open server ignores it.
    const codes = reuse ? [] : await mintInvites(db, count, { note: `load test ${stamp}` });
    for (let i = 0; i < total; i += 1) {
      const email = reuse ? (existing[i]?.email ?? '') : `load-${stamp}-${i}@example.test`;
      const password = reuse ? (existing[i]?.password ?? '') : runPassword;
      if (!reuse) {
        const signUp = await withRetry(() =>
          fetch(`${appUrl}/api/auth/sign-up/email`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: appUrl },
            body: JSON.stringify({
              name: `Load ${i}`,
              email,
              password,
              inviteCode: codes[i],
            }),
          }),
        );
        if (!signUp.ok) {
          throw new Error(
            `sign-up failed for ${email}: ${signUp.status} ${await signUp.text()}. ` +
              'Check the invite codes minted above were stored in the same database the app uses.',
          );
        }
        await db.update(users).set({ emailVerified: true }).where(eq(users.email, email));
      }
      const signIn = await withRetry(() =>
        fetch(`${appUrl}/api/auth/sign-in/email`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: appUrl },
          body: JSON.stringify({ email, password }),
        }),
      );
      if (!signIn.ok) throw new Error(`sign-in failed for ${email}: ${signIn.status}`);
      const cookie = (signIn.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
      const createStrategy = async (name: string, definition: unknown) => {
        const res = await fetch(`${appUrl}/api/v1/strategies`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: appUrl, cookie },
          body: JSON.stringify({ name, definition }),
        });
        if (!res.ok)
          throw new Error(`${name} failed for ${email}: ${res.status} ${await res.text()}`);
      };
      if (!reuse) {
        for (let s = 0; s < perUser - 1; s += 1) {
          await createStrategy(`Load strategy ${s + 1}`, createDefinition());
        }
      }
      // The account exists once the app has provisioned the workspace on the first API call.
      const [account] = await db.execute<{ id: string }>(sql`
        select a.id from trading_account a join "user" u on u.id = a.user_id
         where u.email = ${email} and a.is_active
         order by a.is_default desc, a.id limit 1`);
      if (!account) throw new Error(`no trading account for ${email}`);
      await createStrategy(LOAD_BACKTEST_NAME, backTestableDefinition(spy.id, account.id));
      accounts.push({ email, password });
      process.stdout.write(`${email} ready with a back-testable strategy\n`);
    }
    // Load accounts get the dev plan so plan limits do not shape the measurement.
    await db.execute(sql`
      update entitlement set plan_code = 'dev'
       where user_id in (select id from "user" where email like ${`load-${stamp}-%`})`);
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, `${JSON.stringify(accounts, null, 2)}\n`);
    process.stdout.write(`\n${accounts.length} accounts written to ${out}\n`);
    if (!reuse) process.stdout.write(removalInstructions(stamp, accounts.length));
  } finally {
    await close();
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`${(error as Error).message}\n`);
  process.exit(1);
});
