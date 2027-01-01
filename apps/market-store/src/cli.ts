#!/usr/bin/env -S npx tsx
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { gzipSync } from 'node:zlib';
import {
  addDays,
  NYSE_ZONE,
  nyDate,
  zonedWallTimeToIso,
  compareBacktestPair,
  pairSideFrom,
  PRICE_SOURCES,
  priceGate,
  tolerancesText,
  type BacktestRecord,
} from '@tm/domain';
import { COMPARE_SAMPLE, ROUNDING_CANDIDATES, runCompare } from './compare';
import {
  backfillNeedsApp,
  companionHome,
  exportFolders,
  logDir,
  readStoreSettings,
  STORE_DB,
  storeHome,
  writeStoreSettings,
  type StoreSettings,
} from './config';
import { openRunContext, openVendor } from './context';
import { coverageSummary } from './coverage';
import {
  assertDbName,
  closeVersion,
  connect,
  openVersion,
  currentStoreVersion,
  ensureDatabase,
  migrate,
  otherSessions,
  schemaVersion,
  type ServerAddress,
  type Sql,
} from './db';
import { exportFilesIn, runDrill } from './drill';
import { EXIT_PART_FAILED, LOGGED_COMMANDS, logExit, type ExitLog } from './exit-log';
import { exportCopy, exportDump, importCopy } from './export';
import {
  checkInstance,
  defaultDataDir,
  defaultDeps,
  destroyInstance,
  exclusionState,
  initInstance,
  instanceServer,
  instanceState,
  resolveInstance,
  SERVER_LOG,
  startInstance,
  stopInstance,
  type Instance,
  type InstanceDeps,
} from './instance';
import { hasStorePgPassword, PG_PASSWORD_SERVICE, readAlpacaKey } from './keychain';
import { makeLog } from './log';
import {
  backfillDaily,
  backfillMinute,
  backfillOptions,
  everyStockStops,
  mirrorChains,
  mirrorIndices,
  indexCopyWait,
  lastFinalDay,
  markNightSettled,
  nightlyDue,
  nightlyIndicesDue,
  nightlyOptionsDue,
  nightOf,
  nightStartOf,
  settledNight,
  publishCoverage,
  updateNightly,
  updateOptionsNightly,
  withRunLock,
} from './run';
import {
  checkGaps,
  gapList,
  servedEvents,
  unpricedEvents,
  type GapCheck,
  type GapRow,
} from './report';
import { must } from './util';
import { FORMER_MEMBERS, memberBars } from './companies';
import { exactFive, FIVE_MIN_SAMPLE, gateFive, runCompareFive } from './compare-5m';
import {
  gateOf,
  mismatchCsv,
  mismatchText,
  offCsv,
  offText,
  runWide,
  exactText,
  type SeriesResult,
} from './compare-wide';
import { daysCsv, explainDaily, explainDays, explainedCsv, explainedText } from './explain';
import { ALPACA_VENDOR, createAlpacaVendor } from './alpaca';
import { recordQuotesTick } from './option-quotes';
import { downloadNewOptionMinutes, downloadOptionMinutes } from './option-minutes';
import { loadOptionFiles, unloadedOptionFiles, type LoadCounts } from './option-load';
import { realClock, TokenBucket } from './rate-limit';
import { windowAt, WindowGuard } from './windows';
import { feedDay } from './factors';
import { refitEvents } from './ingest';
import type { IntradaySeries } from './intraday';
import { planText, storePlan } from './plan';
import { findGaps, type TickerGap } from './ticker-gaps';
import { checkTickers, splitReusedTickers, type CheckedTicker } from './tickers';
import { indexDays, indexDaysClean, indexDaysCsv, indexDaysText, MEMBERS_FROM } from './index-days';
import { applySources } from './joined';
import { falsePrices, falsePricesCsv, falsePricesText } from './false-prices';
import { jumps, jumpsCsv, jumpsText } from './jumps';
import { minuteDays, minuteDaysCsv, minuteDaysText } from './minute-days';
import { copyMembers, sourceBars, tickerBars } from './sources';
import { scopeInstruments } from './universe';

/**
 * The market store's command line (ADR 0223, P1). Run from the store's own
 * checkout: `pnpm --filter @tm/market-store cli <command>`.
 *
 *   init [--data-dir <folder>] [--port <n>]
 *                                  creates the store's own Postgres instance (initdb; default
 *                                  ~/tm-market-store-data/pg, 127.0.0.1:54332), its password in
 *                                  the Keychain, and excludes the folder from Time Machine
 *   start | stop                   starts or stops the store's own Postgres
 *   status                         the instance, store version, data-through date, schema
 *   migrate                        creates the market_store database and its tables
 *   check-key                      one tiny Alpaca request: does SIP data come back?
 *   backfill-daily [--from D] [--to D] [--symbols A,B]
 *   backfill-minute [--from D] [--to D] [--symbols A,B] [--series 1m|5m|both] [--concurrency n]
 *                                  1-minute bars from 2016-01-04 (N818), resumable by symbol-month;
 *                                  --series 5m also stores Alpaca's own 5Min bars
 *   backfill-options [--underlyings A,B] [--to D] [--without-opening] [--concurrency n]
 *                                  option contracts (expired too) and daily OPRA bars from Feb 2024
 *   mirror-chains [--full] [--check] Railway's recorded option chains through core_mirror
 *   download-option-minutes --underlyings A,B [--dir D] [--to D] [--band 10] [--days 60] [--until HH:MM] [--rpm n]
 *                                  1-minute OPRA option bars to files (N927), resumable, no database;
 *                                  stops by itself at 21:30 New York (or --until)
 *   load-option-files [--kind minutes|quotes|both] [--until HH:MM]
 *   nightly-options [--until HH:MM] [--force]   (N940: new 1-minute option bars + the day's quotes)
 *                                  the option files (N927) into the store, as the store's only
 *                                  writer; resumable, stops by itself at 21:30 New York
 *   record-quotes [--dir D] [--force] [--trial]
 *                                  one market-hours tick: this slot's option bid/ask snapshot to a
 *                                  file (N927); no database, run by its own LaunchAgent
 *   mirror-indices                 the indices' daily histories (VIX, SPX, NDX, FNG) from Railway
 *   plan [--to D]                  request counts, run times and sizes of every backfill (no request)
 *   compare-1h [--symbols A,B] [--from D] [--to D]
 *                                  Alpaca's 30-minute bars, which hourly ones are joined from,
 *                                  against those built from 1-minute bars
 *   compare-5m [--symbols A,B] [--from D] [--to D] [--apply]
 *                                  Alpaca's 5Min bars against those built from 1-minute bars
 *   update                         the nightly incremental: daily bars, auctions, actions, factors,
 *                                  index histories and (once backfilled) 1-minute bars, then the
 *                                  options and the chain mirror in a version of their own (N992)
 *   nightly                        the LaunchAgent's tick: runs both parts once a night from the
 *                                  night's start, each with its own tries
 *   coverage [--json]              coverage summary (and misses)
 *   coverage --gaps [--check]      each instrument's missing days; --check asks Alpaca for them again
 *   coverage --unpriced            the events the store's own factors could not price, and those
 *                                  that took Alpaca's own factor (N838)
 *   coverage --send                sends the summary to the app's page Admin › Market data store
 *   tickers [--check] [--split] [--symbols A,B]
 *                                  tickers two companies had: --check asks Alpaca's asset records
 *                                  about each, --split gives the former companies their own
 *                                  instruments (N837)
 *   compare-runs A.json B.json     T2 (N884): a back test run two ways (each file as the app's
 *                                  get_backtest gives it, every cycle), compared on tolerance;
 *                                  reads files only, exit 1 when the pair stops
 *   compare [--symbols A,B] [--from D] [--to D] [--apply]
 *                                  Alpaca's adjusted bars against the store's computed ones
 *   compare --interval 5m|1h --symbols A,B --from D --to D
 *                                  the same for intraday bars as back tests read them, with the first
 *                                  bars that differ, figure by figure (N897)
 *   compare --wide [--offline]     every stock's adjusted daily bars as the store works them out
 *                                  against those Alpaca served, and 5-minute bars of 60 stocks or
 *                                  more against Alpaca's own: every split of the last two years,
 *                                  prices under $1 and under $10 (N849). Every difference goes to
 *                                  a file; --offline asks Alpaca nothing (daily bars only). The
 *                                  nightly update checks a sample that moves every night
 *   compare --wide --refit         the daily part with every factor worked out anew by this version,
 *                                  before it is installed (N865). Writes nothing, asks nothing
 *   compare --explain [--symbols A,B]
 *                                  what each differing daily figure is worked out from: raw figure,
 *                                  factor, the result before rounding, how far it is from Alpaca's,
 *                                  and how well Alpaca's bars tell the factor (N861). No request
 *   compare --explain --symbols A --from D --to D
 *                                  those days' bars as kept, as worked out and as Alpaca has them
 *                                  now, raw and adjusted, and the events around them (at most 31
 *                                  days and 5 symbols). With --ticker-on D, or - for no renames,
 *                                  also the raw bars of the company that had the ticker that day
 *                                  (N877)
 *   compare --index-days [--by app|code] [--from D] [--to D]
 *                                  every index and member-day: a bar, the right company's, no company
 *                                  twice (N880); members by the app's list or by this code's; reads only
 *   compare --minute-days [--symbols A,B] [--from D] [--to D]
 *                                  the store's 1-minute bars against its own daily bars, by year and
 *                                  stock (N897); asks Alpaca nothing, reads only
 *   compare --jumps [--symbols A,B] [--from D] [--to D]
 *                                  one-day jumps in the adjusted daily bars that no holder had, each
 *                                  with its reason (N903); asks Alpaca nothing, reads only
 *   compare --false-prices [--symbols A,B] [--from D] [--to D]
 *                                  prices the feed itself has wrong: closes, highs and lows against the
 *                                  minutes and auctions, dividends taken off twice, jumps from the
 *                                  adjusting (N923); asks Alpaca nothing, reads only; also every night
 *   compare --companies --export DIR [--from D]
 *                                  the own bars of the former members (N877), asked as of their
 *                                  last day, daily and by the minute, in files; stores nothing
 *   sources [--symbols DD.2017,CTRA]
 *                                  the companies whose bars are put together from more than a
 *                                  ticker (N880): their days, and the bars around every join, raw
 *                                  and adjusted. Asks Alpaca, reads and writes no store
 *   sources --tickers A,B --from D --to D [--ticker-on D]
 *                                  raw daily bars of tickers, as of a day; the same
 *   sources --apply [--symbols CTRA]
 *                                  gives each of those companies its own days, minute bars included
 *   sources --copy DIR [--also SPY] [--to D] [--from-store]
 *                [--five-minute A,B]
 *                                  the index members' daily bars as back tests read them, and the
 *                                  corrected ones (from Alpaca, or the store's own), in files for a
 *                                  measurement, with the last 210 days' 5-minute bars of the symbols
 *                                  named; the store is only read
 *   drill [--vendor alpaca] [--keep-copy]          deletion drill on a copy of the store
 *   drill --live --vendor alpaca [--wipe-instance] real deletion (asks for the vendor typed back);
 *                                                  --wipe-instance also removes the whole instance
 *   export <folder> [--format dump|copy] [--pg-dump <path>]
 *   import-copy <folder> --database <new_db>       restore a copy export into a new database
 *
 * Commands that read or write the store start its Postgres when it is not
 * running and leave it running (`stop` ends it); `nightly` stops it again
 * when it started it and nobody else is connected. The companion's Postgres
 * is never used. Nothing it prints holds the key, the pairing token or the
 * database password.
 *
 * Commands that write leave their exit code in the store's log (N835): 0 done, 1 failed, 3 the
 * update is done but a part of it failed (the log names it), 128 + n stopped by signal n.
 */

const out = (line: string) => process.stdout.write(`${line}\n`);

function flags(argv: string[]) {
  const named = new Map<string, string | true>();
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = must(argv[i]);
    if (a.startsWith('--')) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        named.set(a.slice(2), next);
        i += 1;
      } else named.set(a.slice(2), true);
    } else positional.push(a);
  }
  const str = (k: string) => {
    const v = named.get(k);
    return typeof v === 'string' ? v : undefined;
  };
  return { named, positional, str, has: (k: string) => named.has(k) };
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
function date(v: string | undefined, name: string): string | undefined {
  if (v === undefined) return undefined;
  if (!DATE.test(v)) throw new Error(`--${name} must be YYYY-MM-DD`);
  return v;
}

interface Env {
  home: string;
  settings: StoreSettings;
  inst: Instance;
  deps: InstanceDeps;
  log: (line: string) => void;
}

async function env(): Promise<Env> {
  const home = storeHome();
  const settings = await readStoreSettings(home);
  const log = makeLog(home);
  return {
    home,
    settings,
    inst: resolveInstance(settings),
    deps: defaultDeps(companionHome(), log),
    log,
  };
}

/** The store's instance, started if it is not running. */
async function serverFor(
  e: Env,
  leaveRunning = true,
): Promise<{ server: ServerAddress; started: boolean }> {
  const server = await instanceServer(e.inst, e.deps);
  const started = (await startInstance(e.inst, e.deps)) === 'started';
  if (started && leaveRunning) out("The store's Postgres keeps running; `stop` stops it.");
  return { server, started };
}

/** The folders of Alpaca's option files outside the database (N927). */
const optionFileDirs = (settings: StoreSettings) => [
  settings.optionQuotes.dir ?? join(dirname(defaultDataDir()), 'option-quotes'),
  join(dirname(defaultDataDir()), 'option-minutes'),
];

/**
 * Keeps a folder of vendor files out of Time Machine, as the store's data folder is (macOS; once:
 * a marker file says it was done), so the vendor's data can be deleted alone, backups included.
 */
async function keepOutOfTimeMachine(dir: string, log: (line: string) => void): Promise<void> {
  await mkdir(dir, { recursive: true });
  if (process.platform !== 'darwin') return;
  const marker = join(dir, '.time-machine-excluded');
  try {
    await readFile(marker);
    return;
  } catch {
    // Not yet.
  }
  await new Promise<void>((done, fail) =>
    execFile('/usr/bin/tmutil', ['addexclusion', dir], (error) => (error ? fail(error) : done())),
  );
  await writeFile(marker, `${new Date().toISOString()}\n`);
  log(`Time Machine: ${dir} excluded.`);
}

/** Today's (or, once past, tomorrow's) HH:MM New York as epoch ms. */
function stopTime(hhmm: string): number | undefined {
  const iso = zonedWallTimeToIso(`${nyDate(new Date())}T${hhmm}`, NYSE_ZONE);
  let at = iso ? Date.parse(iso) : undefined;
  if (at !== undefined && at <= Date.now()) at += 24 * 3_600_000;
  return at;
}

/** The option files not yet loaded into the store, as one store version under the run lock (N927). */
async function loadOptionFilesNow(
  e: Env,
  kind: 'minutes' | 'quotes' | 'both',
  stopAt: number | undefined,
): Promise<number> {
  const [quotesDir, minutesDir] = optionFileDirs(e.settings);
  return withStore(e, (sql) =>
    withRunLock(sql, async () => {
      const waiting =
        (kind !== 'quotes' ? await unloadedOptionFiles(sql, 'option_1m', must(minutesDir)) : 0) +
        (kind !== 'minutes' ? await unloadedOptionFiles(sql, 'option_quote', must(quotesDir)) : 0);
      if (waiting === 0) {
        e.log('Option files: nothing new to load; no store version opened.');
        out('Nothing new to load.');
        return 0;
      }
      const version = await openVersion(sql, 'backfill', { dataset: 'option-files', kind });
      const detail: Record<string, LoadCounts> = {};
      try {
        const say = (line: string) => {
          e.log(line);
          out(line);
        };
        const opts = stopAt !== undefined ? { stopAt } : {};
        if (kind !== 'quotes')
          detail.option_1m = await loadOptionFiles(
            sql,
            'option_1m',
            must(minutesDir),
            version,
            opts,
            say,
          );
        if (kind !== 'minutes')
          detail.option_quote = await loadOptionFiles(
            sql,
            'option_quote',
            must(quotesDir),
            version,
            opts,
            say,
          );
        await closeVersion(sql, version, 'done', detail);
      } catch (err) {
        await closeVersion(sql, version, 'failed', { error: String(err) }).catch(() => {});
        throw err;
      }
      out(`Store version ${version} done.`);
      return 0;
    }),
  );
}

async function withStore<T>(e: Env, fn: (sql: Sql) => Promise<T>): Promise<T> {
  const { server } = await serverFor(e);
  const sql = connect(server, STORE_DB);
  try {
    return await fn(sql);
  } finally {
    await sql.end();
  }
}

const vendorFor = (e: Env, guarded: boolean) => openVendor(e.settings, e.log, guarded);
const runContext = (e: Env, sql: Sql, withUniverse: boolean) =>
  openRunContext(e.settings, sql, e.log, withUniverse);

const list = (v: string | undefined) =>
  v
    ?.split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);

function concurrencyFlag(v: string | undefined, fallback: number): number {
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 16) throw new Error('--concurrency is 1 to 16');
  return n;
}

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

/** `compare --wide` (N849): the counts here, every differing figure in a file beside the report. */
async function compareWide(
  e: Env,
  sql: Sql,
  { offline, refit }: { offline: boolean; refit: boolean },
): Promise<number> {
  const now = new Date();
  const instruments = await scopeInstruments(sql);
  const factors = refit
    ? await refitEvents(sql, { vendor: ALPACA_VENDOR, asOf: feedDay(now) })
    : undefined;
  if (factors) out(`Factors worked out anew for ${factors.size} instruments; none is stored.`);
  const run = async () =>
    runWide(
      sql,
      offline ? null : await vendorFor(e, true),
      instruments,
      {
        asOf: feedDay(now),
        to: lastFinalDay(now),
        minuteFrom: e.settings.minuteFrom,
        ...(factors ? { factors } : {}),
        read: {
          rounding: {
            priceDecimals: e.settings.priceDecimals,
            roundVolume: e.settings.roundVolume,
          },
          fiveMinute: e.settings.fiveMinuteSource,
        },
      },
      out,
    );
  // Alone on the request allowance: beside a download the two together would pass the cap.
  const report = offline ? await run() : await withRunLock(sql, run);
  const parts = [report.daily, ...(report.fiveMinute ? [report.fiveMinute] : [])];
  const mismatches = parts.flatMap((p) => p.mismatches);
  const name = join(logDir(e.home), `compare-wide-${now.toISOString().replace(/[:.]/g, '')}`);
  const off = parts.flatMap((p) => p.off);
  const short = ({ mismatches: list, off: stocks, ...rest }: SeriesResult) => ({
    ...rest,
    listed: list.length,
    stocksOff: stocks.length,
  });
  await writeFile(
    `${name}.json`,
    `${JSON.stringify(
      {
        ...report,
        daily: short(report.daily),
        fiveMinute: report.fiveMinute && short(report.fiveMinute),
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  await writeFile(`${name}.csv`, mismatchCsv(mismatches), { mode: 0o600 });
  await writeFile(`${name}-stocks.csv`, offCsv(off), { mode: 0o600 });
  if (report.fiveMinute)
    out(
      `5-minute sample: ${new Set(report.samples.map((s) => s.symbol)).size} stocks, ` +
        `with all ${report.splits} splits since ${report.splitsSince}; ${report.fiveMinute.requests} requests.`,
    );
  for (const p of parts) out(offText(p === report.daily ? 'Daily bars' : '5-minute bars', p.off));
  for (const o of off.filter((x) => x.worst > 0.001).slice(0, 60))
    out(
      `  ${o.symbol} ${o.series}: ${(o.worst * 100).toFixed(2)}% off at worst (${o.at}), ` +
        `${o.priceBars} of ${o.bars} bars`,
    );
  for (const m of mismatches.slice(0, 20)) out(`  ${mismatchText(m)}`);
  const unlisted = parts.reduce((a, p) => a + p.unlisted, 0);
  if (unlisted) out(`${unlisted} more differing figures are counted, not listed.`);
  out(
    `Report: ${name}.json; every stock that differs: ${name}-stocks.csv; the figures: ${name}.csv`,
  );
  // N884: the check passes on T1, not on an exact match; whether it was exact is still said.
  const gate = gateOf(parts);
  out(`${gate.line} ${exactText(mismatches)}`);
  out(tolerancesText('t1'));
  return !gate.passed || report.fiveMinute?.notHeld.length ? 2 : 0;
}

/** `compare --explain` (N861): what differing daily figures are worked out from; only reads. */
async function compareExplain(
  e: Env,
  sql: Sql,
  input: {
    symbols: string[] | undefined;
    from: string | undefined;
    to: string | undefined;
    tickerOn: string | undefined;
  },
): Promise<number> {
  const now = new Date();
  const asOf = feedDay(now);
  const scope = await scopeInstruments(sql);
  const unknown = input.symbols?.filter((s) => !scope.some((i) => i.symbol === s)) ?? [];
  if (unknown.length) throw new Error(`Not in the store: ${unknown.join(', ')}`);
  const instruments = input.symbols
    ? scope.filter((i) => input.symbols?.includes(i.symbol))
    : scope;
  const name = join(logDir(e.home), `compare-explain-${now.toISOString().replace(/[:.]/g, '')}`);
  const { from, to, tickerOn } = input;
  if (from || to) {
    if (!from || !to || !input.symbols?.length)
      throw new Error('Days need --symbols, --from and --to');
    if (to < from || addDays(from, 31) < to || instruments.length > 5)
      throw new Error('At most 31 days and 5 symbols');
    // Alone on the request allowance, as `compare --wide` is.
    const parts = await withRunLock(sql, async () => {
      const vendor = await vendorFor(e, true);
      const found = [];
      for (const i of instruments)
        found.push(
          await explainDays(sql, vendor, i, { from, to, asOf, ...(tickerOn ? { tickerOn } : {}) }),
        );
      return found;
    });
    const text = daysCsv({
      bars: parts.flatMap((p) => p.bars),
      events: parts.flatMap((p) => p.events),
    });
    await writeFile(`${name}.csv`, text, { mode: 0o600 });
    out(text.trimEnd());
    out(`File: ${name}.csv`);
    return 0;
  }
  const rows = await explainDaily(sql, instruments, asOf);
  await writeFile(`${name}.csv`, explainedCsv(rows), { mode: 0o600 });
  for (const line of explainedText(rows)) out(line);
  out(`Every figure: ${name}.csv`);
  return 0;
}

/** `compare --companies --export DIR` (N877): the former members' own bars in files, for trials. */
async function exportCompanies(e: Env, sql: Sql, dir: string, from: string): Promise<number> {
  const daily = ['ticker,day,adjustment,open,high,low,close,volume'];
  const minutes = ['ticker,day,minute,close,volume'];
  const { requests, moves } = await withRunLock(sql, async () =>
    memberBars(await vendorFor(e, true), FORMER_MEMBERS, from, {
      daily: (lines) => void lines.forEach((l) => daily.push(l)),
      minutes: (lines) => void lines.forEach((l) => minutes.push(l)),
    }),
  );
  for (const x of moves)
    out(`  ${x.ticker} ${x.adjustment}: prices before ${x.day} times ${x.ratio.toFixed(6)}`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  for (const [name, lines] of [
    ['members-daily.csv', daily],
    ['members-minutes.csv.gz', minutes],
  ] as const) {
    const text = `${lines.join('\n')}\n`;
    const body = name.endsWith('.gz') ? gzipSync(text) : Buffer.from(text);
    await writeFile(join(dir, name), body, { mode: 0o600, flag: 'wx' });
    const sha = createHash('sha256').update(body).digest('hex');
    out(`${join(dir, name)}: ${lines.length - 1} bars, sha256 ${sha}`);
  }
  out(`${requests} requests; nothing was stored.`);
  return 0;
}

const dayCount = (n: number) => `${n} trading ${n === 1 ? 'day' : 'days'}`;

function gapLine(g: GapRow | GapCheck): string {
  const span = g.from === g.to ? g.from : `${g.from} to ${g.to}`;
  const head = `  ${g.symbol}: ${span} (${dayCount(g.days.length)}; held ${g.firstDay} to ${g.lastDay})`;
  if (!('vendorHas' in g)) return head;
  if (g.vendorHas.length)
    return `${head}: MISSED BY THE STORE, Alpaca has ${g.vendorHas.join(', ')}`;
  return g.auctionOnly.length
    ? `${head}: Alpaca has no bar either, but lists auction prints on ${g.auctionOnly.join(', ')}`
    : `${head}: Alpaca has no bar and no auction print either`;
}

function tickerLine(g: TickerGap): string {
  const carried = g.carried ? `, ${g.carried} of them carried bars of no volume` : '';
  return `  ${g.symbol}: last trade ${g.last}, next ${g.first} (${dayCount(g.sessions)} between${carried})`;
}

function checkedLines(c: CheckedTicker): string[] {
  const says = { reused: 'ANOTHER COMPANY', same: 'same company', undecided: 'UNDECIDED' };
  const lines = [`${tickerLine(c)}: ${says[c.verdict]}. ${c.why}`];
  for (const m of c.members)
    lines.push(
      `      member of ${m.group} ${m.from} to ${m.to ?? 'today'}: ` +
        { before: 'the company before', after: 'the company after', both: 'BOTH SIDES' }[m.side],
    );
  return lines;
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  let exitLog: ExitLog | null = null;
  if (command && LOGGED_COMMANDS.has(command))
    exitLog = logExit(command, makeLog(storeHome(), false));
  const f = flags(rest);
  switch (command) {
    case 'init': {
      const e = await env();
      const dataDirFlag = f.str('data-dir');
      const portFlag = f.str('port');
      if (dataDirFlag !== undefined && !isAbsolute(dataDirFlag)) {
        throw new Error('--data-dir must be an absolute path');
      }
      const port = portFlag === undefined ? e.settings.port : Number(portFlag);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) {
        throw new Error('--port must be a whole number from 1024 to 65535');
      }
      const settings: StoreSettings = {
        ...e.settings,
        ...(dataDirFlag ? { dataDir: resolve(dataDirFlag) } : {}),
        port,
      };
      const inst = resolveInstance(settings);
      checkInstance(inst, e.deps);
      const r = await initInstance(inst, e.deps);
      await writeStoreSettings(e.home, settings);
      out(
        `${r.created ? 'Created' : 'Found'} the store's own Postgres instance in ${r.dataDir} (port ${r.port}, 127.0.0.1 only).`,
      );
      out(`Its password is in the Keychain item "${PG_PASSWORD_SERVICE}" (never printed).`);
      for (const line of r.exclusion) out(line);
      out(`Settings: ${join(e.home, 'settings.json')}. Next: migrate.`);
      return 0;
    }
    case 'start': {
      const e = await env();
      const r = await startInstance(e.inst, e.deps);
      out(
        r === 'started'
          ? `Started on 127.0.0.1:${e.inst.port}.`
          : `Already running (${e.inst.dataDir}).`,
      );
      return 0;
    }
    case 'stop': {
      const e = await env();
      const r = await stopInstance(e.inst, e.deps);
      out(r === 'stopped' ? 'Stopped.' : 'Not running.');
      return 0;
    }
    case 'migrate': {
      const e = await env();
      const { server } = await serverFor(e);
      const created = await ensureDatabase(server, STORE_DB);
      const applied = await withStore(e, migrate);
      out(
        `${created ? 'Created' : 'Found'} database ${STORE_DB} in the store's own instance (${e.inst.dataDir}); migrations applied: ${applied.join(', ') || 'none (up to date)'}.`,
      );
      await writeStoreSettings(e.home, e.settings);
      out(`Settings: ${join(e.home, 'settings.json')}; logs: ${logDir(e.home)}.`);
      return 0;
    }
    case 'check-key': {
      const e = await env();
      // One request, by the owner's hand: the window guard does not hold it.
      const vendor = await vendorFor(e, false);
      const r = await vendor.checkFeed();
      out(r.ok ? `SIP data: yes. ${r.detail}` : `SIP data: no. ${r.detail}`);
      return r.ok ? 0 : 1;
    }
    case 'backfill-daily': {
      const e = await env();
      const symbols = f
        .str('symbols')
        ?.split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
      return withStore(e, async (sql) => {
        const ctx = await runContext(e, sql, backfillNeedsApp(symbols));
        const from = date(f.str('from'), 'from');
        const to = date(f.str('to'), 'to');
        const r = await backfillDaily(ctx, {
          ...(from ? { from } : {}),
          ...(to ? { to } : {}),
          ...(symbols?.length ? { symbols } : {}),
        });
        out(`Store version ${r.version} done.`);
        return everyStockStops(r.check) || r.factors.keptFormer.length ? 2 : 0;
      });
    }
    case 'backfill-minute': {
      const e = await env();
      const symbols = list(f.str('symbols'));
      const seriesFlag = f.str('series') ?? '1m';
      const series: IntradaySeries[] =
        seriesFlag === '1m'
          ? ['bar_1m']
          : seriesFlag === '5m'
            ? ['bar_5m']
            : seriesFlag === 'both'
              ? ['bar_1m', 'bar_5m']
              : (() => {
                  throw new Error('--series is 1m, 5m or both');
                })();
      return withStore(e, async (sql) => {
        // With the app's connection: it is told how far the download is (N850).
        const ctx = await runContext(e, sql, true);
        ctx.concurrency = concurrencyFlag(f.str('concurrency'), e.settings.backfillConcurrency);
        const from = date(f.str('from'), 'from');
        const to = date(f.str('to'), 'to');
        const r = await backfillMinute(ctx, {
          ...(from ? { from } : {}),
          ...(to ? { to } : {}),
          ...(symbols?.length ? { symbols } : {}),
          series,
        });
        out(`Store version ${r.version} done.`);
        return 0;
      });
    }
    case 'backfill-options': {
      const e = await env();
      const underlyings = list(f.str('underlyings'));
      return withStore(e, async (sql) => {
        const ctx = await runContext(e, sql, false);
        ctx.concurrency = concurrencyFlag(f.str('concurrency'), e.settings.backfillConcurrency);
        const to = date(f.str('to'), 'to');
        const r = await backfillOptions(ctx, {
          ...(underlyings?.length ? { underlyings } : {}),
          ...(to ? { to } : {}),
          withoutOpening: f.has('without-opening'),
        });
        if (r.refused.length)
          out(
            `Alpaca lists no options under ${r.refused.length} of the names, which were left out: ${r.refused.join(', ')}.`,
          );
        out(`Store version ${r.version} done.`);
        return 0;
      });
    }
    case 'download-option-minutes': {
      const e = await env();
      const underlyings = list(f.str('underlyings'));
      if (!underlyings?.length) throw new Error('--underlyings A,B is needed');
      const dir = f.str('dir') ?? must(optionFileDirs(e.settings)[1]);
      await keepOutOfTimeMachine(dir, e.log);
      const to = date(f.str('to'), 'to') ?? addDays(nyDate(new Date()), -1);
      const band = Number(f.str('band') ?? 10);
      const days = Number(f.str('days') ?? 60);
      if (!(band > 0 && band <= 50) || !Number.isInteger(days) || days < 0 || days > 400)
        throw new Error('--band is 0 to 50 (percent), --days 0 to 400');
      const rpm = Number(f.str('rpm') ?? e.settings.optionQuotes.requestsPerMinute);
      if (!Number.isInteger(rpm) || rpm < 1 || rpm > e.settings.requestsPerMinute)
        throw new Error(`--rpm is 1 to the store's cap (${e.settings.requestsPerMinute})`);
      // Stops before the nightly update (22:00 New York) unless told another time.
      const until = f.str('until') ?? '21:30';
      const stopIso = zonedWallTimeToIso(`${nyDate(new Date())}T${until}`, NYSE_ZONE);
      let stopAt = stopIso ? Date.parse(stopIso) : undefined;
      if (stopAt !== undefined && stopAt <= Date.now()) stopAt += 24 * 3_600_000;
      const credentials = await readAlpacaKey();
      // Its own cap (the store thread's 200 a minute) and the outlook windows' guard.
      const vendor = createAlpacaVendor({
        credentials,
        bucket: new TokenBucket(rpm, 20),
        guard: new WindowGuard(realClock, e.log, true),
        clock: realClock,
        log: e.log,
      });
      const r = await downloadOptionMinutes(
        vendor,
        underlyings,
        { dir, to, scope: { strikeBandPct: band, maxDays: days }, ...(stopAt ? { stopAt } : {}) },
        (line) => {
          e.log(line);
          out(line);
        },
      );
      out(
        `Option minutes: ${r.batches} batches, ${r.bars} bars, ${r.requests} requests (${r.skipped} batches already there).`,
      );
      return 0;
    }
    case 'load-option-files': {
      const e = await env();
      const kind = f.str('kind') ?? 'both';
      if (!['minutes', 'quotes', 'both'].includes(kind))
        throw new Error('--kind is minutes, quotes or both');
      return loadOptionFilesNow(
        e,
        kind as 'minutes' | 'quotes' | 'both',
        stopTime(f.str('until') ?? '21:30'),
      );
    }
    case 'nightly-options': {
      // N940 (Yong 2026-12-29): the day's new 1-minute option bars and recorded quotes into the
      // store, after the close (17:15 New York on weekdays by its LaunchAgent), outside the outlook
      // windows, stopping by 20:45 so the 21:00 window and the 22:00 update meet a settled store.
      const e = await env();
      const now = Date.now();
      const w = windowAt(now);
      if (w && !f.has('force')) {
        e.log(`Nightly options: not run in the outlook window ${w.name}.`);
        out(`Not run in the outlook window ${w.name}.`);
        return 0;
      }
      // Only between the end of the 15:20-16:51 window and the stop time, today: launchd starts a
      // missed job when the Mac wakes, and a late start must not hold the run lock through the
      // 22:00 update or the morning run (store thread's review of PR 910).
      const until = f.str('until') ?? '20:45';
      const today = nyDate(new Date(now));
      const stopIso = must(zonedWallTimeToIso(`${today}T${until}`, NYSE_ZONE));
      const opensAt = Date.parse(must(zonedWallTimeToIso(`${today}T16:51`, NYSE_ZONE)));
      // By hand with --force past the stop time: no stop (never tomorrow evening's).
      const stopAt = now < Date.parse(stopIso) ? Date.parse(stopIso) : undefined;
      if ((now < opensAt || stopAt === undefined) && !f.has('force')) {
        e.log(`Nightly options: runs only from 16:51 to ${until} New York; not run.`);
        out(`Runs only from 16:51 to ${until} New York; not run.`);
        return 0;
      }
      const say = (line: string) => {
        e.log(line);
        out(line);
      };
      const minutesDir = must(optionFileDirs(e.settings)[1]);
      const credentials = await readAlpacaKey();
      const vendor = createAlpacaVendor({
        credentials,
        bucket: new TokenBucket(e.settings.optionQuotes.requestsPerMinute, 20),
        guard: new WindowGuard(realClock, e.log, true),
        clock: realClock,
        log: e.log,
      });
      const r = await downloadNewOptionMinutes(
        vendor,
        minutesDir,
        { now, ...(stopAt !== undefined ? { stopAt } : {}) },
        say,
      );
      if (r)
        say(
          `Option minutes ${r.from} to ${r.to}: ${r.batches} batches, ${r.bars} bars, ${r.requests} requests${r.stopped ? ' (stopped; the next run resumes)' : ''}.`,
        );
      return loadOptionFilesNow(e, 'both', stopAt);
    }
    case 'record-quotes': {
      const e = await env();
      const q = e.settings.optionQuotes;
      const now = Date.now();
      if (q.skipOutlookWindows && !f.has('force')) {
        const w = windowAt(now);
        if (w) {
          e.log(`Option quotes: slot skipped (outlook window ${w.name}).`);
          return 0;
        }
      }
      const dir = f.str('dir') ?? q.dir ?? must(optionFileDirs(e.settings)[0]);
      await keepOutOfTimeMachine(dir, e.log);
      const credentials = await readAlpacaKey();
      // Its own cap and no window guard: a slot inside a window is skipped above, never held.
      const vendor = createAlpacaVendor({
        credentials,
        bucket: new TokenBucket(q.requestsPerMinute, Math.min(50, q.requestsPerMinute)),
        guard: new WindowGuard(realClock, e.log, false),
        clock: realClock,
        log: e.log,
      });
      const r = await recordQuotesTick(vendor, q, dir, Date.now, e.log, f.has('trial'));
      if (r.status === 'taken')
        out(`Option quotes: ${r.contracts} contracts, ${r.requests} requests, ${r.file}.`);
      return r.failed.length ? EXIT_PART_FAILED : 0;
    }
    case 'mirror-chains': {
      const e = await env();
      return withStore(e, async (sql) => {
        const ctx = await runContext(e, sql, true);
        const r = await mirrorChains(ctx, { full: f.has('full'), check: f.has('check') });
        out(
          `Store version ${r.version}: ${r.days} underlying-days of recorded chains (${r.mode}), ${r.rows} contracts.`,
        );
        if (r.check)
          out(
            `Counted ${r.check.compared} underlying-days: ${r.check.copied} copied again, ${r.check.kept} only here.`,
          );
        return 0;
      });
    }
    case 'mirror-indices': {
      const e = await env();
      return withStore(e, async (sql) => {
        const r = await mirrorIndices(await runContext(e, sql, true));
        for (const h of r.held)
          out(`${h.symbol}: ${h.rows} days, ${h.firstDay} to ${h.lastDay} (${h.source}).`);
        for (const x of r.failed) out(`${x.symbol}: not copied (${x.error}).`);
        out(`Store version ${r.version} done.`);
        return r.failed.length ? 1 : 0;
      });
    }
    case 'plan': {
      const e = await env();
      return withStore(e, async (sql) => {
        const to = date(f.str('to'), 'to') ?? lastFinalDay(new Date());
        const concurrency = e.settings.backfillConcurrency;
        const lines = await storePlan(sql, {
          to,
          minuteFrom: e.settings.minuteFrom,
          cap: e.settings.requestsPerMinute,
          concurrency,
        });
        for (const l of planText(lines, e.settings.requestsPerMinute, concurrency)) out(l);
        return 0;
      });
    }
    case 'compare-1h':
    case 'compare-5m': {
      const hourly = command === 'compare-1h';
      const e = await env();
      const symbols = list(f.str('symbols')) ?? FIVE_MIN_SAMPLE;
      return withStore(e, async (sql) => {
        const vendor = await vendorFor(e, true);
        const to = date(f.str('to'), 'to') ?? lastFinalDay(new Date());
        const from = date(f.str('from'), 'from') ?? to;
        const r = await runCompareFive(
          sql,
          vendor,
          await scopeInstruments(sql, symbols),
          { from, to },
          hourly ? '30Min' : '5Min',
        );
        const file = join(
          logDir(e.home),
          `${command}-${new Date().toISOString().replace(/[:.]/g, '')}.json`,
        );
        await writeFile(file, `${JSON.stringify(r, null, 2)}\n`, { mode: 0o600 });
        out(
          `${hourly ? '30-minute' : '5-minute'} bars: ${r.identical}/${r.compared} identical to Alpaca's (${r.onlyAlpaca} only at Alpaca, ${r.onlyStore} only built); fields differing: ${JSON.stringify(r.differing)}.`,
        );
        out(`${gateFive(r).line} Exact: ${exactFive(r) ? 'yes' : 'no'}. ${tolerancesText('t1')}`);
        if (hourly) {
          out(`Report: ${file}`);
          return r.recommended === 'aggregate' ? 0 : 2;
        }
        out(`5-minute source that matches Alpaca: ${r.recommended}. Report: ${file}`);
        if (f.has('apply')) {
          await writeStoreSettings(e.home, { ...e.settings, fiveMinuteSource: r.recommended });
          out(
            r.recommended === 'stored'
              ? "Settings now read 5-minute bars from Alpaca's stored 5Min bars: run backfill-minute --series 5m."
              : 'Settings now build 5-minute bars from the 1-minute bars.',
          );
        }
        return r.recommended === 'aggregate' ? 0 : 2;
      });
    }
    case 'update': {
      const e = await env();
      return withStore(e, async (sql) => {
        const ctx = await runContext(e, sql, true);
        const r = await updateNightly(ctx);
        out(`Store version ${r.version} done.`);
        const o = await updateOptionsNightly(ctx);
        out(`Options: store version ${o.version} ended.`);
        const errors = [...r.errors, ...o.errors];
        for (const x of errors) out(`Failed: ${x}`);
        return errors.length ? EXIT_PART_FAILED : 0;
      });
    }
    case 'nightly': {
      // The LaunchAgent's tick (every 5 minutes): runs the update once a night. It starts the
      // store's Postgres when needed and stops it again afterwards if it started it and no one
      // else is connected; outside the night it starts nothing.
      const e = await env();
      // N949: the night's start the owner set on Patterns › Setup, kept in the companion's folder.
      const nightFrom = await nightStartOf(companionHome());
      const night = nightOf(new Date(), nightFrom);
      if (!night) {
        e.log(`Nightly tick: nothing to do (outside the night (${nightFrom} to 08:00 New York)).`);
        exitLog?.idle();
        return 0;
      }
      // Once the night's work is over, later ticks need not start the store's Postgres to see it.
      if ((await settledNight(logDir(e.home))) === night) {
        exitLog?.idle();
        return 0;
      }
      const { server, started } = await serverFor(e, false);
      const sql = connect(server, STORE_DB);
      try {
        const due = await nightlyDue(sql, new Date(), nightFrom);
        let code = 0;
        if (due.due) {
          e.log(`Nightly tick: running the update (${due.why}).`);
          const r = await updateNightly(await runContext(e, sql, true));
          out(`Store version ${r.version} done.`);
          for (const x of r.errors) e.log(`Failed: ${x}`);
          if (r.errors.length) code = EXIT_PART_FAILED;
        }
        // N992: the options once the prices are finished (or out of tries), on their own tries.
        const options =
          due.due || due.settled ? await nightlyOptionsDue(sql, new Date(), nightFrom) : null;
        if (options?.due) {
          e.log(`Nightly tick: running the options (${options.why}).`);
          const r = await updateOptionsNightly(await runContext(e, sql, true));
          out(`Store version ${r.version} ended.`);
          for (const x of r.errors) e.log(`Failed: ${x}`);
          return r.errors.length ? EXIT_PART_FAILED : code;
        }
        if (!due.due) {
          const behind = await nightlyIndicesDue(sql, new Date(), nightFrom);
          const wait = behind.length ? await indexCopyWait(sql, new Date(), nightFrom) : 0;
          if (wait) {
            // Not settled: the copy runs again once the wait is over.
            e.log(
              `Nightly tick: index histories behind (${behind.join(', ')}), next copy in ${wait} min.`,
            );
            exitLog?.idle();
            return 0;
          }
          if (behind.length) {
            e.log(`Nightly tick: copying the index histories again (${behind.join(', ')} behind).`);
            const r = await mirrorIndices(await runContext(e, sql, true));
            for (const x of r.failed) e.log(`${x.symbol}: not copied (${x.error}).`);
            return r.failed.length ? EXIT_PART_FAILED : 0;
          }
          e.log(
            `Nightly tick: nothing to do (${[due.why, options?.why].filter(Boolean).join('; ')}).`,
          );
          if (due.settled && options?.settled) await markNightSettled(logDir(e.home), night);
          exitLog?.idle();
          return 0;
        }
        return code;
      } finally {
        const busy = started ? await otherSessions(sql).catch(() => 1) : 0;
        await sql.end();
        if (started && busy === 0) await stopInstance(e.inst, e.deps);
        else if (started) e.log(`Left the store's Postgres running (${busy} other sessions).`);
      }
    }
    case 'coverage': {
      const e = await env();
      return withStore(e, async (sql) => {
        if (f.has('gaps')) {
          const gaps = await gapList(sql);
          const symbols = new Set(gaps.map((g) => g.instrumentId)).size;
          out(`${symbols} instruments with gaps, ${gaps.length} missing stretches.`);
          if (!f.has('check')) {
            for (const g of gaps) out(gapLine(g));
            return 0;
          }
          const r = await checkGaps(await vendorFor(e, true), gaps);
          for (const g of r.checked) out(gapLine(g));
          const missed = r.checked.filter((g) => g.vendorHas.length).length;
          out(
            `${missed} stretches missed by the store, ${r.checked.length - missed} missing at Alpaca too ` +
              `(${r.requests} requests).`,
          );
          return missed ? 2 : 0;
        }
        if (f.has('unpriced')) {
          const events = await unpricedEvents(sql);
          out(
            `${events.length} events with no price to compute a factor from, ` +
              `${events.filter((x) => x.affectsBars).length} of them before bars the store holds.`,
          );
          for (const x of events) out(`  ${x.symbol} ${x.day} ${x.event}: ${x.reason}`);
          const served = await servedEvents(sql);
          out(
            `${served.length} events with a factor derived from Alpaca's adjusted bars, not from a price.`,
          );
          for (const x of served)
            out(
              `  ${x.symbol} ${x.day} ${x.event}: ` +
                (x.factor === 1 ? 'Alpaca changed no price for it' : `factor ${x.factor}`),
            );
          return 0;
        }
        if (f.has('send')) {
          const failed = await publishCoverage(await runContext(e, sql, true));
          return failed ? 1 : 0;
        }
        const s = await coverageSummary(sql);
        if (f.has('json')) {
          out(JSON.stringify(s, null, 2));
          return 0;
        }
        out(
          `Store version ${s.storeVersion ?? 'none'}, data through ${s.dataThrough ?? 'n/a'}, schema ${s.schemaVersion}.`,
        );
        out(
          `${s.withBars}/${s.instruments} instruments have daily bars (${s.rows} rows, ${s.firstDay ?? '-'} to ${s.lastDay ?? '-'}).`,
        );
        out(
          `${s.withGaps} have gaps; ${s.readjustmentsLast7Days} re-adjustments in the last 7 days.`,
        );
        if (s.misses.length) {
          out(`Misses (${s.misses.length}):`);
          for (const m of s.misses) out(`  ${m.symbol}: ${m.reason}`);
        }
        return 0;
      });
    }
    case 'tickers': {
      const e = await env();
      const symbols = f
        .str('symbols')
        ?.split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      return withStore(e, async (sql) => {
        if (!f.has('check') && !f.has('split')) {
          const gaps = (await findGaps(sql)).filter(
            (g) => !symbols?.length || symbols.includes(g.symbol),
          );
          out(`${gaps.length} stretches of more than 20 sessions without a trade.`);
          for (const g of gaps) out(tickerLine(g));
          return 0;
        }
        const ctx = await runContext(e, sql, true);
        const r = f.has('split')
          ? await splitReusedTickers(ctx, symbols)
          : {
              ...(await checkTickers(ctx, symbols)),
              version: null,
              splits: [],
              everyStock: null,
              keptFormer: [],
            };
        const of = (v: string) => r.checked.filter((c) => c.verdict === v);
        out(
          `${r.checked.length} stretches of more than 20 sessions without a trade in ` +
            `${new Set(r.checked.map((c) => c.symbol)).size} tickers: ${of('reused').length} another company, ` +
            `${of('same').length} the same company, ${of('undecided').length} undecided ` +
            `(${r.requests} requests).`,
        );
        for (const c of r.checked) for (const line of checkedLines(c)) out(line);
        out(
          `${r.quick.length} tickers that Alpaca says a company left and that traded on without such a stretch (listed only).`,
        );
        for (const q of r.quick)
          out(
            `  ${q.symbol}: ${q.action.kind.replaceAll('_', ' ')}` +
              `${q.action.otherSymbol ? ` (${q.action.otherSymbol})` : ''} on ${q.action.day}, ` +
              `${dayCount(q.tradedAfter)} after it`,
          );
        if (f.has('split')) {
          out(
            r.version === null
              ? 'Nothing to split.'
              : `Store version ${r.version}: ${r.splits.length} tickers split.`,
          );
          for (const s of r.splits)
            out(
              `  ${s.symbol}: instrument ${s.former} holds the company before ${s.first} ` +
                `(${s.dailyBars} daily bars, ${s.actions} actions), instrument ${s.holder} the one since`,
            );
        }
        return everyStockStops(r.everyStock) || r.keptFormer.length ? 2 : 0;
      });
    }
    case 'compare-runs': {
      // No store and no request: two files in, a verdict out (N884).
      const files = rest.filter((x) => !x.startsWith('--'));
      if (files.length !== 2) throw new Error('compare-runs takes two files: A.json B.json');
      const side = async (file: string) =>
        pairSideFrom(JSON.parse(await readFile(resolve(file), 'utf8')) as BacktestRecord);
      const r = compareBacktestPair(await side(files[0] as string), await side(files[1] as string));
      out(tolerancesText('t2'));
      out(r.line);
      return r.passed ? 0 : 1;
    }
    case 'status': {
      // Reports; starts nothing.
      const e = await env();
      const st = await instanceState(e.inst, e.deps);
      out(
        `Instance: ${e.inst.dataDir} (${st.initialised ? (st.ours ? 'created' : "NOT the store's") : 'not created: run init'}), 127.0.0.1:${e.inst.port}, ${st.running ? 'running' : 'stopped'}.`,
      );
      if (st.initialised) {
        out(
          `Time Machine: ${await exclusionState(e.inst, e.deps)}. Server log: ${join(e.inst.dataDir, SERVER_LOG)}.`,
        );
      }
      out(
        `Keychain item "${PG_PASSWORD_SERVICE}": ${(await hasStorePgPassword(e.deps.security, e.deps.platform)) ? 'present' : 'missing'}.`,
      );
      if (st.running) {
        const sql = connect(await instanceServer(e.inst, e.deps), STORE_DB);
        try {
          const v = await currentStoreVersion(sql);
          out(
            `Schema ${await schemaVersion(sql)}; store version ${v?.version ?? 'none'}, data through ${v?.dataThrough ?? 'n/a'}.`,
          );
          const [x] = await sql<
            {
              m1: string | null;
              m5: string | null;
              o1: string | null;
              o30: string | null;
              ch: Date | null;
            }[]
          >`SELECT (SELECT max(through)::text FROM store.intraday_progress WHERE series = 'bar_1m') AS m1,
                   (SELECT max(through)::text FROM store.intraday_progress WHERE series = 'bar_5m') AS m5,
                   (SELECT max(through)::text FROM store.option_progress WHERE series = 'option_1d') AS o1,
                   (SELECT max(through)::text FROM store.option_progress WHERE series = 'option_open30') AS o30,
                   (SELECT last_pull_at FROM store.mirror_state WHERE dataset = 'option_chains') AS ch`;
          out(
            `1-minute through ${x?.m1 ?? 'not backfilled'}; Alpaca 5Min through ${x?.m5 ?? 'not stored'} ` +
              `(5-minute bars read from: ${e.settings.fiveMinuteSource}); option bars through ${x?.o1 ?? 'not backfilled'} ` +
              `(opening 30-minute: ${x?.o30 ?? 'none'}); chain mirror last pulled ${x?.ch?.toISOString() ?? 'never'}.`,
          );
        } catch {
          out(`Database ${STORE_DB}: not migrated yet (run migrate).`);
        } finally {
          await sql.end();
        }
      }
      out(
        `Cap ${e.settings.requestsPerMinute} requests a minute; prices rounded to ${e.settings.priceDecimals ?? 'full precision'}.`,
      );
      const folders = exportFolders(e.settings);
      out(`Export folders: ${folders.join(', ') || 'none yet'}.`);
      return 0;
    }
    case 'compare': {
      const e = await env();
      if (f.has('wide'))
        return withStore(e, (sql) =>
          compareWide(e, sql, {
            offline: f.has('offline') || f.has('refit'),
            refit: f.has('refit'),
          }),
        );
      if (f.has('companies'))
        return withStore(e, (sql) => {
          const dir = f.str('export');
          if (dir === undefined)
            throw new Error('compare --companies needs --export DIR; compare --index-days checks');
          const from = date(f.str('from'), 'from') ?? MEMBERS_FROM;
          return exportCompanies(e, sql, resolve(dir), from);
        });
      if (f.has('index-days'))
        return withStore(e, async (sql) => {
          const by = f.str('by') ?? 'app';
          if (by !== 'app' && by !== 'code') throw new Error('--by is app or code');
          const now = new Date();
          const r = await indexDays(sql, await vendorFor(e, true), {
            from: date(f.str('from'), 'from') ?? MEMBERS_FROM,
            to: date(f.str('to'), 'to') ?? lastFinalDay(now),
            by,
          });
          for (const l of indexDaysText(r)) out(l);
          const file = join(
            logDir(e.home),
            `index-days-${by}-${now.toISOString().replace(/[:.]/g, '')}.csv`,
          );
          await writeFile(file, indexDaysCsv(r), { mode: 0o600 });
          out(`${r.requests} requests. Every range: ${file}`);
          return indexDaysClean(r) ? 0 : 2;
        });
      if (f.has('minute-days'))
        return withStore(e, async (sql) => {
          const now = new Date();
          const symbols = list(f.str('symbols'));
          const r = await minuteDays(sql, {
            from: date(f.str('from'), 'from') ?? MEMBERS_FROM,
            to: date(f.str('to'), 'to') ?? lastFinalDay(now),
            symbols,
          });
          for (const l of minuteDaysText(r, symbols !== undefined)) out(l);
          const file = join(
            logDir(e.home),
            `minute-days-${now.toISOString().replace(/[:.]/g, '')}.csv`,
          );
          await writeFile(file, minuteDaysCsv(r), { mode: 0o600 });
          out(`Every stock: ${file}`);
          return 0;
        });
      if (f.has('false-prices'))
        return withStore(e, async (sql) => {
          const now = new Date();
          const from = date(f.str('from'), 'from') ?? MEMBERS_FROM;
          const to = date(f.str('to'), 'to') ?? lastFinalDay(now);
          const found = await falsePrices(sql, { from, to, symbols: list(f.str('symbols')) });
          for (const l of falsePricesText(found, { from, to })) out(l);
          const stamp = now.toISOString().replace(/[:.]/g, '');
          const file = join(logDir(e.home), `false-prices-${stamp}.csv`);
          await writeFile(file, falsePricesCsv(found), { mode: 0o600 });
          out(`Every one: ${file}`);
          return 0;
        });
      if (f.has('jumps'))
        return withStore(e, async (sql) => {
          const now = new Date();
          const from = date(f.str('from'), 'from') ?? MEMBERS_FROM;
          const to = date(f.str('to'), 'to') ?? lastFinalDay(now);
          const found = await jumps(sql, { from, to, symbols: list(f.str('symbols')) });
          for (const l of jumpsText(found, from, to)) out(l);
          const file = join(logDir(e.home), `jumps-${now.toISOString().replace(/[:.]/g, '')}.csv`);
          await writeFile(file, jumpsCsv(found), { mode: 0o600 });
          out(`Every jump: ${file}`);
          return 0;
        });
      if (f.has('explain'))
        return withStore(e, (sql) =>
          compareExplain(e, sql, {
            symbols: list(f.str('symbols')),
            from: date(f.str('from'), 'from'),
            to: date(f.str('to'), 'to'),
            tickerOn: f.str('ticker-on') === '-' ? '-' : date(f.str('ticker-on'), 'ticker-on'),
          }),
        );
      const symbols =
        f
          .str('symbols')
          ?.split(',')
          .map((s) => s.trim().toUpperCase())
          .filter(Boolean) ?? COMPARE_SAMPLE;
      const interval = f.str('interval') ?? '1d';
      if (interval !== '1d' && interval !== '1h' && interval !== '5m')
        throw new Error('--interval is 1d, 1h or 5m');
      return withStore(e, async (sql) => {
        const vendor = await vendorFor(e, true);
        const now = new Date();
        const report = await runCompare(
          sql,
          vendor,
          vendor.appClient,
          {
            symbols,
            from: date(f.str('from'), 'from') ?? '2019-01-02',
            to: date(f.str('to'), 'to') ?? lastFinalDay(now),
            asOf: feedDay(now),
            rounding: {
              priceDecimals: e.settings.priceDecimals,
              roundVolume: e.settings.roundVolume,
            },
            now: () => now,
            interval,
            fiveMinute: e.settings.fiveMinuteSource,
          },
          e.log,
        );
        const file = join(logDir(e.home), `compare-${now.toISOString().replace(/[:.]/g, '')}.json`);
        await writeFile(file, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
        const identical = report.series.filter((s) => s.differing === 0 && s.sameVersion).length;
        if (interval === '1d')
          out(`Rounding that matches Alpaca best: ${report.recommended ?? 'none'}.`);
        out(
          `End to end: ${identical}/${report.series.length} series identical (bars and data version).`,
        );
        // N884: the end-to-end check passes on T1; a data version that differs is information only.
        const failedSeries = report.series.some((s) => s.beyond < 0);
        const gate = priceGate(
          report.series.reduce((a, s) => a + Math.max(s.bars.vendor, s.bars.store), 0),
          new Map(
            report.series
              .filter((s) => s.beyond > 0)
              .map((s) => [`${s.symbol} ${s.adjustment}`, s.beyond]),
          ),
        );
        out(`${gate.line} Exact: ${identical === report.series.length ? 'yes' : 'no'}.`);
        out(`Report: ${file}`);
        if (f.has('apply') && report.recommended) {
          const c = ROUNDING_CANDIDATES.find((x) => x.label === report.recommended);
          if (c) {
            await writeStoreSettings(e.home, {
              ...e.settings,
              priceDecimals: c.rounding.priceDecimals,
              roundVolume: c.rounding.roundVolume,
            });
            out(`Settings now round prices to ${c.rounding.priceDecimals ?? 'full precision'}.`);
          }
        }
        return gate.passed && !failedSeries ? 0 : 2;
      });
    }
    case 'sources': {
      const e = await env();
      if (f.has('apply'))
        return withStore(e, async (sql) => {
          const r = await applySources(await runContext(e, sql, true), list(f.str('symbols')));
          out(`Store version ${r.version}: ${r.companies.length} companies.`);
          for (const c of r.companies)
            out(
              `  ${c.symbol}: instrument ${c.instrumentId}` +
                (c.moved ? `; ${c.moved.dailyBars} daily bars moved to ${c.moved.symbol}` : ''),
            );
          return everyStockStops(r.everyStock) || r.keptFormer.length ? 2 : 0;
        });
      const now = new Date();
      const vendor = await vendorFor(e, true);
      const tickers = list(f.str('tickers'));
      if (tickers) {
        const from = must(date(f.str('from'), 'from'), '--from');
        const to = must(date(f.str('to'), 'to'), '--to');
        const on = date(f.str('ticker-on'), 'ticker-on');
        for (const l of await tickerBars(vendor, tickers, from, to, on)) out(l);
        return 0;
      }
      const copy = f.str('copy');
      if (copy === undefined) {
        const only = list(f.str('symbols'));
        for (const s of PRICE_SOURCES.filter((x) => !only || only.includes(x.symbol)))
          for (const l of await sourceBars(vendor, s, lastFinalDay(now))) out(l);
        return 0;
      }
      return withStore(e, async (sql) => {
        const c = await copyMembers(
          sql,
          vendor,
          {
            dir: resolve(copy),
            from: '2016-01-01',
            to: date(f.str('to'), 'to') ?? lastFinalDay(now),
            rounding: {
              priceDecimals: e.settings.priceDecimals,
              roundVolume: e.settings.roundVolume,
            },
            now: () => now,
            also: list(f.str('also')) ?? ['SPY'],
            correctedFromStore: f.has('from-store'),
            fiveMinute: {
              symbols: list(f.str('five-minute')) ?? [],
              source: e.settings.fiveMinuteSource,
            },
          },
          out,
        );
        out(`Copied from store version ${c.storeVersion ?? 'none'} to ${resolve(copy)}.`);
        out(
          `Corrected bars from ${f.has('from-store') ? 'the store' : 'Alpaca'}: ${c.fetched.join(', ')}`,
        );
        out(`Without a bar in the store: ${c.empty.store.join(', ') || 'none'}`);
        out(`Without a corrected bar: ${c.empty.corrected.join(', ') || 'none'}`);
        return 0;
      });
    }
    case 'drill': {
      const e = await env();
      const vendor = f.str('vendor') ?? 'alpaca';
      const live = f.has('live');
      const wipeInstance = f.has('wipe-instance');
      if (wipeInstance && !live) throw new Error('--wipe-instance goes with --live only.');
      const folders = exportFolders(e.settings);
      if (live) {
        out(
          `LIVE deletion: every ${vendor} row in ${STORE_DB}, and the compare reports in ${logDir(e.home)}.`,
        );
        out(
          folders.length
            ? 'Store exports wiped in these export folders:'
            : 'No export folder is set (no store exports to wipe).',
        );
        for (const dir of folders) {
          const files = await exportFilesIn(dir);
          out(
            `  ${dir} (${files.length} store exports${files.length ? `: ${files.join(', ')}` : ''})`,
          );
        }
        if (wipeInstance) {
          out(
            `Then the WHOLE store instance: ${e.inst.dataDir} (every database, its WAL in pg_wal, the server log). Only init makes it again.`,
          );
        }
        const typed = await ask(`Type the vendor's name (${vendor}) to delete for real: `);
        if (typed !== vendor) {
          out('Not deleted.');
          return 1;
        }
      }
      const { server } = await serverFor(e);
      const r = await runDrill(
        server,
        {
          database: STORE_DB,
          vendor,
          live,
          exportDirs: folders,
          // Recorded option quotes and downloaded option minutes are Alpaca's (N927).
          ...(vendor === ALPACA_VENDOR ? { vendorDirs: optionFileDirs(e.settings) } : {}),
          logDir: logDir(e.home),
          keepCopy: f.has('keep-copy'),
        },
        e.log,
      );
      out(
        `${r.live ? 'Deleted' : 'Drill on copy'} ${r.database}: ${vendor} rows removed (${r.batchesRemoved} batches).`,
      );
      for (const t of r.tables)
        out(
          `  ${t.table} [${t.class}]: ${t.before} rows, ${t.vendorBefore} ${vendor} → ${t.after} left`,
        );
      const left = r.remaining.filter((x) => x.vendor === vendor || x.origin === vendor);
      out(
        left.length
          ? `STILL HELD from ${vendor}: ${JSON.stringify(left)}`
          : `Nothing from ${vendor} is left.`,
      );
      out(
        `What remains: ${r.remaining.map((x) => `${x.table}/${x.vendor}${x.origin ? ` (origin ${x.origin})` : ''}=${x.rows}`).join(', ') || 'nothing'}.`,
      );
      if (!r.exportFolders.length) out('No export folder is set (export <folder> sets it).');
      for (const x of r.exportFolders)
        out(
          `Export folder ${r.live ? 'wiped' : 'a live deletion wipes'}: ${x.dir} (${x.files.length} store exports${x.files.length ? `: ${x.files.join(', ')}` : ''}).`,
        );
      if (r.reportFiles.length)
        out(
          `compare reports (they quote vendor prices) ${r.live ? 'wiped' : 'a live deletion wipes'}: ${r.reportFiles.join(', ')}`,
        );
      if (!r.live) {
        out(r.copyDropped ? 'The copy was dropped.' : `The copy ${r.database} was kept.`);
        out(
          `drill --live --wipe-instance would also remove the whole instance: ${e.inst.dataDir} (WAL included).`,
        );
      }
      if (wipeInstance) {
        const w = await destroyInstance(e.inst, e.deps);
        out(
          `Wiped the store's instance: ${w.dataDir} (${(w.bytes / 1e6).toFixed(1)} MB, WAL included). The Keychain item ${PG_PASSWORD_SERVICE} is left; init makes a new instance.`,
        );
      }
      return left.length ? 2 : 0;
    }
    case 'export': {
      const e = await env();
      const folder = f.positional[0] ?? e.settings.exportDir;
      if (!folder) throw new Error('Name the export folder: export <folder>');
      const format = f.str('format') ?? 'dump';
      const pgDump = f.str('pg-dump');
      if (format !== 'copy' && format !== 'dump') throw new Error('--format is dump or copy');
      const r =
        format === 'copy'
          ? await withStore(e, (sql) => exportCopy(sql, folder))
          : await exportDump(
              (await serverFor(e)).server,
              STORE_DB,
              folder,
              pgDump ? { pgDump } : {},
            );
      const dir = resolve(folder);
      await writeStoreSettings(e.home, {
        ...e.settings,
        exportDir: dir,
        exportDirs: [...new Set([...e.settings.exportDirs, dir])],
      });
      out(
        `Exported ${STORE_DB} (${r.format}, ${(r.bytes / 1e6).toFixed(1)} MB) to ${r.path}. The drill names this folder.`,
      );
      return 0;
    }
    case 'import-copy': {
      const e = await env();
      const folder = f.positional[0];
      const database = f.str('database');
      if (!folder || !database) throw new Error('import-copy <folder> --database <new_db>');
      assertDbName(database);
      if (database === STORE_DB) throw new Error(`Restore into a new database, not ${STORE_DB}.`);
      const { server } = await serverFor(e);
      await ensureDatabase(server, database);
      const sql = connect(server, database);
      try {
        await migrate(sql);
        const r = await importCopy(sql, folder);
        out(`Restored ${r.reduce((a, t) => a + t.rows, 0)} rows into ${database}.`);
      } finally {
        await sql.end();
      }
      return 0;
    }
    default:
      out(
        'Commands: init, start, stop, status, migrate, check-key, backfill-daily, backfill-minute, backfill-options, download-option-minutes, load-option-files, nightly-options, record-quotes, mirror-chains, plan, update, nightly, coverage, compare, compare-1h, compare-5m, drill, export, import-copy',
      );
      return command ? 1 : 0;
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    // Messages are written for people and never hold a secret.
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  },
);
