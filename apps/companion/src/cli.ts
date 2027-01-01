#!/usr/bin/env -S npx tsx
import { createInterface } from 'node:readline/promises';
import { CompanionClient } from './api';
import { companionHome } from './paths';
import { COMPANION_VERSION, platformName, runCompanion } from './companion';
import { newConfig, readConfig, tokenHint, writeConfig } from './config';
import type { AlpacaCheckRead } from './lab-index';
import { connectRunningStore, startLocalStore, type LocalStore } from './store';
import { jobStates } from './sync';
import { join } from 'node:path';
import { backupMlStore, backupRefusal, ML_BACKUP_ENV, mlBackupDir } from './ml-backup';
import type * as OutlookBackup from './outlook-backup';

/**
 * The companion's command line, until S3's setup flow wraps it:
 *
 *   tm-companion pair --api https://… [--token tma_…]   (token read from stdin if left out)
 *   tm-companion run                                     (runs until stopped)
 *   tm-companion status
 *   tm-companion forget                                  (removes the local pairing only)
 *   tm-companion move-data [--list]                      (copies the cloud's research data here, then checks it;
 *                                                         --list only prints what it copies and what stays in the cloud)
 *   tm-companion mark-cloud-copies                       (marks copied cloud outputs as already sent)
 *   tm-companion flow-report                             (flow signals P1: fill state, coverage, checks 6 and 8)
 *   tm-companion flow-status                             (read only: the fill's state and the store's rows by year)
 *   tm-companion flow-eval                               (flow signals P2: the breakout evaluation; read only)
 *   tm-companion trackb-plan                             (Track B S1: draw the sample days, once)
 *   tm-companion trackb-ingest --symbol SPY              (Track B S1: fetch, store and tie out every sample day)
 *   tm-companion trackb-report --symbol SPY              (Track B S1: the stage report from what is stored)
 *   tm-companion exthours-fetch --symbol SPY             (Extended-hours study: fetch T 16:00-17:16 + T+1 04:00-10:46 ET, bars)
 *   tm-companion exthours-run --symbol SPY               (Extended-hours study: per-day table, summary, verify)
 *   tm-companion exthours-study <register|results> <file.json> [--conclusion <c.json>] [--report-url <url>]
 *                                                         (Extended-hours study: write the STUDY record file;
 *                                                         results needs the approved conclusion wording)
 *   tm-companion study-register <file.json>              (study records: register a study and lock its bar, before the run)
 *   tm-companion study-results <file.json>               (study records: send a study's results, after the run;
 *                                                         a flow-eval result file becomes STUDY-1's results)
 *   tm-companion ml-backup [<folder>|off|now]            (ML feature store: the folder its Parquet files are copied
 *                                                         to after each build, one previous copy kept; restart
 *                                                         `run` to apply; with no argument, shows the setting)
 *   tm-companion backtest-store [<module>|off]           (N817: the market store module the Mac Studio's back tests
 *                                                         read bars from, an absolute path to a module exporting
 *                                                         openBarStore; restart `run` to apply; no argument shows it)
 *   tm-companion backtest-slots [<n>|auto]              (N868: how many back tests run side by side, 1 to 12; auto
 *                                                         works it out from the cores and the memory; restart
 *                                                         `run` to apply; no argument shows it)
 *   tm-companion store-read <arrivals|snapshots|outcomes|series|counts> (N831: read-only looks at the running
 *                                                         companion's store; the database refuses writes on it)
 *   tm-companion lab-features <check|repair> [--json]    (N840: compares every stored Pattern Lab feature with its
 *                                                         bars; check only reads, repair marks the stocks that
 *                                                         differ and the running companion works them out again)
 *   tm-companion ml-features <check|correct> [--from YYYY-MM-DD] [--json] (N856: compares ml_v1's volume columns with
 *                                                         the bars; correct replaces them and keeps the rows before)
 *   tm-companion lab-bars <status|compare|switch store|switch lab> [--symbols A,B] [--from DAY] [--to DAY] [--out FILE]
 *                                                         (N866: whether the ML and research readers read this lab's own
 *                                                         bars or the Mac Studio's market store; `switch store` compares
 *                                                         every bar they read first and moves them only on an exact match)
 *   tm-companion lab-bars copy <status|on|off> [--accept A,B,YYYY-MM-DD]
 *   tm-companion lab-bars members <status|corrected|held>
 *                                                         (N896: Pattern Lab's daily bars copied from the market store
 *                                                         after each night update; off puts the kept values back)
 *   tm-companion lab-corrections [--from YYYY-MM-DD] [--json] (N860: which daily bars a later read changed, and by
 *                                                         how much; read-only, the last 14 days by default)
 */

const out = (line: string) => process.stdout.write(`${line}\n`);
const err = (line: string) => process.stderr.write(`${line}\n`);
const stamp = (line: string) => out(`${new Date().toISOString()} ${line}`);

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

async function readToken(): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: false });
  if (process.stdin.isTTY) process.stderr.write('Paste the pairing token: ');
  for await (const line of rl) {
    rl.close();
    return line.trim();
  }
  return '';
}

async function pair(args: string[], home: string): Promise<number> {
  const apiBase = flag(args, 'api');
  if (!apiBase) {
    err('Usage: tm-companion pair --api https://your-trading-magician-site [--token tma_…]');
    return 2;
  }
  const token = flag(args, 'token') ?? (await readToken());
  if (!token.startsWith('tma_')) {
    err(
      'That is not a pairing token. Copy it from Settings › Local research storage › Pair a companion.',
    );
    return 2;
  }
  const config = newConfig({ apiBase, token }, await readConfig(home));
  const client = new CompanionClient({ apiBase: config.apiBase, token: config.token });
  const reply = await client.hello({ version: COMPANION_VERSION, platform: platformName() });
  await writeConfig(home, config);
  out(`Paired. Trading Magician saw this companion at ${reply.seenAt}.`);
  out(`Settings are in ${home}. Start it with: tm-companion run`);
  return 0;
}

async function run(home: string): Promise<number> {
  const config = await readConfig(home);
  if (!config) {
    err('Not paired yet. Run: tm-companion pair --api https://your-trading-magician-site');
    return 2;
  }
  const controller = new AbortController();
  const stop = () => {
    stamp('Stopping…');
    controller.abort();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  stamp(`Companion ${COMPANION_VERSION} for ${config.apiBase} (token ${tokenHint(config.token)})`);
  const reason = await runCompanion({ home, config, signal: controller.signal, log: stamp });
  if (reason.kind === 'unpaired') {
    err(`${reason.message}`);
    return 3;
  }
  stamp('Stopped.');
  return 0;
}

async function status(home: string): Promise<number> {
  const config = await readConfig(home);
  if (!config) {
    out('Not paired.');
    return 0;
  }
  out(`Paired to ${config.apiBase} since ${config.pairedAt} (token ${tokenHint(config.token)}).`);
  out(`Data folder: ${home}`);
  const local = { home, port: config.pgPort, password: config.pgPassword };
  const store = (await connectRunningStore(local)) ?? (await startLocalStore(local));
  try {
    const [counts] = await store.sql<{ instruments: number; periods: number }[]>`
      select (select count(*)::int from companion.instrument) as instruments,
             (select count(*)::int from companion.membership_period) as periods`;
    out(
      `Reference data: ${counts?.instruments ?? 0} instruments, ${counts?.periods ?? 0} membership periods.`,
    );
    for (const s of await jobStates(store.sql)) {
      const last = s.okAt ? s.okAt.toISOString() : 'never';
      out(`  ${s.job}: last ok ${last}${s.error ? `; last error: ${s.error}` : ''}`);
    }
  } finally {
    await store.stop();
  }
  return 0;
}

async function moveData(home: string, args: string[]): Promise<number> {
  if (args.includes('--list')) {
    const { dataMoveListing } = await import('./study');
    const listing = dataMoveListing();
    out('The data move copies these cloud tables here:');
    for (const t of listing.copied) out(`  ${t}`);
    out('These stay in the cloud only (never copied):');
    for (const t of listing.cloudOnly) out(`  ${t}`);
    return 0;
  }
  const config = await readConfig(home);
  if (!config) {
    err('Not paired yet. Run: tm-companion pair --api https://your-trading-magician-site');
    return 2;
  }
  const { CloudData } = await import('./cloud-data');
  const { moveResearchData } = await import('./data-move');
  const { writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const local = { home, port: config.pgPort, password: config.pgPassword };
  const store = (await connectRunningStore(local)) ?? (await startLocalStore(local));
  try {
    const client = new CompanionClient({ apiBase: config.apiBase, token: config.token });
    const result = await moveResearchData(store.sql, new CloudData(client), stamp);
    const report = join(home, `data-move-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    await writeFile(report, JSON.stringify(result, null, 2));
    for (const c of result.verify) out(`  ${c.table}: cloud ${c.cloudRows}, here ${c.localAfter}`);
    out(result.verified ? 'VERIFIED' : 'NOT VERIFIED: run move-data again');
    out(`Report: ${report}`);
    return result.verified ? 0 : 1;
  } finally {
    await store.stop();
  }
}

async function markCopies(home: string): Promise<number> {
  const config = await readConfig(home);
  if (!config) {
    err('Not paired yet. Run: tm-companion pair --api https://your-trading-magician-site');
    return 2;
  }
  const { CloudData } = await import('./cloud-data');
  const { markCloudCopies } = await import('./data-move');
  const local = { home, port: config.pgPort, password: config.pgPassword };
  const store = (await connectRunningStore(local)) ?? (await startLocalStore(local));
  try {
    const client = new CompanionClient({ apiBase: config.apiBase, token: config.token });
    await markCloudCopies(store.sql, new CloudData(client), stamp);
    return 0;
  } finally {
    await store.stop();
  }
}

async function flowReport(home: string): Promise<number> {
  const config = await readConfig(home);
  if (!config) {
    err('Not paired yet. Run: tm-companion pair --api https://your-trading-magician-site');
    return 2;
  }
  const { CloudData } = await import('./cloud-data');
  const flow = await import('./flow');
  const { writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const local = { home, port: config.pgPort, password: config.pgPassword };
  const store = (await connectRunningStore(local)) ?? (await startLocalStore(local));
  try {
    const client = new CompanionClient({ apiBase: config.apiBase, token: config.token });
    const cloud = new CloudData(client);
    stamp('fill state');
    const fill = await flow.readFlowFillState(store.sql);
    stamp('coverage');
    const coverage = await flow.flowCoverage(store.sql);
    stamp('check 6');
    const spot = await flow.spotCheck(store.sql, cloud, [
      { symbol: 'AAPL', asOf: '2024-08-05' },
      { symbol: 'JPM', asOf: '2023-03-13' },
      { symbol: 'XOM', asOf: '2025-04-04' },
      { symbol: 'NVDA', asOf: '2026-11-20' },
    ]);
    stamp('check 8');
    const split = await flow.splitCheck(store.sql, cloud, {
      symbol: 'NVDA',
      date: '2024-06-10',
      ratio: 10,
    });
    const split2 = await flow.splitCheck(store.sql, cloud, {
      symbol: 'AVGO',
      date: '2024-07-15',
      ratio: 10,
    });
    const result = {
      madeAt: new Date().toISOString(),
      fill,
      coverage,
      spot,
      split: { NVDA: split, AVGO: split2 },
    };
    const file = join(home, `flow-report-${result.madeAt.replace(/[:.]/g, '-')}.json`);
    await writeFile(file, JSON.stringify(result, null, 2));
    out(`Report: ${file}`);
    return 0;
  } finally {
    await store.stop();
  }
}

async function flowStatus(home: string): Promise<number> {
  const config = await readConfig(home);
  if (!config) {
    err('Not paired yet. Run: tm-companion pair --api https://your-trading-magician-site');
    return 2;
  }
  const local = { home, port: config.pgPort, password: config.pgPassword };
  const store = (await connectRunningStore(local)) ?? (await startLocalStore(local));
  try {
    // Read only: one transaction that cannot write.
    await store.sql.begin('read only', async (tx) => {
      const [state] = await tx`select detail from companion.sync_state where job = 'flow-fill'`;
      out(`flow-fill: ${JSON.stringify(state?.detail ?? null)}`);
      const years = await tx`
        select extract(year from as_of)::int as year, count(*)::int as rows,
               count(close_ret)::int as with_ratios,
               count(*) filter (where high_rel > low_rel)::int as ranged,
               count(*) filter (where "values" ? 'close_location')::int as close_location,
               count(*) filter (where "values" ? 'abnormal_volume')::int as abnormal_volume,
               count(distinct instrument_id)::int as instruments
        from factor_snapshot group by 1 order by 1`;
      out('year rows with_ratios ranged close_location abnormal_volume instruments');
      for (const y of years)
        out(
          `${y.year} ${y.rows} ${y.with_ratios} ${y.ranged} ${y.close_location} ${y.abnormal_volume} ${y.instruments}`,
        );
      const [cov] = await tx`
        select count(*)::int as dates, min(as_of)::text as first, max(as_of)::text as last
        from factor_coverage where factor = '_rows'`;
      const [days] = await tx`
        select count(distinct as_of)::int as dates, min(as_of)::text as first, max(as_of)::text as last
        from factor_snapshot`;
      out(`coverage _rows dates: ${JSON.stringify(cov)}; snapshot dates: ${JSON.stringify(days)}`);
    });
  } finally {
    await store.stop();
  }
  return 0;
}

/** Flow signals P2 (N562): the §7 evaluation. Reads the store and the cloud; writes only its report files. */
async function flowEval(home: string): Promise<number> {
  const config = await readConfig(home);
  if (!config) {
    err('Not paired yet. Run: tm-companion pair --api https://your-trading-magician-site');
    return 2;
  }
  const { CloudData } = await import('./cloud-data');
  const run = await import('./flow-eval-run');
  const { writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const local = { home, port: config.pgPort, password: config.pgPassword };
  const store = (await connectRunningStore(local)) ?? (await startLocalStore(local));
  try {
    const client = new CompanionClient({ apiBase: config.apiBase, token: config.token });
    const cloud = new CloudData(client, { pollMs: 4_000 });
    const result = await run.runFlowEvaluation({
      sql: store.sql,
      cloud,
      cacheFile: join(home, 'flow-eval-bars.json'),
      today: new Date().toISOString().slice(0, 10),
      log: stamp,
    });
    const stampName = result.madeAt.replace(/[:.]/g, '-');
    const full = join(home, `flow-eval-${stampName}.json`);
    const short = join(home, `flow-eval-short-${stampName}.json`);
    await writeFile(full, JSON.stringify(result, run.round6));
    await writeFile(short, JSON.stringify(run.shortReport(result), run.round6));
    out(`Full: ${full}`);
    out(`Short: ${short}`);
    return 0;
  } finally {
    await store.stop();
  }
}

/** Track B (brief v0.2, N559): the S1 commands. They read and write only the companion's trackb folder. */
async function trackb(command: string, args: string[], home: string): Promise<number> {
  const config = await readConfig(home);
  if (!config) {
    err('Not paired yet. Run: tm-companion pair --api https://your-trading-magician-site');
    return 2;
  }
  const tb = await import('./trackb');
  const { ensurePython, runProcess, TRAINER_DIR } = await import('./python');
  const symbol = (flag(args, 'symbol') ?? 'SPY').toUpperCase();
  if (symbol !== 'SPY' && symbol !== 'QQQ') {
    err('Track B studies SPY and QQQ only.');
    return 2;
  }
  if (command === 'trackb-plan') {
    const plan = await tb.makePlan(
      home,
      new Date().toISOString().slice(0, 10),
      args.includes('--force'),
      args.includes('--top-up'),
    );
    out(
      `Pool ${plan.pool.from}..${plan.pool.to}: ${plan.pool.days} days; VIX calm ≤ ${plan.terciles.calmMax}, stressed ≥ ${plan.terciles.stressedMin}`,
    );
    for (const s of tb.STRATA)
      out(
        `  ${s}: ${plan.picked[s].length} picked, ${plan.order[s].length} in order, at most ${plan.monthCap?.[s] ?? tb.TRACKB_MONTH_CAP} a month`,
      );
    return 0;
  }
  const python = await ensurePython(home, stamp);
  await tb.ensurePyarrow(python, home, stamp);
  if (command === 'trackb-ingest') {
    const client = new CompanionClient({ apiBase: config.apiBase, token: config.token });
    const perMinute = Number(flag(args, 'calls') ?? tb.TRACKB_CALLS_PER_MINUTE);
    await tb.runIngest({
      home,
      cloud: tb.sipPages(client, new tb.CallPacer(perMinute)),
      python,
      symbol,
      concurrency: Number(flag(args, 'concurrency') ?? tb.TRACKB_CONCURRENCY),
      log: stamp,
    });
    out('Ingestion finished. Next: tm-companion trackb-report');
    return 0;
  }
  const r = await runProcess(
    python,
    ['-m', 'trackb.s1_report', '--home', tb.trackbDir(home), '--symbol', symbol],
    { cwd: TRAINER_DIR, env: { PATH: process.env.PATH, HOME: process.env.HOME }, log: out },
  );
  return r.code;
}

/** The extended-hours entry study (brief v0.1, N655): research only, reads and writes the trackb folder. */
async function exthours(command: string, args: string[], home: string): Promise<number> {
  const tb = await import('./trackb');
  const ex = await import('./exthours');
  const { ensurePython, runProcess, TRAINER_DIR } = await import('./python');
  const python = await ensurePython(home, stamp);
  await tb.ensurePyarrow(python, home, stamp);
  const py = (pyArgs: string[]) =>
    runProcess(python, ['-m', 'trackb.exthours', ...pyArgs], {
      cwd: TRAINER_DIR,
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      log: out,
    });
  if (command === 'exthours-study') {
    const [kind, file] = args;
    if ((kind !== 'register' && kind !== 'results') || !file) {
      err(
        'Usage: tm-companion exthours-study <register|results> <file.json> [--conclusion <c.json>] [--report-url <url>]',
      );
      return 2;
    }
    const extra: string[] = [];
    for (const name of ['conclusion', 'report-url']) {
      const v = flag(args, name);
      if (v) extra.push(`--${name}`, v);
    }
    const r = await py([kind, '--home', tb.trackbDir(home), '--out', file, ...extra]);
    if (r.code === 0)
      out(`Next: tm-companion study-${kind === 'register' ? 'register' : 'results'} ${file}`);
    return r.code;
  }
  const symbol = (flag(args, 'symbol') ?? 'SPY').toUpperCase();
  if (symbol !== 'SPY' && symbol !== 'QQQ') {
    err('The extended-hours study covers SPY and QQQ only (brief §5).');
    return 2;
  }
  if (command === 'exthours-fetch') {
    const config = await readConfig(home);
    if (!config) {
      err('Not paired yet. Run: tm-companion pair --api https://your-trading-magician-site');
      return 2;
    }
    const client = new CompanionClient({ apiBase: config.apiBase, token: config.token });
    const perMinute = Number(flag(args, 'calls') ?? tb.TRACKB_CALLS_PER_MINUTE);
    const r = await ex.runFetch({
      home,
      cloud: tb.sipPages(client, new tb.CallPacer(perMinute)),
      python,
      symbol,
      openPages: Number(flag(args, 'pages') ?? ex.EXTHOURS_OPEN_PAGES),
      log: stamp,
    });
    out(
      `${symbol}: ${r.fetched} windows fetched; failed: ${r.failed.join(', ') || 'none'}${r.stopped ? ' (stopped early: run again)' : ''}`,
    );
    return r.failed.length || r.stopped ? 1 : 0;
  }
  const pairs = await ex.writePairs(home, symbol);
  const missing = pairs.filter((p) => !p.afternoon || !p.morning).length;
  if (missing) out(`${symbol}: ${missing} study days lack a stored window (counted as no data).`);
  const run = await py(['run', '--home', tb.trackbDir(home), '--symbol', symbol]);
  if (run.code !== 0) return run.code;
  return (await py(['verify', '--home', tb.trackbDir(home), '--symbol', symbol])).code;
}

async function forget(home: string): Promise<number> {
  const { rm } = await import('node:fs/promises');
  const { configPath } = await import('./paths');
  await rm(configPath(home), { force: true });
  out('This computer no longer holds the pairing token. The local research data is kept.');
  out('Also unpair it in Trading Magician › Settings › Local research storage.');
  return 0;
}

/** Study records (brief v0.2 §6.1, N568): the two uploads, from a study file. */
async function studyUpload(command: string, args: string[], home: string): Promise<number> {
  const file = args[0];
  if (!file) {
    err(`Usage: tm-companion ${command} <file.json>`);
    return 2;
  }
  const config = await readConfig(home);
  if (!config) {
    err('Not paired yet. Run: tm-companion pair --api https://your-trading-magician-site');
    return 2;
  }
  const { sendStudyUpload } = await import('./study');
  const client = new CompanionClient({ apiBase: config.apiBase, token: config.token });
  const kind = command === 'study-register' ? 'study_register' : 'study_results';
  const sent = await sendStudyUpload(client, kind, file);
  out(
    `${sent.duplicate ? 'Already sent' : 'Sent'} ${kind === 'study_register' ? 'registration' : 'results'} for ${sent.key} (push ${sent.pushId}).`,
  );
  if (sent.actuals) {
    out('Actuals sent (as stored in the file):');
    for (const [scope, values] of Object.entries(sent.actuals))
      out(`  ${scope}: ${JSON.stringify(values)}`);
  }
  // The worker applies pushes on its next pass: wait for the outcome, so a refusal is seen here.
  const { waitForPush } = await import('./study');
  const outcome = await waitForPush(client, sent.pushId);
  if (outcome.state === 'refused') {
    err(`Refused: ${outcome.error}`);
    return 1;
  }
  out(outcome.state === 'applied' ? 'Applied.' : 'Still waiting to be applied; check again later.');
  return 0;
}

/**
 * Pattern Lab (N745): what Alpaca still holds for former members the app can't
 * match. `lab-delisted-probe [SYMBOL ...] [--all]`; prints one line a symbol.
 */
async function labDelistedProbe(args: string[], home: string): Promise<number> {
  const config = await readConfig(home);
  if (!config) {
    err('Not paired yet. Run: tm-companion pair --api https://your-trading-magician-site');
    return 2;
  }
  const { CloudData } = await import('./cloud-data');
  const probe = await import('./lab-delisted');
  const local = { home, port: config.pgPort, password: config.pgPassword };
  const store = (await connectRunningStore(local)) ?? (await startLocalStore(local));
  try {
    const client = new CompanionClient({ apiBase: config.apiBase, token: config.token });
    const cloud = new CloudData(client, { pollMs: 3_000 });
    const named = args.filter((a) => !a.startsWith('--')).map((a) => a.toUpperCase());
    const symbols = named.length > 0 ? named : await probe.unmatchedMembers(store.sql);
    const end = new Date().toISOString().slice(0, 10);
    const rows = await probe.probeSymbols(store.sql, cloud, symbols, end);
    for (const r of rows)
      out(
        `${r.symbol.padEnd(6)} member ${r.memberFrom}..${r.memberTo ?? 'now'}  bars ${String(r.bars).padStart(5)}  ${r.first ?? '-'}..${r.last ?? '-'}  ${r.verdict}`,
      );
    const count = (v: string) => rows.filter((r) => r.verdict === v).length;
    out(
      `covered ${count('covered')}, partial ${count('partial')}, none ${count('none')} of ${rows.length}`,
    );
    return 0;
  } finally {
    await store.stop();
  }
}

/**
 * Members' share counts as filed, for the index outlook's member rebuild (spec v1.3 §5):
 * `lab-shares fetch [--refresh]` asks the cloud's company feed for every member not yet
 * fetched; `lab-shares gaps` lists members without a usable filed count on days they were in
 * an index; `lab-shares rejected` lists counts rejected against the diluted share count.
 */
/**
 * Members' earnings releases for the index outlook (Phase 2 step 1): `fetch` stores the app's
 * 8-K releases for every member it still lists, plus the checked foreign-filer table;
 * `coverage` prints, per index and year, the member-days of companies with releases on file.
 */
async function labEarnings(args: string[], home: string): Promise<number> {
  const action = args[0];
  if (action !== 'fetch' && action !== 'coverage' && action !== 'contact') {
    err('Usage: tm-companion lab-earnings <fetch|coverage|contact <email>>');
    return 2;
  }
  const config = await readConfig(home);
  if (!config) {
    err('Not paired yet. Run: tm-companion pair --api https://your-trading-magician-site');
    return 2;
  }
  if (action === 'contact') {
    const email = (args[1] ?? '').trim();
    if (!/^[^\s@<>()"]{1,64}@[^\s@<>()"]{1,190}\.[A-Za-z]{2,}$/.test(email)) {
      err(
        'Usage: tm-companion lab-earnings contact <email> (the SEC asks automated clients for one)',
      );
      return 2;
    }
    await writeConfig(home, { ...config, secContact: email });
    out("SEC contact saved in this computer's companion settings.");
    return 0;
  }
  const contact = config.secContact ?? '';
  if (action === 'fetch' && !contact) {
    err(
      'The SEC asks automated clients for a contact email. Save yours once: tm-companion lab-earnings contact <email>',
    );
    return 2;
  }
  const earnings = await import('./lab-earnings');
  const local = { home, port: config.pgPort, password: config.pgPassword };
  const store = (await connectRunningStore(local)) ?? (await startLocalStore(local));
  try {
    if (action === 'fetch') {
      await earnings.fetchEarningsReleases(store.sql, earnings.secReader(contact), {
        log: out,
      });
    }
    out('index   year  member-days  with releases on file');
    for (const r of await earnings.earningsCoverage(store.sql))
      out(
        `${r.group.padEnd(6)}  ${r.year}  ${String(r.memberDays).padStart(11)}  ${String(r.covered).padStart(9)} (${((100 * r.covered) / Math.max(r.memberDays, 1)).toFixed(2)}%)`,
      );
    out(
      'Coverage by index weight per year: the feature build writes it to the manifest (inputs.earnings).',
    );
    return 0;
  } finally {
    await store.stop();
  }
}

async function labShares(args: string[], home: string): Promise<number> {
  const action = args[0];
  if (action !== 'fetch' && action !== 'gaps' && action !== 'rejected') {
    err('Usage: tm-companion lab-shares <fetch|gaps|rejected> [--refresh]');
    return 2;
  }
  const config = await readConfig(home);
  if (!config) {
    err('Not paired yet. Run: tm-companion pair --api https://your-trading-magician-site');
    return 2;
  }
  const shares = await import('./lab-shares');
  const local = { home, port: config.pgPort, password: config.pgPassword };
  const store = (await connectRunningStore(local)) ?? (await startLocalStore(local));
  try {
    if (action === 'fetch') {
      const { CloudData } = await import('./cloud-data');
      const client = new CompanionClient({ apiBase: config.apiBase, token: config.token });
      const cloud = new CloudData(client, { pollMs: 2_000 });
      const r = await shares.fetchShareCounts(store.sql, cloud, {
        refresh: args.includes('--refresh'),
        log: out,
      });
      out(
        `${r.withCounts} of ${r.members} member(s) asked have filed share counts; ${r.withWeighted} have weighted-average counts.`,
      );
      return 0;
    }
    if (action === 'rejected') {
      const rejected = await shares.rejectedShareCounts(store.sql);
      out('symbol    period end   filed count        diluted (implied)  accession');
      for (const r of rejected)
        out(
          `${r.symbol.padEnd(9)} ${r.periodEnd}   ${String(Math.round(r.shares)).padStart(16)}   ${String(Math.round(r.impliedDiluted)).padStart(16)}  ${r.accession}`,
        );
      out(`${rejected.length} filed count(s) rejected against the diluted share count.`);
      return 0;
    }
    const gaps = await shares.shareGaps(store.sql);
    out('symbol    member-days without a filed or weighted count   first .. last');
    for (const g of gaps)
      out(
        `${g.symbol.padEnd(9)} ${String(g.memberDays).padStart(10)}   ${g.firstGap} .. ${g.lastGap}`,
      );
    out(`${gaps.length} member(s) with gaps.`);
    return 0;
  } finally {
    await store.stop();
  }
}

/**
 * `lab-minute fetch --dir <folder> [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--concurrency N]`
 * stores S&P 500 members' one-minute bars for the volume-profile levels study,
 * one gzip CSV and manifest a day (spec v1.1; resumable). Only days before
 * 2020-01-01 are fetched; the folder must not be cloud-synced.
 */
async function labMinute(args: string[], home: string): Promise<number> {
  const dir = flag(args, 'dir');
  if (args[0] !== 'fetch' || !dir) {
    err(
      'Usage: tm-companion lab-minute fetch --dir <local folder> [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--concurrency N]',
    );
    return 2;
  }
  const config = await readConfig(home);
  if (!config) {
    err('Not paired yet. Run: tm-companion pair --api https://your-trading-magician-site');
    return 2;
  }
  const minute = await import('./lab-minute');
  const local = { home, port: config.pgPort, password: config.pgPassword };
  const store = (await connectRunningStore(local)) ?? (await startLocalStore(local));
  try {
    const { CloudData } = await import('./cloud-data');
    const client = new CompanionClient({ apiBase: config.apiBase, token: config.token });
    const cloud = new CloudData(client, { pollMs: 2_000 });
    const from = flag(args, 'from');
    const to = flag(args, 'to');
    const stored = await minute.fetchMinutes(store.sql, cloud, {
      dir,
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      concurrency: Number(flag(args, 'concurrency') ?? 4),
      log: out,
    });
    out(`Stored ${stored} day(s).`);
    return 0;
  } finally {
    await store.stop();
  }
}

/**
 * Members' pre-market and 09:30 bars for the index outlook (spec v1.3 §5):
 * `lab-premarket fetch [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--concurrency N] [--sample DAYS_A_YEAR]`
 * stores every trading day not yet stored (resumable); `lab-premarket coverage`
 * prints the share of members with a pre-market trade by 09:05, by year;
 * `lab-premarket repair [--concurrency N]` fetches again the rows whose ticker
 * for the day changed and empties stored rows that are another company's.
 */
async function labPremarket(args: string[], home: string): Promise<number> {
  const action = args[0];
  if (action !== 'fetch' && action !== 'coverage' && action !== 'repair') {
    err(
      'Usage: tm-companion lab-premarket <fetch|coverage|repair> [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--concurrency N] [--sample DAYS_A_YEAR]',
    );
    return 2;
  }
  const config = await readConfig(home);
  if (!config) {
    err('Not paired yet. Run: tm-companion pair --api https://your-trading-magician-site');
    return 2;
  }
  const premarket = await import('./lab-premarket');
  const local = { home, port: config.pgPort, password: config.pgPassword };
  const store = (await connectRunningStore(local)) ?? (await startLocalStore(local));
  try {
    if (action === 'fetch') {
      const { CloudData } = await import('./cloud-data');
      const client = new CompanionClient({ apiBase: config.apiBase, token: config.token });
      const cloud = new CloudData(client, { pollMs: 2_000 });
      const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
      const from = flag(args, 'from');
      const stored = await premarket.fetchPremarket(store.sql, cloud, {
        ...(from ? { from } : {}),
        to: flag(args, 'to') ?? yesterday,
        concurrency: Number(flag(args, 'concurrency') ?? 8),
        ...(flag(args, 'sample') ? { samplePerYear: Number(flag(args, 'sample')) } : {}),
        log: out,
      });
      out(`Stored ${stored} day(s).`);
      return 0;
    }
    if (action === 'repair') {
      const { CloudData } = await import('./cloud-data');
      const client = new CompanionClient({ apiBase: config.apiBase, token: config.token });
      const cloud = new CloudData(client, { pollMs: 2_000 });
      const repair = await premarket.repairPremarket(store.sql, cloud, {
        concurrency: Number(flag(args, 'concurrency') ?? 8),
        log: out,
      });
      out(`Fetched again ${repair.refetched} row(s) under the member's ticker for the day.`);
      out(`Emptied ${repair.emptied.length} stored row(s) that were another company's.`);
      for (const line of repair.emptied) out(`  ${line}`);
      out(
        `${repair.otherCompanies.length} member(s) held another company's bars throughout (every such row emptied).`,
      );
      for (const line of repair.otherCompanies) out(`  ${line}`);
      return 0;
    }
    for (const statement of premarket.LAB_PREMARKET_SCHEMA) await store.sql.unsafe(statement);
    out('year  days  median share traded by 09:05  lowest day  median with a 09:30 bar');
    for (const y of await premarket.premarketCoverage(store.sql))
      out(
        `${y.year}  ${String(y.days).padStart(4)}  ${(y.medianShare * 100).toFixed(2).padStart(29)}%  ${(y.minShare * 100).toFixed(2).padStart(9)}%  ${(y.medianOpenShare * 100).toFixed(2).padStart(22)}%`,
      );
    return 0;
  } finally {
    await store.stop();
  }
}

/**
 * Members' after-hours trading for the index outlook's evening (outlook-model 4, reading 52):
 * `lab-afterhours fetch [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--concurrency N] [--sample DAYS_A_YEAR]`
 * stores every trading day not yet stored with some member trading (resumable);
 * `lab-afterhours coverage` prints the share of members with a trade after the close, by year.
 */
async function labAfterHours(args: string[], home: string): Promise<number> {
  const action = args[0];
  if (action !== 'fetch' && action !== 'coverage') {
    err(
      'Usage: tm-companion lab-afterhours <fetch|coverage> [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--concurrency N] [--sample DAYS_A_YEAR] [--again DAY,DAY|large]',
    );
    return 2;
  }
  const config = await readConfig(home);
  if (!config) {
    err('Not paired yet. Run: tm-companion pair --api https://your-trading-magician-site');
    return 2;
  }
  const afterhours = await import('./lab-afterhours');
  const local = { home, port: config.pgPort, password: config.pgPassword };
  const store = (await connectRunningStore(local)) ?? (await startLocalStore(local));
  try {
    if (action === 'fetch') {
      const { CloudData } = await import('./cloud-data');
      const client = new CompanionClient({ apiBase: config.apiBase, token: config.token });
      const cloud = new CloudData(client, { pollMs: 2_000 });
      const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
      const from = flag(args, 'from');
      // `--again large`: the days with a stored large move or a row the retired 30% check emptied,
      // read again under the large-move rule (owner, 2026-12-19); or named days.
      const againFlag = flag(args, 'again');
      for (const statement of afterhours.LAB_AFTERHOURS_SCHEMA) await store.sql.unsafe(statement);
      const again =
        againFlag === 'large'
          ? await afterhours.largeMoveDays(store.sql)
          : againFlag
            ? againFlag.split(',').map((d) => d.trim())
            : undefined;
      if (again) out(`Reading ${again.length} day(s) again.`);
      const stored = await afterhours.fetchAfterHours(store.sql, cloud, {
        ...(again ? { again } : {}),
        ...(from ? { from } : {}),
        to: flag(args, 'to') ?? yesterday,
        concurrency: Number(flag(args, 'concurrency') ?? 8),
        ...(flag(args, 'sample') ? { samplePerYear: Number(flag(args, 'sample')) } : {}),
        log: out,
      });
      out(`Stored ${stored} day(s).`);
      return 0;
    }
    for (const statement of afterhours.LAB_AFTERHOURS_SCHEMA) await store.sql.unsafe(statement);
    out(
      'year  days  empty  median share traded after the close  lowest day  median trades  closing prints (share of bars)  other-company rows  unconfirmed large moves',
    );
    for (const y of await afterhours.afterHoursCoverage(store.sql))
      out(
        `${y.year}  ${String(y.days).padStart(4)}  ${String(y.emptyDays).padStart(5)}  ${(y.medianShare * 100).toFixed(2).padStart(36)}%  ${(y.minShare * 100).toFixed(2).padStart(9)}%  ${y.medianTrades.toFixed(0).padStart(13)}  ${String(y.closePrints).padStart(14)} (${(y.closePrintShare * 100).toFixed(2)}%)  ${String(y.otherCompanyRows).padStart(18)}  ${String(y.unconfirmedRows).padStart(23)}`,
      );
    return 0;
  } finally {
    await store.stop();
  }
}

/**
 * VIX futures' daily settlements for the index outlook's sentiment family (outlook-model 4,
 * reading 52): `lab-vx fetch [--all]` reads Cboe's per-contract files (the contracts settling
 * from a week ago on, or every one since January 2016 with `--all`) and stores the days not yet
 * held; `lab-vx coverage` prints the trading days per year with a front and second month held.
 */
async function labVx(args: string[], home: string): Promise<number> {
  const action = args[0];
  if (action !== 'fetch' && action !== 'coverage') {
    err('Usage: tm-companion lab-vx <fetch [--all]|coverage>');
    return 2;
  }
  const config = await readConfig(home);
  if (!config) {
    err('Not paired yet. Run: tm-companion pair --api https://your-trading-magician-site');
    return 2;
  }
  const vx = await import('./lab-vx');
  const local = { home, port: config.pgPort, password: config.pgPassword };
  const store = (await connectRunningStore(local)) ?? (await startLocalStore(local));
  try {
    const now = new Date();
    if (action === 'fetch') {
      const expiries = args.includes('--all') ? vx.allVxContracts(now) : vx.recentVxContracts(now);
      const results = await vx.fetchVx(store.sql, expiries, { log: out });
      for (const r of results)
        out(
          `VX ${r.expiry}: ${r.error ? `NOT read: ${r.error}` : `${r.rows} day(s), ${r.added} new, ${r.changed} changed`}`,
        );
      const failed = results.filter((r) => r.error).length;
      out(`${results.length - failed}/${results.length} contract file(s) read.`);
      return failed ? 1 : 0;
    }
    for (const statement of vx.LAB_VX_SCHEMA) await store.sql.unsafe(statement);
    out('year  days with front and second  trading days without');
    for (const y of await vx.vxCoverage(store.sql, now))
      out(`${y.year}  ${String(y.days).padStart(26)}  ${String(y.missing).padStart(20)}`);
    return 0;
  } finally {
    await store.stop();
  }
}

/**
 * The index outlook's daily series (spec §3, §5): `lab-index fetch [--series a,b]` reads Cboe's
 * and FRED's free files (SPX and NDX closes, the volatility indexes, two spreads) and stores
 * the days not yet held; `lab-index status` lists what is held.
 */
async function labIndex(args: string[], home: string): Promise<number> {
  const action = args[0];
  if (
    action !== 'fetch' &&
    action !== 'status' &&
    action !== 'alpaca-check' &&
    action !== 'fred-key'
  ) {
    err(
      'Usage: tm-companion lab-index <fetch|status|alpaca-check [--second]|fred-key [--clear]> [--series a,b]',
    );
    return 2;
  }
  const config = await readConfig(home);
  if (!config) {
    err('Not paired yet. Run: tm-companion pair --api https://your-trading-magician-site');
    return 2;
  }
  if (action === 'fred-key') {
    // The owner's free FRED key (owner, 2026-12-19): read hidden (or from standard input), never
    // from the command line, so it stays out of the shell history and the process list; saved in
    // this computer's companion settings only and never printed back.
    if (args.includes('--clear')) {
      const rest = { ...config };
      delete rest.fredApiKey;
      await writeConfig(home, rest);
      out('FRED key removed: the FRED series are read from the plain download again.');
      return 0;
    }
    const key = (await readSecret('FRED key (input hidden): ')).trim();
    const { FRED_API_KEY_PATTERN } = await import('./lab-index');
    if (!FRED_API_KEY_PATTERN.test(key)) {
      err('Not saved: a FRED key is 32 lowercase letters and digits.');
      return 2;
    }
    await writeConfig(home, { ...config, fredApiKey: key });
    out("FRED key saved in this computer's companion settings (not shown).");
    return 0;
  }
  if (action === 'alpaca-check') {
    // The owner's one-off check of what the Alpaca plan covers (outlook-model 4): the app runs
    // fixed GET requests with the admin's key; nothing is subscribed, signed or accepted.
    const { CloudData } = await import('./cloud-data');
    const { writeAlpacaCheck } = await import('./lab-index');
    const cloud = new CloudData(
      new CompanionClient({ apiBase: config.apiBase, token: config.token }),
      { pollMs: 2_000 },
    );
    // --second: the owner's second, options-only check (fixed requests, run once).
    const answer = await cloud.ask<AlpacaCheckRead>(
      'alpaca_probe',
      args.includes('--second') ? { check: 'second' } : {},
    );
    const file = await writeAlpacaCheck(home, answer);
    for (const s of answer.steps)
      out(
        `${s.name.padEnd(36)} ${String(s.status).padEnd(5)} ${s.message ?? JSON.stringify(s.summary ?? {}).slice(0, 160)}`,
      );
    out(`written to ${file}`);
    return 0;
  }
  const index = await import('./lab-index');
  const local = { home, port: config.pgPort, password: config.pgPassword };
  const store = (await connectRunningStore(local)) ?? (await startLocalStore(local));
  try {
    if (action === 'fetch') {
      const only = flag(args, 'series')?.split(',').filter(Boolean);
      out(
        config.fredApiKey
          ? "FRED series from FRED's official service (key saved)."
          : 'FRED series from the plain download (no FRED key saved).',
      );
      const results = await index.fetchIndexSeries(store.sql, {
        ...(only ? { only } : {}),
        log: out,
        ...(config.fredApiKey ? { fredKey: config.fredApiKey } : {}),
      });
      for (const r of results)
        out(
          `${r.series.padEnd(9)} ${String(r.rows).padStart(6)} days in the file, ${r.added} new, ${r.changed} changed, newest ${r.last ?? 'none'}${r.error ? `  FAILED: ${r.error}` : ''}`,
        );
      return results.some((r) => r.error) ? 1 : 0;
    }
    out('series     first       newest      days   last new day seen');
    for (const s of await index.indexSeriesStatus(store.sql))
      out(
        `${s.series.padEnd(9)}  ${s.first}  ${s.last}  ${String(s.days).padStart(5)}  ${s.lastSeen}`,
      );
    return 0;
  } finally {
    await store.stop();
  }
}

/**
 * LightGBM series on the ml_v1 store (ADR 0212): `ml-model <stage> [--series KEY] [--month YYYY-MM]`.
 * Stages cv, walk, holdout, report, daily and repro run `python -m lab.model` on this computer;
 * `publish` pushes the stored runs and the report to the cloud.
 */
async function mlModel(args: string[], home: string): Promise<number> {
  const { LAB_MODEL_SERIES, LAB_MODEL_STAGES, publishLabModel } = await import('./lab-model');
  const stage = args[0] ?? '';
  const series = flag(args, 'series') ?? LAB_MODEL_SERIES[0];
  if (!(LAB_MODEL_SERIES as readonly string[]).includes(series)) {
    err(`Unknown series ${series}. Known: ${LAB_MODEL_SERIES.join(', ')}`);
    return 2;
  }
  if (stage !== 'publish' && !(LAB_MODEL_STAGES as readonly string[]).includes(stage)) {
    err(
      `Usage: tm-companion ml-model <${[...LAB_MODEL_STAGES, 'publish'].join('|')}> [--series KEY] [--month YYYY-MM]`,
    );
    return 2;
  }
  const config = await readConfig(home);
  if (!config) {
    err('Not paired yet. Run: tm-companion pair --api https://your-trading-magician-site');
    return 2;
  }
  const local = { home, port: config.pgPort, password: config.pgPassword };
  const store = (await connectRunningStore(local)) ?? (await startLocalStore(local));
  try {
    if (stage === 'publish') {
      const client = new CompanionClient({ apiBase: config.apiBase, token: config.token });
      const r = await publishLabModel(store.sql, client, home, series, out);
      out(
        `${series}: ${r.runs} run(s) pushed, ${r.alreadySent} already sent${r.report ? ', report pushed' : ''}.`,
      );
      return 0;
    }
    const { ensurePython, runProcess, TRAINER_DIR } = await import('./python');
    const month = flag(args, 'month');
    const result = await runProcess(
      await ensurePython(home, out),
      [
        '-m',
        'lab.model',
        stage,
        '--home',
        home,
        '--series',
        series,
        ...(month ? ['--month', month] : []),
      ],
      {
        cwd: TRAINER_DIR,
        env: { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: store.url },
        log: out,
      },
    );
    return result.code;
  } finally {
    await store.stop();
  }
}

/**
 * Meta-labeling v1 (docs/ml/ml_meta_label_spec_v1.md): `ml-meta <signals|match|account> [...]`
 * runs `python -m lab.meta` (§1-§2) and `ml-meta <cv|walk|report> [--series win|ret]` runs
 * `python -m lab.meta_model` (§3-§9) on this computer against the local store; other arguments
 * pass through (--through, --app-trades FILE, --rule, --from, --to, --loss-limit,
 * --include-bad-adjustments, --series).
 */
async function mlMeta(args: string[], home: string): Promise<number> {
  const stage = args[0] ?? '';
  const model = ['cv', 'walk', 'report'].includes(stage);
  if (!model && !['signals', 'match', 'account'].includes(stage)) {
    err(
      'Usage: tm-companion ml-meta <signals|match|account|cv|walk|report> [--through DAY] [--app-trades FILE] [--rule R --from DAY --to DAY] [--series win|ret]',
    );
    return 2;
  }
  const config = await readConfig(home);
  if (!config) {
    err('Not paired yet. Run: tm-companion pair --api https://your-trading-magician-site');
    return 2;
  }
  const local = { home, port: config.pgPort, password: config.pgPassword };
  const store = (await connectRunningStore(local)) ?? (await startLocalStore(local));
  try {
    const { ensurePython, runProcess, TRAINER_DIR } = await import('./python');
    const result = await runProcess(
      await ensurePython(home, out),
      ['-m', model ? 'lab.meta_model' : 'lab.meta', stage, '--home', home, ...args.slice(1)],
      {
        cwd: TRAINER_DIR,
        env: { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: store.url },
        log: out,
      },
    );
    return result.code;
  } finally {
    await store.stop();
  }
}

/** The overnight number's phase 2 study (reading 65), each stage `lab.outlook_preclose_model`'s. */
const PRECLOSE_STUDY = ['preclose-days', 'preclose-precommit', 'preclose-secondlook'];

/**
 * Daily index outlook (docs/ml/ml_index_outlook_spec_v1.md): `ml-outlook <check|setups> [--through DAY]`
 * runs `python -m lab.outlook` on this computer against the local store. `check` holds the
 * member rebuild against the official closes by year (reading 2); `setups` prints the setup
 * report's tables. Both read the index series `lab-index fetch` stores.
 */
async function mlOutlook(args: string[], home: string): Promise<number> {
  const stage = args[0] ?? '';
  const live = [
    'preclose',
    'evening',
    'preopen',
    'outcome',
    'status',
    'arrivals',
    'reconciled',
  ].includes(stage);
  const study = [
    'features',
    'discover',
    'validate',
    'precommit',
    'walkforward',
    'live-model',
    'parity',
    'table-diff',
    'preclose-fit',
    'corrected',
    'inputs',
    ...PRECLOSE_STUDY,
  ];
  if (!live && !['check', 'setups', ...study].includes(stage)) {
    err(
      'Usage: tm-companion ml-outlook <check|setups> [--through DAY]\n' +
        '       tm-companion ml-outlook features [--check N]\n' +
        '       tm-companion ml-outlook discover [--shuffles N]\n' +
        '       tm-companion ml-outlook validate --precommit FILE [--shuffles N]\n' +
        '       tm-companion ml-outlook precommit\n' +
        '       tm-companion ml-outlook walkforward --precommit FILE\n' +
        '       tm-companion ml-outlook live-model --precommit FILE [--check-year 2024]\n' +
        '       tm-companion ml-outlook parity --precommit FILE [--sessions N] [--day DAY ...] [--inputs corrected-1|stored]\n' +
        '       tm-companion ml-outlook table-diff --precommit FILE [--month YYYY-MM] [--inputs corrected-1|stored]\n' +
        '       tm-companion ml-outlook <preclose|preopen|outcome> [--day DAY] [--trial]\n' +
        '       tm-companion ml-outlook evening --trial [--day DAY]\n' +
        '       tm-companion ml-outlook <preclose|preopen> --dry-run [--day DAY]\n' +
        '       tm-companion ml-outlook preclose-fit [--out DIR]\n' +
        '       tm-companion ml-outlook preclose-days [--files DIR] [--workers N]\n' +
        '                   [--daily FILE --minutes FILE --shares FILE [--ticker T ...] [--remove TICKER:FROM:TO ...]]\n' +
        '       tm-companion ml-outlook preclose-precommit --days-sha SHA256\n' +
        '       tm-companion ml-outlook preclose-secondlook --precommit FILE\n' +
        '       tm-companion ml-outlook corrected --precommit FILE --daily FILE [--minutes FILE]\n' +
        '                   [--shares FILE] [--ticker T ...] [--remove TICKER:FROM:TO ...]\n' +
        '                   [--period INDEX:TICKER:FROM:TO ...] [--sessions N] --out DIR\n' +
        '       tm-companion ml-outlook inputs build --precommit FILE --daily FILE --minutes FILE --shares FILE\n' +
        '                   [--ticker T ...] [--remove TICKER:FROM:TO ...] [--period INDEX:TICKER:FROM:TO ...]\n' +
        '       tm-companion ml-outlook inputs check --refit DIR\n' +
        '       tm-companion ml-outlook inputs use --version <corrected-1|stored> [--accept-sides WHO]\n' +
        '       tm-companion ml-outlook inputs <show|table>\n' +
        '       tm-companion ml-outlook status\n' +
        '       tm-companion ml-outlook arrivals [--from DAY]\n' +
        '       tm-companion ml-outlook reconciled [--month YYYY-MM]',
    );
    return 2;
  }
  const config = await readConfig(home);
  if (!config) {
    err('Not paired yet. Run: tm-companion pair --api https://your-trading-magician-site');
    return 2;
  }
  const local = { home, port: config.pgPort, password: config.pgPassword };
  const store = (await connectRunningStore(local)) ?? (await startLocalStore(local));
  try {
    if (live) return await mlOutlookLive(stage, args, home, config, store);
    const { ensurePython, runProcess, TRAINER_DIR } = await import('./python');
    const { outlookEnv } = await import('./lab-outlook');
    const { MACRO_EVENTS } = await import('@tm/domain');
    const { mkdir, mkdtemp, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    // The corrected-bars trial and the version built from it leave the live runs' files as they
    // are, the event tables included.
    const dir =
      stage === 'corrected' || stage === 'inputs'
        ? await mkdtemp(join(tmpdir(), 'tm-outlook-'))
        : join(home, 'lab', 'ml', 'outlook');
    await mkdir(dir, { recursive: true });
    // The repo's FOMC, CPI and NFP table, for the "event day" setup. Scheduled releases only:
    // an unscheduled move (FOMC 2020-03-03 and 2020-03-15) was not known at the prior close.
    const scheduled = MACRO_EVENTS.filter((e) => !e.note?.startsWith('unscheduled'));
    const events = join(dir, 'events.json');
    await writeFile(events, JSON.stringify([...new Set(scheduled.map((e) => e.day))].sort()));
    // The same table by kind, for the calendar features (Phase 2); the unscheduled moves are
    // listed apart, for the record, and not read as features.
    const kinds = join(dir, 'events_by_kind.json');
    const byKind: Record<string, string[]> = {};
    for (const e of scheduled) (byKind[e.kind] ??= []).push(e.day);
    byKind.unscheduled = MACRO_EVENTS.filter((e) => !scheduled.includes(e)).map((e) => e.day);
    await writeFile(kinds, JSON.stringify(byKind));
    const result = await runProcess(
      await ensurePython(home, out),
      stage === 'preclose-fit'
        ? // The overnight number's one fit before the close (reading 62); `--out` for a trial.
          ['-m', 'lab.outlook_preclose', 'fit', '--home', home, ...args.slice(1)]
        : stage === 'corrected'
          ? // A trial (reading 66): the models refitted on corrected member bars; writes only to --out.
            ['-m', 'lab.outlook_corrected', '--home', home, '--events', kinds, ...args.slice(1)]
          : stage === 'inputs'
            ? // The corrected inputs as a version of their own (reading 68): built beside the live
              // files, held to the trial, taken into use and back by one small file.
              [
                '-m',
                'lab.outlook_inputs',
                args[1] ?? '',
                '--home',
                home,
                '--events',
                kinds,
                ...args.slice(2),
              ]
            : PRECLOSE_STUDY.includes(stage)
              ? // Phase 2 of the overnight number (reading 65): the days up to 15:50, the rules' pre-commit, the second look.
                [
                  '-m',
                  'lab.outlook_preclose_model',
                  stage.slice('preclose-'.length),
                  '--home',
                  home,
                  ...args.slice(1),
                ]
              : stage === 'features'
                ? [
                    '-m',
                    'lab.outlook_features',
                    'build',
                    '--home',
                    home,
                    '--events',
                    kinds,
                    ...args.slice(1),
                  ]
                : stage === 'live-model' || stage === 'parity' || stage === 'table-diff'
                  ? // Step 6: the pre-commit's models fitted for the live runs, and the live row held to
                    // the stored table (reading 48); after a monthly rebuild, the frozen rows against the
                    // rebuilt table (reading 51).
                    [
                      '-m',
                      'lab.outlook_live_model',
                      stage === 'live-model' ? 'fit' : stage,
                      '--home',
                      home,
                      ...(stage === 'parity' ? ['--events', kinds] : []),
                      ...args.slice(1),
                    ]
                  : stage === 'precommit' || stage === 'walkforward'
                    ? // Step 3: cross-validation on 2016-2021 and the pre-commit (reading 44); step 4: the
                      // walk-forward on 2022-2024, once, after discovery's stage 3 under the same pre-commit (reading 47).
                      ['-m', 'lab.outlook_model', stage, '--home', home, ...args.slice(1)]
                    : study.includes(stage)
                      ? // Section 6c discovery reads the feature table only (Phase 2 step 2).
                        ['-m', 'lab.outlook_discovery', stage, '--home', home, ...args.slice(1)]
                      : [
                          '-m',
                          'lab.outlook',
                          stage,
                          '--home',
                          home,
                          '--events',
                          events,
                          ...args.slice(1),
                        ],
      {
        cwd: TRAINER_DIR,
        env: outlookEnv(home, store.url),
        log: out,
      },
    );
    return result.code;
  } finally {
    await store.stop();
  }
}

/**
 * The index outlook's live run by hand (the companion's clock does the same):
 * `preclose` freezes the overnight number for the next session before today's
 * close, `preopen` today's pre-open snapshot, `outcome` records and scores the
 * last finished session. `evening` (the close snapshot for the next session)
 * stopped on 2026-12-28 (reading 64) and is a trial only.
 * `--trial` computes and prints without writing the record or sending anything.
 */
async function mlOutlookLive(
  stage: string,
  args: string[],
  home: string,
  config: { apiBase: string; token: string },
  store: Pick<LocalStore, 'sql' | 'url'>,
): Promise<number> {
  const outlook = await import('./lab-outlook');
  if (stage === 'arrivals') {
    // The arrival log (owner, 2026-12-18/19): when each input was first held; for the evenings
    // that had a snapshot, its freeze and whether the official closes were in hand at it.
    const { arrivalLog, ARRIVAL_LOG_FROM } = await import('./lab-outlook-clock');
    const days = await arrivalLog(store.sql, flag(args, 'from') ?? ARRIVAL_LOG_FROM);
    if (!days.length) out('No arrivals noted yet.');
    for (const d of days) {
      const held = (at: Record<string, boolean | null>) =>
        Object.entries(at)
          .map(([name, yes]) => `${name} ${yes === null ? '-' : yes ? 'yes' : 'no'}`)
          .join(', ');
      out(
        `${d.day}  official file in hand at the 09:10 run: ${held(d.officialAtPreopen)}${d.frozenAt ? `; at the evening freeze (${d.frozenAt}): ${held(d.officialAtFreeze)}` : ''}`,
      );
      out(
        `            ${Object.entries(d.inputs)
          .map(([input, held]) => `${input} ${held}`)
          .join(', ')}`,
      );
    }
    return 0;
  }
  if (stage === 'reconciled') {
    // The next-day reconciliation in one line, for the monthly note (owner's review of PR 726).
    const month =
      flag(args, 'month') ??
      new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/New_York' })
        .format(new Date())
        .slice(0, 7);
    out(await outlook.reconcileMonth(store.sql, month));
    return 0;
  }
  if (stage === 'status') {
    const { outlookClockSeen } = await import('./lab-outlook-clock');
    const seen = await outlookClockSeen(store.sql);
    out(
      seen
        ? `The clock last looked at ${new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/New_York', dateStyle: 'short', timeStyle: 'medium' }).format(seen)} New York time (it looks every 30 seconds while the companion runs).`
        : 'The clock has not run on this computer yet.',
    );
    const { outlookBackupState } = await import('./outlook-backup');
    const full = await readConfig(home);
    const backup = await outlookBackupState(store.sql, mlBackupDir(full?.mlBackupDir), new Date());
    out(
      backup.newest
        ? `Backup: newest copy ${backup.newest} (${backup.copiedRows ?? '?'} of ${backup.rows} rows).`
        : `Backup: no copy yet (${backup.rows} rows in the record).`,
    );
    if (backup.warning) out(`WARNING: ${backup.warning}`);
    out('session     snapshot  frozen (New York)    reached the server   in time for   version');
    for (const r of await outlook.outlookStatus(store.sql)) {
      const inTime = r.counts
        ? Object.entries(r.counts)
            .filter(([, yes]) => yes)
            .map(([label]) => label)
            .join(' ') || 'nothing'
        : '';
      out(
        `${r.day}  ${r.snapshot.padEnd(8)}  ${(r.frozenAt ?? 'not frozen').padEnd(19)}  ${(r.receivedAt ?? '').padEnd(19)}  ${inTime.padEnd(12)}  ${r.version ?? ''}${r.lateMinutes ? `  (${r.lateMinutes} min late)` : ''}${r.barSource === 'lab' ? `  on the companion's own bars: ${r.barReason}` : r.barSource ? '  on the market store' : ''}${r.missed ? `  missed: ${r.missed}` : ''}`,
      );
    }
    return 0;
  }
  const { ensurePython } = await import('./python');
  const { CloudData } = await import('./cloud-data');
  const client = new CompanionClient({ apiBase: config.apiBase, token: config.token });
  const cloud = new CloudData(client, { pollMs: 2_000 });
  const trial = args.includes('--trial');
  const day = flag(args, 'day');
  const kind =
    stage === 'evening' ? 'close' : stage === 'preopen' || stage === 'preclose' ? stage : 'outcome';
  if (kind === 'close' && !trial) {
    err(
      'The evening snapshot stopped on 2026-12-28: it runs with --trial only, which records nothing.',
    );
    return 2;
  }
  if (args.includes('--dry-run')) {
    // Times the preparation and the stage as a live run at the snapshot's due time would run
    // them; nothing is recorded or sent (the inputs read are stored as any run stores them).
    if (kind === 'outcome') {
      err('--dry-run is for the snapshots, not the outcome.');
      return 1;
    }
    const now = new Date();
    const session = day
      ? { day, prior: outlook.priorTradingDay(day) }
      : kind !== 'preopen'
        ? outlook.snapshotSession(kind, now)
        : outlook.outcomeSession(now);
    if (!session) {
      err('No session.');
      return 1;
    }
    const full = await readConfig(home);
    const { secReader } = await import('./lab-earnings');
    if (!full?.secContact) out('No SEC contact saved: the releases refresh is not timed.');
    const report = await outlook.outlookDryRun(
      {
        prepare: (options) =>
          outlook.outlookPrepare(
            store.sql,
            {
              ask: <T>(k: 'lab_symbol_bars', request: unknown) => cloud.ask<T>(k, request),
            },
            out,
            full?.secContact ? secReader(full.secContact) : undefined,
            undefined,
            { ...options, ...(full?.fredApiKey ? { fredKey: full.fredApiKey } : {}) },
          ),
        stage: outlook.pythonOutlookStage({
          home,
          python: () => ensurePython(home, out),
          storeUrl: store.url,
          log: out,
          trial: true,
        }),
      },
      kind,
      session,
    );
    out(
      `Dry run of the ${stage} snapshot for ${report.session.day} (prior ${report.session.prior}), started as if at ${report.dueAt}:`,
    );
    for (const s of report.steps) out(`  ${s.seconds.toFixed(1).padStart(7)} s  ${s.what}`);
    out(`  ${report.prepareSeconds.toFixed(1).padStart(7)} s  preparation in all`);
    out(
      `  ${report.stageSeconds.toFixed(1).padStart(7)} s  the stage (${report.ready ? 'ready' : `not ready: ${report.reason}`})`,
    );
    out(
      `Would have frozen at ${report.wouldFreezeAtNewYork} New York${report.premarketCutoff ? ` (pre-market read to ${report.premarketCutoff})` : ''}.`,
    );
    out(JSON.stringify(report));
    out('Dry run: nothing was recorded or sent.');
    return report.ready ? 0 : 3;
  }
  const run = outlook.pythonOutlookStage({
    home,
    python: () => ensurePython(home, out),
    storeUrl: store.url,
    log: out,
    trial,
  });
  if (trial) {
    const now = new Date();
    const session = day
      ? { day, prior: outlook.priorTradingDay(day) }
      : kind === 'outcome'
        ? outlook.outcomeSession(now)
        : outlook.snapshotSession(kind, now);
    if (!session) {
      err('No session today.');
      return 1;
    }
    const result = await run(kind === 'outcome' ? 'outcome' : 'snapshot', {
      ...session,
      ...(kind === 'outcome'
        ? { late: outlook.outcomeLate(session.day, now) }
        : { snapshot: kind }),
    });
    out(JSON.stringify(result, null, 1));
    out('Trial run: nothing was recorded or sent.');
    return result.ready ? 0 : 3;
  }
  const deps = {
    sql: store.sql,
    client,
    ask: <T>(k: 'index_outlook_calls', request: { from: string }) => cloud.ask<T>(k, request),
    stage: run,
    prepare: outlook.outlookPrepare(
      store.sql,
      {
        ask: <T>(k: 'lab_symbol_bars', request: unknown) => cloud.ask<T>(k, request),
      },
      out,
    ),
    log: out,
  };
  if (kind === 'outcome') {
    const r = await outlook.recordOutcome(deps, day ? { day } : {});
    out(
      r.status === 'not_ready'
        ? `${r.day}: not ready: ${r.reason}`
        : `${r.day}: outcome ${r.status === 'recorded' ? 'recorded' : 'already recorded'}, ${r.scores} new score(s), ${r.pushed ? 'sent' : 'NOT sent (it is sent again on the next run)'}.`,
    );
    return r.status === 'not_ready' ? 3 : 0;
  }
  const r = await outlook.freezeSnapshot(deps, kind, day ? { day } : {});
  if (!('reason' in r)) {
    out(
      `${r.day}: ${kind} snapshot ${r.status === 'frozen' ? 'frozen' : 'was already frozen'}${r.note ? ` (${r.note})` : ''}, ${r.pushed ? 'sent' : 'NOT sent (it is sent again on the next run)'}.`,
    );
    return 0;
  }
  out(`${r.day ?? ''}: ${r.status === 'late' ? 'missed' : 'not frozen'}: ${r.reason}`);
  return 3;
}

/** Sets, clears, shows or runs the ML feature store's backup copy (ml-backup.ts). */
/** Opens the local store for the index outlook's record and its backup functions. */
async function withOutlookRecord(
  home: string,
  config: { pgPort: number; pgPassword: string },
  work: (sql: LocalStore['sql'], backup: typeof OutlookBackup) => Promise<void>,
): Promise<void> {
  const backup = await import('./outlook-backup');
  const { ensureOutlookSchema } = await import('./lab-outlook');
  const local = { home, port: config.pgPort, password: config.pgPassword };
  const store = (await connectRunningStore(local)) ?? (await startLocalStore(local));
  try {
    await ensureOutlookSchema(store.sql);
    await work(store.sql, backup);
  } finally {
    await store.stop();
  }
}

async function mlBackup(home: string, args: string[]): Promise<number> {
  const config = await readConfig(home);
  if (!config) {
    err('Not paired yet: run `tm-companion pair` first.');
    return 1;
  }
  const [arg] = args;
  if (!arg) {
    const dir = mlBackupDir(config.mlBackupDir);
    out(
      dir
        ? `ML backup folder: ${dir}${process.env[ML_BACKUP_ENV] ? ` (from ${ML_BACKUP_ENV})` : ''}`
        : 'ML backup: off',
    );
    await withOutlookRecord(home, config, async (sql, backup) => {
      const state = await backup.outlookBackupState(sql, dir, new Date());
      out(
        `Index outlook record: ${state.rows} rows; ${state.copies} cop${state.copies === 1 ? 'y' : 'ies'}${state.newest ? `, newest ${state.newest} (${state.copiedRows ?? '?'} rows)` : ''}.`,
      );
      if (state.warning) out(`WARNING: ${state.warning}`);
    });
    return 0;
  }
  if (arg === 'restore-outlook') {
    const from = args[1];
    if (!from) {
      err('Usage: tm-companion ml-backup restore-outlook <folder of one copy>');
      return 2;
    }
    let code = 1;
    await withOutlookRecord(home, config, async (sql, backup) => {
      const result = await backup.restoreOutlookRecord(sql, home, from);
      out(`Index outlook record: ${result.status}, ${result.note}`);
      code = result.status === 'restored' ? 0 : 1;
    });
    return code;
  }
  if (arg === 'now') {
    const dir = mlBackupDir(config.mlBackupDir);
    if (!dir) {
      err(
        'ML backup is off: set a folder first, e.g. tm-companion ml-backup "/Volumes/My Drive/TM backup"',
      );
      return 1;
    }
    const result = await backupMlStore(join(home, 'lab', 'ml'), dir);
    out(`ML backup: ${result.status}, ${result.note}`);
    let record = 'copied';
    await withOutlookRecord(home, config, async (sql, backup) => {
      const r = await backup.backupOutlookRecord(sql, home, dir);
      out(`Index outlook record: ${r.status}, ${r.note}`);
      record = r.status;
    });
    const fine = ['copied', 'unchanged', 'empty'].includes(record);
    return result.status === 'copied' && fine ? 0 : 1;
  }
  if (arg === 'off') {
    const rest = { ...config };
    delete rest.mlBackupDir;
    await writeConfig(home, rest);
    out('ML backup: off (restart `tm-companion run` to apply)');
    return 0;
  }
  const refused = backupRefusal(arg);
  if (refused) {
    err(`Not set: ${refused}.`);
    return 1;
  }
  await writeConfig(home, { ...config, mlBackupDir: arg });
  out(
    `ML backup folder set: ${arg} (restart \`tm-companion run\` to apply; \`ml-backup now\` copies at once)`,
  );
  return 0;
}

/** N817: sets, clears or shows the market store module back tests read bars from. */
async function backtestStore(home: string, args: string[]): Promise<number> {
  const config = await readConfig(home);
  if (!config) {
    err('Not paired yet: run `tm-companion pair` first.');
    return 1;
  }
  const [arg] = args;
  const { BAR_STORE_ENV, barStoreModule, loadBarStore } = await import('./backtest-store');
  if (!arg) {
    const path = barStoreModule(config.barStoreModule);
    out(
      path
        ? `Back tests read bars from: ${path}${process.env[BAR_STORE_ENV] ? ` (from ${BAR_STORE_ENV})` : ''}`
        : 'Back tests: off on this computer (no market store module set)',
    );
    return 0;
  }
  if (arg === 'off') {
    const rest = { ...config };
    delete rest.barStoreModule;
    await writeConfig(home, rest);
    out('Back tests: off on this computer (restart `tm-companion run` to apply)');
    return 0;
  }
  try {
    const open = await loadBarStore(arg);
    const store = await open();
    try {
      const v = await store.version();
      out(
        v
          ? `Market store version ${v.version}, data through ${v.dataThrough ?? 'not known'}`
          : 'The market store has no finished version yet',
      );
    } finally {
      await store.close();
    }
  } catch (error) {
    err(`Not set: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  await writeConfig(home, { ...config, barStoreModule: arg });
  out(`Back tests read bars from: ${arg} (restart \`tm-companion run\` to apply)`);
  return 0;
}

/** N868: sets, clears or shows how many back tests run side by side. */
async function backtestSlotsSetting(home: string, args: string[]): Promise<number> {
  const config = await readConfig(home);
  if (!config) {
    err('Not paired yet: run `tm-companion pair` first.');
    return 1;
  }
  const { backtestSlots, MAX_BACKTEST_SLOTS } = await import('./backtest-runner');
  const [arg] = args;
  if (!arg) {
    out(
      `Back tests side by side: ${backtestSlots(config.backtestSlots)}${config.backtestSlots ? '' : ' (worked out from this computer)'}`,
    );
    return 0;
  }
  const slots = arg === 'auto' ? undefined : Number(arg);
  if (
    slots !== undefined &&
    !(Number.isInteger(slots) && slots >= 1 && slots <= MAX_BACKTEST_SLOTS)
  ) {
    err(`Not set: give a number from 1 to ${MAX_BACKTEST_SLOTS}, or auto.`);
    return 1;
  }
  const rest = { ...config };
  delete rest.backtestSlots;
  await writeConfig(home, { ...rest, ...(slots === undefined ? {} : { backtestSlots: slots }) });
  out(`Back tests side by side: ${backtestSlots(slots)} (restart \`tm-companion run\` to apply)`);
  return 0;
}

/** Starting the companion at login on a Mac (login-start.ts). */
async function agent(args: string[], home: string): Promise<number> {
  const { agentState, installAgent, removeAgent } = await import('./login-start');
  const stage = args[0];
  if (stage === 'install') {
    const config = await readConfig(home);
    if (!config) {
      err('Not paired yet. Run: tm-companion pair --api https://your-trading-magician-site');
      return 2;
    }
    const result = await installAgent(
      { home },
      {
        running: async () => {
          const store = await connectRunningStore({
            home,
            port: config.pgPort,
            password: config.pgPassword,
          });
          await store?.stop();
          return store !== null;
        },
      },
    );
    if (result.status === 'unsupported') {
      err('Starting at login is set up on a Mac only.');
      return 2;
    }
    if (result.status === 'failed') {
      err(
        `The file is written (${result.plan.plistPath}) but macOS did not start it: ${result.message}`,
      );
      return 1;
    }
    if (result.status === 'written') {
      out(`Written: ${result.plan.plistPath}`);
      out(
        'The companion (or one of its commands) is running now, started by hand, so nothing was started. Stop it (Ctrl-C, or `kill` its process), then run `tm-companion agent install` again.',
      );
      return 3;
    }
    out(`The companion now starts by itself when you log in, and it is running now.`);
    out(`Its log: ${result.plan.logPath}`);
    out('After a restart of the Mac it starts once you have logged in.');
    return 0;
  }
  if (stage === 'remove') {
    const result = await removeAgent({ home });
    if (result.status === 'unsupported') {
      err('Starting at login is set up on a Mac only.');
      return 2;
    }
    out(
      result.status === 'removed'
        ? 'The companion no longer starts at login, and the one it started is stopped. Data and pairing are kept.'
        : 'Starting at login was not set up.',
    );
    return 0;
  }
  if (stage === 'status') {
    const state = await agentState({ home });
    if (!state.supported) {
      out('Starting at login is set up on a Mac only.');
      return 0;
    }
    if (!state.installed) out('Starting at login: not set up (`tm-companion agent install`).');
    else if (!state.loaded) {
      out(
        'Starting at login: set up, and it takes effect at the next login. Nothing is started by it now.',
      );
    } else out('Starting at login: on.');
    if (state.outdated) {
      out(
        'Its file starts another copy of the companion than this one: run `tm-companion agent install` again.',
      );
    }
    if (state.installed) out(`Log: ${state.plan.logPath}`);
    return 0;
  }
  err('Usage: tm-companion agent <install|remove|status>');
  return 2;
}

/**
 * Read-only looks at the running companion's store (N831), so that nobody signs in to it with a
 * script of their own. It never starts the store and the database refuses writes on its connection.
 */
async function storeRead(args: string[], home: string): Promise<number> {
  const read = await import('./store-read');
  const what = read.STORE_READS.find((k) => k === args[0]);
  if (!what) {
    err(
      'Usage: tm-companion store-read arrivals [--from DAY]\n' +
        '       tm-companion store-read snapshots [--from DAY] [--to DAY] [--json]\n' +
        '       tm-companion store-read outcomes [--from DAY] [--to DAY] [--json]\n' +
        '       tm-companion store-read series [--series vix,spx,…] [--from DAY] [--to DAY] [--json]\n' +
        '       tm-companion store-read counts [--schema lab] [--exact] [--json]\n' +
        'Reads only. Days are YYYY-MM-DD; without --from, the last two weeks.',
    );
    return 2;
  }
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/New_York' }).format(
    new Date(),
  );
  const range = read.dayRange(flag(args, 'from'), flag(args, 'to'), today);
  const config = await readConfig(home);
  if (!config) {
    err('Not paired yet. Run: tm-companion pair --api https://your-trading-magician-site');
    return 2;
  }
  const store = await connectRunningStore({
    home,
    port: config.pgPort,
    password: config.pgPassword,
    readOnly: true,
  });
  if (!store) {
    err('The companion is not running, so its store cannot be read. Nothing was started.');
    return 3;
  }
  try {
    const needs = {
      arrivals: ['lab.outlook_input_arrival', 'lab.outlook_snapshot'],
      snapshots: ['lab.outlook_snapshot', 'lab.outlook_missed', 'lab.outlook_arrival'],
      outcomes: ['lab.outlook_outcome', 'lab.outlook_score'],
      series: ['lab.index_series'],
      counts: [],
    }[what];
    const absent = await read.missingTable(store.sql, needs);
    if (absent) {
      out(`This store has no ${absent} yet.`);
      return 0;
    }
    if (what === 'arrivals') return await mlOutlookLive('arrivals', args, home, config, store);
    const show = <T>(rows: T[], lines: (rows: T[]) => string[]): number => {
      if (args.includes('--json')) out(JSON.stringify(rows, null, 2));
      else if (!rows.length) out('Nothing stored for these days.');
      else for (const line of lines(rows)) out(line);
      return 0;
    };
    if (what === 'snapshots')
      return show(await read.snapshotSummaries(store.sql, range), read.snapshotLines);
    if (what === 'outcomes')
      return show(await read.outcomeSummaries(store.sql, range), read.outcomeLines);
    if (what === 'series')
      return show(
        await read.seriesRows(store.sql, range, flag(args, 'series')?.split(',').filter(Boolean)),
        read.seriesLines,
      );
    const schema = flag(args, 'schema');
    return show(
      await read.tableCounts(store.sql, {
        ...(schema ? { schema } : {}),
        exact: args.includes('--exact'),
      }),
      read.countLines,
    );
  } finally {
    await store.stop();
  }
}

/**
 * Pattern Lab's stored features against their bars (N840). `check` cannot write: the database
 * refuses it. `repair` sets a mark on the stocks that differ, and the companion's next lab passes
 * replace their features and every day's ranks (N839).
 */
async function labFeatures(args: string[], home: string): Promise<number> {
  const what = args[0];
  if (what !== 'check' && what !== 'repair') {
    err('Usage: tm-companion lab-features <check|repair> [--json]');
    return 2;
  }
  const config = await readConfig(home);
  if (!config) {
    err('Not paired yet. Run: tm-companion pair --api https://your-trading-magician-site');
    return 2;
  }
  const store = await connectRunningStore({
    home,
    port: config.pgPort,
    password: config.pgPassword,
    readOnly: what === 'check',
  });
  if (!store) {
    err('The companion is not running, so its store cannot be read. Nothing was started.');
    return 3;
  }
  try {
    const stale = await import('./lab-stale');
    const { loadSeries } = await import('./lab');
    if (what === 'repair' && !(await stale.hasMark(store.sql))) {
      err(
        'The running companion is older than this command and would not repair anything. Install this version first. Nothing was changed.',
      );
      return 3;
    }
    const report = await stale.staleFeatures(store.sql, (id) => loadSeries(store.sql, id));
    const marked = what === 'repair' ? await stale.markStale(store.sql, report.stale) : 0;
    const progress = await stale.repairProgress(store.sql);
    if (args.includes('--json'))
      out(JSON.stringify({ ...report, newlyMarked: marked, progress }, null, 2));
    else {
      for (const line of stale.staleLines(report)) out(line);
      if (what === 'repair')
        out(
          marked
            ? `${marked} stocks marked for the companion's next lab passes (one every 10 minutes).`
            : 'Nothing new to mark.',
        );
      out(stale.progressLine(progress));
    }
    return 0;
  } finally {
    await store.stop();
  }
}

/**
 * The ML feature store's volume columns against their bars (N856). `check` cannot write. `correct`
 * replaces them in the rows from `--from` (the first day the daily job made) and keeps the rows
 * before; the companion's next pass writes the files again.
 */
async function mlFeatures(args: string[], home: string): Promise<number> {
  const what = args[0];
  const from = args.includes('--from') ? args[args.indexOf('--from') + 1] : undefined;
  if (
    (what !== 'check' && what !== 'correct') ||
    (args.includes('--from') && !/^\d{4}-\d{2}-\d{2}$/.test(from ?? ''))
  ) {
    err('Usage: tm-companion ml-features <check|correct> [--from YYYY-MM-DD] [--json]');
    return 2;
  }
  const config = await readConfig(home);
  if (!config) {
    err('Not paired yet. Run: tm-companion pair --api https://your-trading-magician-site');
    return 2;
  }
  const store = await connectRunningStore({
    home,
    port: config.pgPort,
    password: config.pgPassword,
    readOnly: what === 'check',
  });
  if (!store) {
    err('The companion is not running, so its store cannot be read. Nothing was started.');
    return 3;
  }
  try {
    const ml = await import('./lab-ml');
    const { loadSeries } = await import('./lab');
    if (what === 'correct' && !(await ml.keepsPriorMlRows(store.sql))) {
      err(
        'The running companion is older than this command and could not keep the rows before. Install this version first. Nothing was changed.',
      );
      return 3;
    }
    const write = what === 'correct';
    const report = await ml.correctMlVolumes(store.sql, (id) => loadSeries(store.sql, id), {
      ...(from ? { from } : {}),
      write,
    });
    if (args.includes('--json')) out(JSON.stringify(report, null, 2));
    else for (const line of ml.mlVolumeLines(report, write)) out(line);
    return 0;
  } finally {
    await store.stop();
  }
}

async function labCorrections(args: string[], home: string): Promise<number> {
  const from =
    flag(args, 'from') ?? new Date(Date.now() - 14 * 86_400_000).toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) {
    err('Usage: tm-companion lab-corrections [--from YYYY-MM-DD] [--json]');
    return 2;
  }
  const config = await readConfig(home);
  if (!config) {
    err('Not paired yet. Run: tm-companion pair --api https://your-trading-magician-site');
    return 2;
  }
  const store = await connectRunningStore({
    home,
    port: config.pgPort,
    password: config.pgPassword,
    readOnly: true,
  });
  if (!store) {
    err('The companion is not running, so its store cannot be read. Nothing was started.');
    return 3;
  }
  try {
    const c = await import('./lab-corrections');
    if (!(await c.keepsCorrections(store.sql))) {
      err('The running companion is older than this command and keeps no corrections.');
      return 3;
    }
    const report = await c.barCorrections(store.sql, from);
    if (args.includes('--json')) out(JSON.stringify(report, null, 2));
    else for (const line of c.correctionLines(report)) out(line);
    return 0;
  } finally {
    await store.stop();
  }
}

/**
 * Whether Pattern Lab's daily bars are copied from the market store each night (N896). Writes the
 * small settings file only; the running companion acts on it in its next lab pass.
 */
async function labBarsCopy(args: string[], home: string): Promise<number> {
  const { labCopyFile, readLabCopy, writeLabCopy } = await import('./lab-copy');
  const what = args[0] ?? 'status';
  if (!['status', 'on', 'off'].includes(what)) {
    err('Usage: tm-companion lab-bars copy <status|on|off> [--accept A,B,YYYY-MM-DD]');
    return 2;
  }
  const at = args.indexOf('--accept');
  const settings = await readLabCopy(home);
  if (what !== 'status') {
    settings.on = what === 'on';
    if (at >= 0)
      settings.accept = (args[at + 1] ?? '')
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
    await writeLabCopy(home, settings);
  }
  out(
    `Pattern Lab's daily bars are ${settings.on ? 'copied from the market store after each night update' : "the companion's own"}${settings.accept.length ? ` (accepted: ${settings.accept.join(', ')})` : ''}. ${labCopyFile(home)}`,
  );
  return 0;
}

/**
 * Which member list Pattern Lab reads (N904). The running companion's next lab pass brings what the
 * list needs and ranks every day again; nothing else reads the switch.
 */
async function labBarsMembers(args: string[], home: string): Promise<number> {
  const what = args[0] ?? 'status';
  if (what !== 'status' && what !== 'held' && what !== 'corrected') {
    err('Usage: tm-companion lab-bars members <status|corrected|held>');
    return 2;
  }
  const config = await readConfig(home);
  if (!config) {
    err('Not paired yet. Run: tm-companion pair --api https://your-trading-magician-site');
    return 2;
  }
  const store = await connectRunningStore({
    home,
    port: config.pgPort,
    password: config.pgPassword,
    readOnly: what === 'status',
  });
  if (!store) {
    err('The companion is not running, so its store cannot be reached. Nothing was changed.');
    return 3;
  }
  try {
    const m = await import('./lab-members');
    const [has] = await store.sql`select to_regclass('lab.pattern_membership') is not null as view`;
    if (!has?.view) {
      err('The running companion is older than this command: it has one member list.');
      return 3;
    }
    if (what === 'corrected') {
      const { readLabCopy } = await import('./lab-copy');
      const why = m.refusal(await m.memberListStatus(store.sql), (await readLabCopy(home)).on);
      if (why) {
        err(`Not switched. ${why}`);
        return 3;
      }
    }
    if (what !== 'status') await m.setMemberList(store.sql, what);
    for (const line of m.memberListLines(await m.memberListStatus(store.sql))) out(line);
    return 0;
  } finally {
    await store.stop();
  }
}

/**
 * Where the ML and research readers take their daily bars from (`python -m lab.bars`, N866).
 * Neither database is written; `switch` writes the small settings file the readers look at.
 */
/**
 * Pattern Lab's hourly bars (N912): `build` lays them out from the Studio's market store,
 * `status` says what is laid out. The companion must be running (its store is written).
 */
/**
 * The step 1 gate of "After an event I choose" on this computer's own bars (design v3 §9, N968):
 * a few fixed events, worked out by the run's code and by an app back test on the same bars,
 * compared firing by firing. Reads only; prints one line per event and `exact: yes|no`.
 */
async function labEvent(args: string[], home: string): Promise<number> {
  if (
    args[0] !== 'parity' &&
    args[0] !== 'next' &&
    args[0] !== 'known-answer' &&
    args[0] !== 'rescore'
  ) {
    err(
      'Usage: tm-companion lab-event parity [--stocks N] [--from DAY] [--to DAY] [--bar 1d|1h|5m|1m]\n' +
        '       tm-companion lab-event next [--bar 1d|1h] [--all]\n' +
        '       tm-companion lab-event known-answer [--from DAY] [--to DAY]\n' +
        '       tm-companion lab-event rescore --runs 45-53 [--dry] [--with-old]',
    );
    return 2;
  }
  const config = await readConfig(home);
  if (!config) {
    err('Not paired yet. Run: tm-companion pair --api https://your-trading-magician-site');
    return 2;
  }
  const store = await connectRunningStore({
    home,
    port: config.pgPort,
    password: config.pgPassword,
  });
  if (!store) {
    err('The companion is not running, so its store cannot be read. Nothing was started.');
    return 3;
  }
  try {
    if (args[0] === 'next') {
      // N969: the "what happened next" tables, built or brought up to date by hand.
      const { refreshLabNext, LAB_NEXT_BAR_SIZES } = await import('./lab-next');
      const bar = flag(args, 'bar');
      if (bar && !(LAB_NEXT_BAR_SIZES as readonly string[]).includes(bar)) {
        err('--bar is 1d or 1h');
        return 2;
      }
      for (const b of bar ? [bar as '1d' | '1h'] : LAB_NEXT_BAR_SIZES) {
        const r = await refreshLabNext(store.sql, b, {
          all: args.includes('--all'),
          log: (line) => out(line),
        });
        out(JSON.stringify(r));
      }
      return 0;
    }
    if (args[0] === 'known-answer') {
      // N977: an effect planted after the event on a copy of the daily bars (reported, not a gate).
      const { labEventKnownAnswer } = await import('./lab-event-known');
      const trials = await labEventKnownAnswer(store.sql, store.url, {
        from: flag(args, 'from') ?? '2016-01-04',
        to: flag(args, 'to') ?? '2024-12-31',
        log: (line) => out(line),
      });
      const pct = (x: number | null | undefined) =>
        x === null || x === undefined ? '–' : `${(x * 100).toFixed(2)}%`;
      for (const t of trials)
        out(
          `${t.name}, planted ${t.planted}: ${t.events} events, ${pct(t.first?.diff)} against the first yardstick (${t.first?.pass ? 'passes' : 'fails'}), ${pct(t.second?.diff)} against the second (${t.second?.pass ? 'passes' : 'fails'}); with nothing planted ${pct(t.unplanted.first)} and ${pct(t.unplanted.second)}, so planting adds ${pct(t.lift.first)} and ${pct(t.lift.second)}; found ${t.found ? 'yes' : 'no'}, as it should be: ${t.found === t.expected ? 'yes' : 'no'} (${t.seconds} s)`,
        );
      // N990: two no-effect rules built from past returns, on synthetic returns: scorer v1's
      // control must fail them and v2's pass.
      const { labEventNoEffect } = await import('./lab-event-no-effect');
      const noEffect = [...labEventNoEffect('stock-year'), ...labEventNoEffect('same-day')];
      for (const t of noEffect)
        out(
          `no-effect ${t.rule} rule, ${t.control === 'same-day' ? 'scorer v2 (same-day shuffle)' : 'scorer v1 (same-stock shuffle)'}: ${t.events} events, shuffled copies centred at ${t.centre.map((c) => (c === null ? '–' : c.toFixed(2))).join(' and ')}, verdict ${t.code}; passes: ${t.ok ? 'yes' : 'no'}`,
        );
      const fair =
        noEffect.every((t) => t.control === 'stock-year' || t.ok) &&
        noEffect.some((t) => t.control === 'stock-year' && !t.ok);
      out(`no-effect rules: old control fails, new passes: ${fair ? 'yes' : 'no'}`);
      const right = trials.every((t) => t.found === t.expected) && fair;
      out(`known answer: ${right ? 'yes' : 'no'}`);
      return right ? 0 : 1;
    }
    if (args[0] === 'rescore') return await labEventRescore(args, config, store.sql);
    const { labEventParity, LAB_EVENT_PARITY_EVENTS } = await import('./lab-events');
    const from = flag(args, 'from') ?? '2016-01-04';
    const to = flag(args, 'to') ?? '2024-12-31';
    const stocks = Number(flag(args, 'stocks') ?? '50');
    let exact = true;
    for (const [name, source] of Object.entries(LAB_EVENT_PARITY_EVENTS)) {
      const started = Date.now();
      const r = await labEventParity(
        store.sql,
        source,
        from,
        to,
        stocks,
        (['1h', '5m', '1m'] as const).find((b) => b === flag(args, 'bar')) ?? 'day',
      );
      if (r.differ.length > 0) exact = false;
      out(
        `${name}: ${r.instruments} instruments, ${r.marks} events, ${r.differ.length} differ` +
          (r.differ.length
            ? ` (${r.differ
                .slice(0, 5)
                .map((d) => `${d.symbol} ${d.ours} vs ${d.app}`)
                .join('; ')})`
            : '') +
          ` (${Math.round((Date.now() - started) / 1000)} s)`,
      );
    }
    out(`exact: ${exact ? 'yes' : 'no'}`);
    return exact ? 0 : 1;
  } finally {
    await store.stop();
  }
}

/**
 * Re-scores finished each-stock event runs with the current scorer (N990): the same events, data,
 * seed and search period, scored again and sent as a re-score that the cloud keeps beside the
 * original, never over it. No event is chosen and no lockbox opens, so it is not a new try.
 * `--dry` only prints; `--with-old` also scores with scorer v1 to show the old verdict beside.
 */
async function labEventRescore(
  args: string[],
  config: { apiBase: string; token: string },
  sql: LocalStore['sql'],
): Promise<number> {
  const spec = flag(args, 'runs') ?? '';
  const m = /^(\d+)(?:-(\d+))?$/.exec(spec);
  if (!m) {
    err('Usage: tm-companion lab-event rescore --runs 45-53 [--dry] [--with-old]');
    return 2;
  }
  const first = Number(m[1]);
  const last = Number(m[2] ?? m[1]);
  const dry = args.includes('--dry');
  const { LAB_EACH_SCORER_VERSION, LabRunSpec } = await import('@tm/domain');
  const { runLabEvent } = await import('./lab-events');
  const { pushOnce } = await import('./ml');
  const client = new CompanionClient({ apiBase: config.apiBase, token: config.token });
  const quiet = {
    stage: async () => undefined,
    progress: async () => undefined,
    signal: new AbortController().signal,
  };
  const pct = (x: number | null | undefined) =>
    x === null || x === undefined ? '–' : `${x >= 0 ? '+' : '−'}${Math.abs(x * 100).toFixed(2)}%`;
  const rows = await sql<{ run_no: number; spec: unknown }[]>`
    select run_no, spec from lab.run
     where status = 'done' and run_no between ${first} and ${last} order by run_no`;
  let failed = 0;
  for (const row of rows) {
    const s = LabRunSpec.parse(row.spec);
    const source = s.objective.source;
    if (source?.kind !== 'event' || source.on.kind !== 'each') {
      out(`run ${row.run_no}: not an each-stock event run, left as it is`);
      continue;
    }
    const started = Date.now();
    try {
      const old = args.includes('--with-old')
        ? await runLabEvent(sql, s, quiet, Date.now, { noWhy: true, eachControl: 'stock-year' })
        : undefined;
      const result = await runLabEvent(sql, s, quiet);
      const screen = result.screen;
      if (!screen || screen.scorerVersion !== LAB_EACH_SCORER_VERSION)
        throw new Error('the run did not reach the scorer, so there is nothing to re-score');
      const [a, b] = screen.yardsticks;
      const tests = (y: typeof a) =>
        y
          ? `shuffle ${y.stat?.toFixed(2)} vs ${y.barLow?.toFixed(2)}/${y.bar?.toFixed(2)}, no-shuffle bar ±${y.noShuffle?.crit?.toFixed(2)} (df ${y.noShuffle?.df})`
          : '–';
      out(
        `run ${row.run_no} (${screen.side ?? 'rise'}): ${screen.events} events on ${screen.eventDays} days; ` +
          `first yardstick ${pct(a?.diff)} per event, ${pct(a?.perDay)} per day, ${tests(a)}; ` +
          `second ${pct(b?.diff)} per event, ${pct(b?.perDay)} per day, ${tests(b)}; ` +
          `${old ? `old verdict ${old.verdict.code}, ` : ''}new verdict ${result.verdict.code}` +
          `${screen.heldAs ? ` (${screen.heldAs})` : ''}, label ${screen.promising ? `promising (${screen.promising})` : 'none'}` +
          `${screen.weightsDisagree ? ', the two weightings disagree' : ''}; chance pass rate ${screen.control.passRate?.toFixed(3)}` +
          ` (${Math.round((Date.now() - started) / 1000)} s)`,
      );
      if (!dry)
        await pushOnce(
          sql,
          client,
          'lab_run_result',
          `lab_run_rescore:${s.id}:v${LAB_EACH_SCORER_VERSION}`,
          {
            runId: s.id,
            madeAt: new Date().toISOString(),
            result,
            rescore: { scorerVersion: LAB_EACH_SCORER_VERSION },
          },
        );
    } catch (e) {
      failed++;
      err(`run ${row.run_no}: not re-scored: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  out(dry ? 'dry run: nothing was sent' : `re-scores sent: ${rows.length - failed}`);
  return failed ? 1 : 0;
}

async function labHourly(args: string[], home: string): Promise<number> {
  const what = args[0] ?? '';
  if (what !== 'build' && what !== 'status' && what !== 'features' && what !== 'refresh') {
    err(
      'Usage: tm-companion lab-hourly build [--bar 1h|5m|1m] [--from YEAR] [--to YEAR] [--symbols A,B] [--concurrency N] [--again]\n       tm-companion lab-hourly features [--bar 1h|5m|1m] [--symbols A,B]\n       tm-companion lab-hourly refresh [--bar 1h|5m|1m] [--concurrency N]   (all three when no --bar)\n       tm-companion lab-hourly status [--bar 1h|5m|1m]',
    );
    return 2;
  }
  const barName = flag(args, 'bar') ?? '1h';
  if (barName !== '1h' && barName !== '5m' && barName !== '1m') {
    err('--bar is 1h, 5m or 1m');
    return 2;
  }
  const config = await readConfig(home);
  if (!config) {
    err('Not paired yet. Run: tm-companion pair --api https://your-trading-magician-site');
    return 2;
  }
  const store = await connectRunningStore({
    home,
    port: config.pgPort,
    password: config.pgPassword,
  });
  if (!store) {
    err('The companion is not running, so its store cannot be written. Nothing was started.');
    return 3;
  }
  try {
    const { buildHourly, buildHourlyDerived, hourlyStatus, INTRADAY_BARS } =
      await import('./lab-hourly');
    const bar = INTRADAY_BARS[barName];
    if (what === 'status') {
      out(JSON.stringify(await hourlyStatus(store.sql, bar)));
      return 0;
    }
    if (what === 'features') {
      const symbols = flag(args, 'symbols');
      const started = Date.now();
      const result = await buildHourlyDerived(store.sql, {
        bar,
        ...(symbols ? { symbols: symbols.split(',').map((x) => x.trim()) } : {}),
        log: out,
      });
      out(JSON.stringify({ ...result, seconds: Math.round((Date.now() - started) / 1000) }));
      return 0;
    }
    const { barStoreModule, loadBarStore } = await import('./backtest-store');
    const path = barStoreModule(config.barStoreModule);
    if (!path) {
      err('No market store module is set on this computer (`tm-companion backtest-store`).');
      return 2;
    }
    const bars = await (await loadBarStore(path))();
    try {
      if (what === 'refresh') {
        // N938: what the companion does each night, by hand.
        const { refreshIntraday } = await import('./lab-intraday-refresh');
        const concurrency = flag(args, 'concurrency');
        const periods: readonly ('1h' | '5m' | '1m')[] = flag(args, 'bar')
          ? [barName]
          : ['1h', '5m', '1m'];
        let failed = 0;
        for (const p of periods) {
          const result = await refreshIntraday(store.sql, bars, INTRADAY_BARS[p], {
            ...(concurrency ? { concurrency: Number(concurrency) } : {}),
            log: out,
          });
          failed += result.current.failed.length + (result.older?.failed.length ?? 0);
          out(JSON.stringify(result));
        }
        return failed > 0 ? 1 : 0;
      }
      const from = flag(args, 'from');
      const to = flag(args, 'to');
      const symbols = flag(args, 'symbols');
      const concurrency = flag(args, 'concurrency');
      const result = await buildHourly(store.sql, bars, {
        bar,
        ...(from ? { from: Number(from) } : {}),
        ...(to ? { to: Number(to) } : {}),
        ...(symbols ? { symbols: symbols.split(',').map((x) => x.trim()) } : {}),
        ...(concurrency ? { concurrency: Number(concurrency) } : {}),
        again: args.includes('--again'),
        log: out,
      });
      out(JSON.stringify(result));
      return result.failed.length > 0 ? 1 : 0;
    } finally {
      await bars.close();
    }
  } finally {
    await store.stop();
  }
}

async function labBars(args: string[], home: string): Promise<number> {
  const what = args[0] ?? '';
  if (what === 'copy') return labBarsCopy(args.slice(1), home);
  if (what === 'members') return labBarsMembers(args.slice(1), home);
  if (
    !['status', 'compare', 'switch'].includes(what) ||
    (what === 'switch' && args[1] !== 'store' && args[1] !== 'lab')
  ) {
    err(
      'Usage: tm-companion lab-bars <status|compare|switch store|switch lab> [--symbols A,B] [--from DAY] [--to DAY] [--accept-opens DAY:N] [--accept-after-membership N] [--accept-scaled N] [--accept-days SYMBOL:N] [--outlook] [--out FILE]\n       tm-companion lab-bars copy <status|on|off> [--accept A,B,YYYY-MM-DD]\n       tm-companion lab-bars members <status|corrected|held>',
    );
    return 2;
  }
  const config = await readConfig(home);
  if (!config) {
    err('Not paired yet. Run: tm-companion pair --api https://your-trading-magician-site');
    return 2;
  }
  const store = await connectRunningStore({
    home,
    port: config.pgPort,
    password: config.pgPassword,
    readOnly: true,
  });
  if (!store) {
    err('The companion is not running, so its store cannot be read. Nothing was started.');
    return 3;
  }
  try {
    const { ensurePython, runProcess, TRAINER_DIR } = await import('./python');
    const { outlookEnv } = await import('./lab-outlook');
    const result = await runProcess(await ensurePython(home, out), ['-m', 'lab.bars', ...args], {
      cwd: TRAINER_DIR,
      env: outlookEnv(home, store.url),
      log: out,
    });
    return result.code;
  } finally {
    await store.stop();
  }
}

async function main(argv: string[]): Promise<number> {
  const [command, ...args] = argv;
  const home = companionHome();
  switch (command) {
    case 'pair':
      return pair(args, home);
    case 'run':
      return run(home);
    case 'status':
      return status(home);
    case 'agent':
      return agent(args, home);
    case 'forget':
      return forget(home);
    case 'move-data':
      return moveData(home, args);
    case 'mark-cloud-copies':
      return markCopies(home);
    case 'flow-report':
      return flowReport(home);
    case 'flow-status':
      return flowStatus(home);
    case 'flow-eval':
      return flowEval(home);
    case 'trackb-plan':
    case 'trackb-ingest':
    case 'trackb-report':
      return trackb(command, args, home);
    case 'exthours-fetch':
    case 'exthours-run':
    case 'exthours-study':
      return exthours(command, args, home);
    case 'study-register':
    case 'study-results':
      return studyUpload(command, args, home);
    case 'lab-delisted-probe':
      return labDelistedProbe(args, home);
    case 'lab-premarket':
      return labPremarket(args, home);
    case 'lab-minute':
      return labMinute(args, home);
    case 'lab-shares':
      return labShares(args, home);
    case 'lab-index':
      return labIndex(args, home);
    case 'lab-afterhours':
      return labAfterHours(args, home);
    case 'lab-vx':
      return labVx(args, home);
    case 'lab-earnings':
      return labEarnings(args, home);
    case 'ml-model':
      return mlModel(args, home);
    case 'ml-outlook':
      return mlOutlook(args, home);
    case 'ml-meta':
      return mlMeta(args, home);
    case 'ml-backup':
      return mlBackup(home, args);
    case 'backtest-store':
      return backtestStore(home, args);
    case 'backtest-slots':
      return backtestSlotsSetting(home, args);
    case 'store-read':
      return storeRead(args, home);
    case 'lab-features':
      return labFeatures(args, home);
    case 'lab-bars':
      return labBars(args, home);
    case 'lab-corrections':
      return labCorrections(args, home);
    case 'lab-hourly':
      return labHourly(args, home);
    case 'lab-event':
      return labEvent(args, home);
    case 'ml-features':
      return mlFeatures(args, home);
    default:
      err(
        'Usage: tm-companion <pair|run|status|agent|forget|move-data|mark-cloud-copies|flow-report|flow-status|flow-eval|trackb-plan|trackb-ingest|trackb-report|exthours-fetch|exthours-run|exthours-study|study-register|study-results|lab-delisted-probe|lab-premarket|lab-afterhours|lab-shares|lab-index|lab-vx|lab-earnings|ml-model|ml-meta|ml-outlook|ml-backup|backtest-store|backtest-slots|store-read|lab-features|ml-features|lab-corrections|lab-bars|lab-hourly|lab-event>',
      );
      return 2;
  }
}

/**
 * A secret typed with the echo off, or read from standard input when it is not a terminal; never
 * an argument (shell history, process list).
 */
async function readSecret(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) {
    let text = '';
    for await (const chunk of process.stdin) text += String(chunk);
    return text.split(/\r?\n/)[0] ?? '';
  }
  const { createInterface } = await import('node:readline');
  const { Writable } = await import('node:stream');
  process.stdout.write(prompt);
  const silent = new Writable({
    write(_chunk, _encoding, done) {
      done();
    },
  });
  const rl = createInterface({ input: process.stdin, output: silent, terminal: true });
  const line = await new Promise<string>((resolve) => rl.question('', resolve));
  rl.close();
  process.stdout.write('\n');
  return line;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    err(error instanceof Error ? error.message : String(error));
    process.exit(1);
  },
);
