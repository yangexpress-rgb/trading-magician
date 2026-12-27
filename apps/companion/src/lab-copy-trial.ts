/**
 * Pattern Lab's copy from the market store tried on a clone of the companion's database (N896):
 *
 *   DATABASE_URL=<clone> TM_MARKET_STORE_DSN=<store or its clone> TM_LAB_PYTHON=<python with the trainer's
 *   requirements> npx tsx src/lab-copy-trial.ts on [--accept A,B] [--per-pass N]
 *   DATABASE_URL=<clone> npx tsx src/lab-copy-trial.ts off
 *   DATABASE_URL=<clone> TM_MARKET_STORE_DSN=<store or its clone> npx tsx src/lab-copy-trial.ts members corrected|held
 *   DATABASE_URL=<clone> npx tsx src/lab-copy-trial.ts relabel <run id> <new run id>
 *   DATABASE_URL=<clone> npx tsx src/lab-copy-trial.ts digest
 *
 * `on` and `off` run the companion's own lab passes until nothing is left to work out; `relabel`
 * works a run's labels out again under another id, so the stored run's stay; `digest` prints one
 * hash per table. `members` switches Pattern Lab's member list (N902) and changes nothing else: the
 * passes of `on` follow it. The corrected list is the store's, which the companion pulls from the app.
 * There is no cloud here: a pass that asks for a download stops with an error.
 * It refuses the live companion's database.
 */
import postgres from 'postgres';
import type { LabObjective } from '@tm/domain';
import { LAB_SCHEMA, runLabPass } from './lab';
import { storeLayOut } from './lab-copy';
import { labelRun } from './lab-labels';
import { memberListLines, memberListStatus, refusal, setMemberList } from './lab-members';
import { runProcess, TRAINER_DIR } from './python';
import { COMPANION_SCHEMA } from './store';
import { saveMembership } from './sync';

const [what = '', ...args] = process.argv.slice(2);
const flag = (name: string) => {
  const at = args.indexOf(name);
  return at < 0 ? undefined : args[at + 1];
};
const say = (line: string) => void process.stdout.write(`${line}\n`);
const needed = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

/** What rests on the bars, and what must never change. */
const TABLES: Record<string, string> = {
  bar: 'select instrument_id, day, open, high, low, close, volume, close_raw, volume_raw from lab.bar',
  feature: 'select * from lab.feature',
  rank: 'select * from lab.feature_rank',
  market: 'select * from lab.market',
  ml_feature: 'select instrument_id, day, v from lab.ml_feature',
  ml_label: 'select * from lab.ml_label',
  stored_labels: `select * from lab.label where run_id not like 'trial-%'`,
  trials: 'select * from lab.trial',
  runs: 'select * from lab.run',
  membership: 'select * from lab.membership',
  pattern_membership: 'select * from lab.pattern_membership',
};

async function digest(url: string): Promise<void> {
  const sql = postgres(url, { max: 5, connection: { default_transaction_read_only: true } });
  const lines = await Promise.all(
    Object.entries(TABLES).map(async ([name, query]) => {
      const [row] = await sql.unsafe<{ n: string; h: string }[]>(
        `select count(*)::text as n, coalesce(sum(hashtextextended(x::text, 0)), 0)::text as h from (${query}) x`,
      );
      return `${name} ${row?.n} ${row?.h}`;
    }),
  );
  lines.forEach(say);
  await sql.end();
}

async function passes(sql: postgres.Sql, on: boolean): Promise<void> {
  // As the companion does when it starts: a clone may be of an older version's database.
  for (const statement of LAB_SCHEMA) await sql.unsafe(statement);
  const accept = (flag('--accept') ?? '').split(',').filter(Boolean);
  const none = async () => {
    throw new Error('the trial has no cloud: something asked for a download');
  };
  const layOut = on
    ? storeLayOut({
        run: (a) =>
          runProcess(needed('TM_LAB_PYTHON'), a, {
            cwd: TRAINER_DIR,
            env: {
              PATH: process.env.PATH,
              HOME: process.env.HOME,
              DATABASE_URL: needed('DATABASE_URL'),
              TM_MARKET_STORE_DSN: needed('TM_MARKET_STORE_DSN'),
            },
          }),
      })
    : none;
  for (let pass = 1; pass <= 30; pass++) {
    const at = Date.now();
    const r = await runLabPass(sql, none, undefined, {
      symbolBars: none,
      log: say,
      version: 'trial',
      platform: 'trial',
      maxFeatureInstruments: Number(flag('--per-pass') ?? 200),
      copy: { settings: async () => ({ on, accept }), layOut },
    });
    say(
      `pass ${pass}: ${((Date.now() - at) / 1000).toFixed(1)} s; feature rows ${r.featureRows}, to go ${r.pendingFeatures}; ` +
        `ml rows ${r.mlFeatureRows}, to go ${r.pendingMlFeatures}; ranked days ${r.rankedDays}; checks failed ${r.checksFailed}`,
    );
    if (!r.pendingFeatures && !r.pendingMlFeatures && !r.featureRows && !r.rankedDays) return;
  }
  throw new Error('not settled after 30 passes');
}

async function members(sql: postgres.Sql, list: string | undefined): Promise<void> {
  if (list !== 'corrected' && list !== 'held') throw new Error('members corrected|held');
  for (const statement of [...COMPANION_SCHEMA, ...LAB_SCHEMA]) await sql.unsafe(statement);
  if (list === 'corrected') {
    const from = postgres(needed('TM_MARKET_STORE_DSN'), {
      max: 1,
      connection: { default_transaction_read_only: true },
    });
    const rows = await from<
      { group: string; symbol: string; id: string | null; from: string; to: string | null }[]
    >`
      select group_id as "group", symbol, app_instrument_id::text as id, from_date::text as "from",
             to_date::text as "to" from store.membership_period`;
    await from.end();
    await saveMembership(
      sql,
      rows.map((r) => ({
        groupId: r.group,
        symbol: r.symbol,
        instrumentId: r.id,
        fromDate: r.from,
        toDate: r.to,
      })),
      'membership_corrected',
    );
  }
  const status = await memberListStatus(sql);
  memberListLines(status).forEach(say);
  const why = list === 'corrected' ? refusal(status, true) : null;
  if (why) throw new Error(why);
  await setMemberList(sql, list);
  say(`switched to the ${list} list`);
}

const url = needed('DATABASE_URL');
const sql = postgres(url, { max: 4, onnotice: () => undefined });
try {
  const [at] = await sql<{ dir: string }[]>`select current_setting('data_directory') as dir`;
  if (!at || at.dir.includes('Trading Magician Companion'))
    throw new Error('this is the live companion’s database: the trial runs on a clone');
  if (what === 'on' || what === 'off') await passes(sql, what === 'on');
  else if (what === 'members') await members(sql, args[0]);
  else if (what === 'digest') await digest(url);
  else if (what === 'relabel') {
    const [run, copy] = args;
    if (!run || !copy?.startsWith('trial-'))
      throw new Error('relabel <run id> <new run id starting with trial->');
    const [row] = await sql<{ spec: { objective: LabObjective } }[]>`
      select spec from lab.run where id = ${run}`;
    if (!row) throw new Error(`no run ${run}`);
    const summary = await labelRun(
      sql,
      { id: copy, objective: row.spec.objective },
      { signal: new AbortController().signal, progress: async () => undefined },
    );
    say(JSON.stringify(summary));
  } else throw new Error('on | off | members | relabel | digest');
} finally {
  await sql.end();
}
