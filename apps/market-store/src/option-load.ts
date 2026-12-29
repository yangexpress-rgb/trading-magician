import type { Dirent } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { parseOccSymbol } from '@tm/domain';
import { closeBatch, openBatch, type Batch, type Sql } from './db';
import type { QuoteSnapshotFile } from './option-quotes';
import { insertParts } from './util';
import type { VendorOptionBar } from './vendor';

/**
 * Loads the option files (N927) into the store: the 1-minute bars the download wrote
 * (`option-minutes/<underlying>/<expiry>/<n>.json.gz`) into `store.option_bar_1m_raw`, and the
 * recorded quotes (`option-quotes/<date>/<HHMM>.json.gz`) into `store.option_quote_raw`. Each file
 * is one batch with the vendor's tag and its fetch time; a file in `store.option_file_load` is not
 * loaded again. A contract the store has not listed yet (a new listing, an underlying outside the
 * store's list) is added from its OCC symbol. The files stay where they are.
 */

const INSERT_ROWS = 2_000;

export type OptionFileKind = 'option_1m' | 'option_quote';

/** Every `.json.gz` under `dir`, as paths relative to it, sorted; trial snapshots left out. */
export async function optionFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(at: string) {
    let names: Dirent[];
    try {
      names = await readdir(at, { withFileTypes: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw e;
    }
    for (const d of names) {
      const path = join(at, d.name);
      if (d.isDirectory()) {
        if (d.name !== 'trial') await walk(path);
      } else if (d.name.endsWith('.json.gz')) out.push(relative(dir, path));
    }
  }
  await walk(dir);
  return out.sort();
}

async function loaded(sql: Sql, kind: OptionFileKind): Promise<Set<string>> {
  const rows = await sql<{ path: string }[]>`
    SELECT path FROM store.option_file_load WHERE kind = ${kind}`;
  return new Set(rows.map((r) => r.path));
}

/** How many option files under `dir` are not loaded yet (N940: no store version for none). */
export async function unloadedOptionFiles(
  sql: Sql,
  kind: OptionFileKind,
  dir: string,
): Promise<number> {
  const done = await loaded(sql, kind);
  return (await optionFiles(dir)).filter((f) => !done.has(f)).length;
}

/** Contract ids by symbol, adding the ones the store lacks (from their OCC symbols). */
async function contractIds(
  sql: Sql,
  batch: Batch,
  symbols: readonly string[],
  underlyingOf: (symbol: string) => string,
): Promise<Map<string, number>> {
  const ids = new Map<string, number>();
  if (!symbols.length) return ids;
  const known = await sql<{ id: string; symbol: string }[]>`
    SELECT contract_id AS id, symbol FROM store.option_contract
     WHERE vendor = ${batch.vendor} AND symbol IN ${sql(symbols as string[])}`;
  for (const r of known) ids.set(r.symbol, Number(r.id));
  const missing = symbols.filter((s) => !ids.has(s));
  const rows = [];
  for (const symbol of missing) {
    const occ = parseOccSymbol(symbol);
    if (!occ) continue;
    rows.push({
      symbol,
      underlying_symbol: underlyingOf(symbol),
      root_symbol: occ.root,
      expiry: occ.expiry,
      option_right: occ.right,
      strike: String(occ.strike),
      status: null,
      payload: sql.json({ addedFrom: 'option files (N927)' }),
      vendor: batch.vendor,
      feed: batch.feed,
      fetched_at: batch.fetchedAt,
      batch_id: batch.batchId,
    });
  }
  for (const part of insertParts(rows, INSERT_ROWS)) {
    const r = await sql<{ id: string; symbol: string }[]>`
      INSERT INTO store.option_contract ${sql(part)}
      ON CONFLICT (vendor, symbol) DO UPDATE SET symbol = excluded.symbol
      RETURNING contract_id AS id, symbol`;
    for (const x of r) ids.set(x.symbol, Number(x.id));
  }
  return ids;
}

const num = (n: number | null | undefined) =>
  n === undefined || n === null || !Number.isFinite(n) ? null : String(n);

/** One value in COPY's text format (pure). */
export function copyValue(v: unknown): string {
  if (v === null || v === undefined) return '\\N';
  const t = v instanceof Date ? v.toISOString() : String(v);
  return t.replace(/\\/g, '\\\\').replace(/\t/g, '\\t').replace(/\n/g, '\\n').replace(/\r/g, '\\r');
}

/** Rows through COPY (hundreds of millions of minute bars: INSERTs would take hours). */
async function copyRows(
  sql: Sql,
  table: string,
  columns: readonly string[],
  rows: readonly Record<string, unknown>[],
): Promise<number> {
  if (!rows.length) return 0;
  const writable = await sql.unsafe(`COPY ${table} (${columns.join(', ')}) FROM STDIN`).writable();
  const lines: string[] = [];
  const flush = () =>
    new Promise<void>((resolve, reject) =>
      writable.write(lines.splice(0).join(''), (e) => (e ? reject(e) : resolve())),
    );
  for (const r of rows) {
    lines.push(`${columns.map((c) => copyValue(r[c])).join('\t')}\n`);
    if (lines.length >= 5_000) await flush();
  }
  if (lines.length) await flush();
  await new Promise<void>((resolve, reject) => {
    writable.on('error', reject);
    writable.end(resolve);
  });
  return rows.length;
}

interface MinuteFile {
  format: 'tm-option-minutes/1';
  vendor: string;
  feed: string;
  fetchedAt: string;
  requests: number;
  batch: { underlying: string; expiry: string };
  bars: Record<string, VendorOptionBar[]>;
}

/** The rows of one minute file (pure, without ids). */
export function minuteRows(file: MinuteFile): { symbol: string; row: Record<string, unknown> }[] {
  const out: { symbol: string; row: Record<string, unknown> }[] = [];
  for (const [symbol, list] of Object.entries(file.bars))
    for (const b of list)
      out.push({
        symbol,
        row: {
          ts: b.t,
          o: num(b.o),
          h: num(b.h),
          l: num(b.l),
          c: num(b.c),
          v: num(b.v),
          n: num(b.n),
          vw: num(b.vw),
        },
      });
  return out;
}

/** The rows of one quote file (pure, without ids): contracts with neither quote nor trade left out. */
export function quoteRows(file: QuoteSnapshotFile): {
  symbol: string;
  underlying: string;
  row: Record<string, unknown>;
}[] {
  const out: { symbol: string; underlying: string; row: Record<string, unknown> }[] = [];
  for (const u of file.underlyings)
    for (const c of u.contracts) {
      if (!c.quote && !c.trade) continue;
      out.push({
        symbol: c.symbol,
        underlying: u.underlying,
        row: {
          slot: file.slot,
          underlying_price: num(u.price?.p),
          bid: num(c.quote?.bp),
          bid_size: num(c.quote?.bs),
          bid_exchange: c.quote?.bx ?? null,
          ask: num(c.quote?.ap),
          ask_size: num(c.quote?.as),
          ask_exchange: c.quote?.ax ?? null,
          quote_at: c.quote?.t ?? null,
          trade_price: num(c.trade?.p),
          trade_size: num(c.trade?.s),
          trade_at: c.trade?.t ?? null,
          iv: num(c.iv),
          delta: num(c.greeks?.delta),
          gamma: num(c.greeks?.gamma),
          theta: num(c.greeks?.theta),
          vega: num(c.greeks?.vega),
        },
      });
    }
  return out;
}

export interface LoadCounts {
  files: number;
  skipped: number;
  rows: number;
  contractsAdded: number;
}

/**
 * Loads one folder's files of a kind. `version` is the store version the batches belong to.
 * `stopAt` ends the load between files (it resumes from the ledger).
 */
export async function loadOptionFiles(
  sql: Sql,
  kind: OptionFileKind,
  dir: string,
  version: number,
  options: { stopAt?: number; now?: () => number } = {},
  log: (line: string) => void = () => {},
): Promise<LoadCounts> {
  const now = options.now ?? Date.now;
  const done = await loaded(sql, kind);
  const files = (await optionFiles(dir)).filter((f) => !done.has(f));
  const total: LoadCounts = { files: 0, skipped: done.size, rows: 0, contractsAdded: 0 };
  log(`${kind}: ${files.length} files to load (${done.size} loaded before).`);
  for (const [i, path] of files.entries()) {
    if (options.stopAt !== undefined && now() >= options.stopAt) {
      log(`${kind}: stopping at the set time after ${total.files} files; run again to resume.`);
      break;
    }
    const body = JSON.parse(gunzipSync(await readFile(join(dir, path))).toString()) as
      MinuteFile | QuoteSnapshotFile;
    const isMinute = kind === 'option_1m';
    if (body.format !== (isMinute ? 'tm-option-minutes/1' : 'tm-option-quotes/1'))
      throw new Error(`${path} is not a ${kind} file`);
    const fetchedAt = isMinute
      ? (body as MinuteFile).fetchedAt
      : (body as QuoteSnapshotFile).startedAt;
    const batch = await openBatch(sql, {
      version,
      vendor: body.vendor,
      feed: body.feed,
      endpoint: isMinute
        ? '/v1beta1/options/bars?timeframe=1Min (download file)'
        : '/v1beta1/options/snapshots (recorded file)',
      request: { file: path },
    });
    // Rows carry the fetch time of the file, not of the load.
    batch.fetchedAt = new Date(fetchedAt);
    try {
      const raw = isMinute
        ? minuteRows(body as MinuteFile).map((x) => ({
            ...x,
            underlying: (body as MinuteFile).batch.underlying,
          }))
        : quoteRows(body as QuoteSnapshotFile);
      const symbols = [...new Set(raw.map((x) => x.symbol))];
      const underlyings = new Map(raw.map((x) => [x.symbol, x.underlying]));
      const before = await sql<{ n: string }[]>`SELECT count(*) AS n FROM store.option_contract`;
      const ids = await contractIds(sql, batch, symbols, (s) => underlyings.get(s) ?? '');
      const after = await sql<{ n: string }[]>`SELECT count(*) AS n FROM store.option_contract`;
      total.contractsAdded += Number(after[0]?.n ?? 0) - Number(before[0]?.n ?? 0);
      const rows: Record<string, unknown>[] = [];
      for (const x of raw) {
        const id = ids.get(x.symbol);
        if (id === undefined) continue;
        rows.push({
          contract_id: id,
          ...x.row,
          vendor: batch.vendor,
          feed: batch.feed,
          fetched_at: batch.fetchedAt,
          batch_id: batch.batchId,
        });
      }
      // The rows and the ledger line together: a load stopped half way leaves no rows of the file.
      const n = await sql.begin(async (tx) => {
        const count = await copyRows(
          tx as unknown as Sql,
          isMinute ? 'store.option_bar_1m_raw' : 'store.option_quote_raw',
          Object.keys(rows[0] ?? {}),
          rows,
        );
        await tx`
          INSERT INTO store.option_file_load (kind, path, rows, vendor, feed, fetched_at, batch_id)
          VALUES (${kind}, ${path}, ${count}, ${batch.vendor}, ${batch.feed}, ${batch.fetchedAt},
                  ${batch.batchId})`;
        return count;
      });
      await closeBatch(sql, batch, { status: 'done', requests: 0, rows: n });
      total.files += 1;
      total.rows += n;
      if ((i + 1) % 200 === 0 || i + 1 === files.length)
        log(`${kind}: ${i + 1}/${files.length} files, ${total.rows} rows.`);
    } catch (e) {
      await closeBatch(sql, batch, { status: 'failed', requests: 0, rows: 0 }).catch(() => {});
      throw e;
    }
  }
  return total;
}
