#!/usr/bin/env -S npx tsx
import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { nyDate } from '@tm/domain';
import { createAlpacaVendor } from './alpaca';
import { CloudClient } from './cloud';
import { COMPARE_SAMPLE, ROUNDING_CANDIDATES, runCompare } from './compare';
import {
  companionHome,
  logDir,
  readCompanionSettings,
  readStoreSettings,
  STORE_DB,
  storeHome,
  writeStoreSettings,
  type StoreSettings,
} from './config';
import { coverageSummary } from './coverage';
import {
  assertDbName,
  companionServer,
  connect,
  currentStoreVersion,
  ensureDatabase,
  migrate,
  schemaVersion,
  type ServerAddress,
  type Sql,
} from './db';
import { runDrill } from './drill';
import { cloudSyncedReason, exportCopy, exportDump, importCopy } from './export';
import { readAlpacaKey } from './keychain';
import { makeLog } from './log';
import { TokenBucket, realClock } from './rate-limit';
import {
  backfillDaily,
  gitCommit,
  lastFinalDay,
  nightlyDue,
  updateNightly,
  type RunContext,
} from './run';
import { WindowGuard } from './windows';
import { must } from './util';

/**
 * The market store's command line (ADR 0223, P1). Run from the store's own
 * checkout: `pnpm --filter @tm/market-store cli <command>`.
 *
 *   migrate [--tablespace-dir <folder>]  creates the market_store database (optionally in its
 *                                  own folder, outside Time Machine) and its tables
 *   check-key                      one tiny Alpaca request: does SIP data come back?
 *   backfill-daily [--from D] [--to D] [--symbols A,B] [--with-app-stocks]
 *   update [--with-app-stocks]     the nightly incremental (bars, auctions, actions, factors)
 *   nightly                        the LaunchAgent's tick: runs `update` once a night from 22:00 New York
 *   coverage [--json]              coverage summary (and misses)
 *   status                         store version, data-through date, schema
 *   compare [--symbols A,B] [--from D] [--to D] [--apply]
 *                                  Alpaca's adjusted bars against the store's computed ones
 *   drill [--vendor alpaca] [--keep-copy]          deletion drill on a copy of the store
 *   drill --live --vendor alpaca                   real deletion (asks for the vendor typed back)
 *   export <folder> [--format dump|copy] [--pg-dump <path>]
 *   import-copy <folder> --database <new_db>       restore a copy export into a new database
 *
 * Nothing it prints holds the key, the pairing token or the database password.
 */

const out = (line: string) => process.stdout.write(`${line}\n`);
const APP_DIR = dirname(dirname(fileURLToPath(import.meta.url)));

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
  server: ServerAddress;
  apiBase: string;
  token: string;
  log: (line: string) => void;
}

async function env(): Promise<Env> {
  const home = storeHome();
  const companion = await readCompanionSettings(companionHome());
  return {
    home,
    settings: await readStoreSettings(home),
    server: companionServer(companion),
    apiBase: companion.apiBase,
    token: companion.token,
    log: makeLog(home),
  };
}

async function withStore<T>(e: Env, fn: (sql: Sql) => Promise<T>): Promise<T> {
  const sql = connect(e.server, STORE_DB);
  try {
    return await fn(sql);
  } finally {
    await sql.end();
  }
}

async function vendorFor(e: Env, guarded: boolean) {
  const credentials = await readAlpacaKey();
  const bucket = new TokenBucket(e.settings.requestsPerMinute, e.settings.burst);
  const guard = new WindowGuard(realClock, e.log, guarded);
  return createAlpacaVendor({ credentials, bucket, guard, clock: realClock, log: e.log });
}

async function runContext(e: Env, sql: Sql, withUniverse: boolean): Promise<RunContext> {
  return {
    sql,
    vendor: await vendorFor(e, true),
    universe: withUniverse ? new CloudClient(e.apiBase, e.token) : null,
    now: () => new Date(),
    log: e.log,
    scopeFrom: e.settings.scopeFrom,
    commit: await gitCommit(APP_DIR),
  };
}

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const f = flags(rest);
  switch (command) {
    case 'migrate': {
      const e = await env();
      const tablespaceDir = f.str('tablespace-dir');
      if (tablespaceDir) {
        const reason = cloudSyncedReason(tablespaceDir);
        if (reason) throw new Error(`The store's files never go to ${reason}: ${tablespaceDir}`);
      }
      const created = await ensureDatabase(
        e.server,
        STORE_DB,
        tablespaceDir ? { tablespaceDir } : {},
      );
      const applied = await withStore(e, migrate);
      out(
        `${created ? 'Created' : 'Found'} database ${STORE_DB}; migrations applied: ${applied.join(', ') || 'none (up to date)'}.`,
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
        const ctx = await runContext(e, sql, !symbols?.length);
        const from = date(f.str('from'), 'from');
        const to = date(f.str('to'), 'to');
        const r = await backfillDaily(ctx, {
          ...(from ? { from } : {}),
          ...(to ? { to } : {}),
          ...(symbols?.length ? { symbols } : {}),
          withAppStocks: f.has('with-app-stocks'),
        });
        out(`Store version ${r.version} done.`);
        return 0;
      });
    }
    case 'update': {
      const e = await env();
      return withStore(e, async (sql) => {
        const ctx = await runContext(e, sql, true);
        const r = await updateNightly(ctx, { withAppStocks: f.has('with-app-stocks') });
        out(`Store version ${r.version} done.`);
        return 0;
      });
    }
    case 'nightly': {
      // The LaunchAgent's tick (every 30 minutes): runs the update once a night.
      const e = await env();
      return withStore(e, async (sql) => {
        const due = await nightlyDue(sql, new Date());
        if (!due.due) {
          e.log(`Nightly tick: nothing to do (${due.why}).`);
          return 0;
        }
        e.log(`Nightly tick: running the update (${due.why}).`);
        const ctx = await runContext(e, sql, true);
        const r = await updateNightly(ctx);
        out(`Store version ${r.version} done.`);
        return 0;
      });
    }
    case 'coverage': {
      const e = await env();
      return withStore(e, async (sql) => {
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
    case 'status': {
      const e = await env();
      return withStore(e, async (sql) => {
        const v = await currentStoreVersion(sql);
        out(
          `Schema ${await schemaVersion(sql)}; store version ${v?.version ?? 'none'}, data through ${v?.dataThrough ?? 'n/a'}.`,
        );
        out(
          `Cap ${e.settings.requestsPerMinute} requests a minute; prices rounded to ${e.settings.priceDecimals ?? 'full precision'}.`,
        );
        return 0;
      });
    }
    case 'compare': {
      const e = await env();
      const symbols =
        f
          .str('symbols')
          ?.split(',')
          .map((s) => s.trim().toUpperCase())
          .filter(Boolean) ?? COMPARE_SAMPLE;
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
            asOf: nyDate(now),
            rounding: {
              priceDecimals: e.settings.priceDecimals,
              roundVolume: e.settings.roundVolume,
            },
            now: () => now,
          },
          e.log,
        );
        const file = join(logDir(e.home), `compare-${now.toISOString().replace(/[:.]/g, '')}.json`);
        await writeFile(file, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
        const identical = report.series.filter((s) => s.differing === 0 && s.sameVersion).length;
        out(`Rounding that matches Alpaca best: ${report.recommended ?? 'none'}.`);
        out(
          `End to end: ${identical}/${report.series.length} series identical (bars and data version).`,
        );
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
        return identical === report.series.length ? 0 : 2;
      });
    }
    case 'drill': {
      const e = await env();
      const vendor = f.str('vendor') ?? 'alpaca';
      const live = f.has('live');
      if (live) {
        out(
          `LIVE deletion: every ${vendor} row in ${STORE_DB} and every store export in ${e.settings.exportDir ?? '(no export folder set)'}, and the compare reports.`,
        );
        const typed = await ask(`Type the vendor's name (${vendor}) to delete for real: `);
        if (typed !== vendor) {
          out('Not deleted.');
          return 1;
        }
      }
      const r = await runDrill(
        e.server,
        {
          database: STORE_DB,
          vendor,
          live,
          exportDir: e.settings.exportDir ?? null,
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
      const left = r.remaining.filter((x) => x.vendor === vendor);
      out(
        left.length
          ? `STILL HELD from ${vendor}: ${JSON.stringify(left)}`
          : `Nothing from ${vendor} is left.`,
      );
      out(
        `What remains: ${r.remaining.map((x) => `${x.table}/${x.vendor}=${x.rows}`).join(', ') || 'nothing'}.`,
      );
      out(
        r.exportDir
          ? `Export folder ${r.live ? 'wiped' : 'a live deletion wipes'}: ${r.exportDir} (${r.exportFiles.length} store exports${r.exportFiles.length ? `: ${r.exportFiles.join(', ')}` : ''}).`
          : 'No export folder is set (export <folder> sets it).',
      );
      if (r.reportFiles.length)
        out(
          `compare reports (they quote vendor prices) ${r.live ? 'wiped' : 'a live deletion wipes'}: ${r.reportFiles.join(', ')}`,
        );
      if (!r.live)
        out(r.copyDropped ? 'The copy was dropped.' : `The copy ${r.database} was kept.`);
      return left.length ? 2 : 0;
    }
    case 'export': {
      const e = await env();
      const folder = f.positional[0] ?? e.settings.exportDir;
      if (!folder) throw new Error('Name the export folder: export <folder>');
      const format = f.str('format') ?? 'dump';
      const pgDump = f.str('pg-dump');
      const r =
        format === 'copy'
          ? await withStore(e, (sql) => exportCopy(sql, folder))
          : format === 'dump'
            ? await exportDump(e.server, STORE_DB, folder, pgDump ? { pgDump } : {})
            : null;
      if (!r) throw new Error('--format is dump or copy');
      if (e.settings.exportDir !== folder)
        await writeStoreSettings(e.home, { ...e.settings, exportDir: folder });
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
      await ensureDatabase(e.server, database, { storeSpaceIfAny: true });
      const sql = connect(e.server, database);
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
        'Commands: migrate, check-key, backfill-daily, update, nightly, coverage, status, compare, drill, export, import-copy',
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
