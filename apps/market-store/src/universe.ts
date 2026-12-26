import { addDays, PRICE_SOURCES } from '@tm/domain';
import type { Instrument, MembershipPeriod, UniverseSource } from './cloud';
import { closeBatch, openBatch, type Sql } from './db';
import { must } from './util';

/**
 * Scope (b) (ADR 0223): every index and group member past and present, plus
 * every stock and ETF the app lists (N834: a symbol added by name is listed as
 * a stock whatever it is, TQQQ among them, and a strategy may name any), from the cloud through the companion's API,
 * and the few former tickers Pattern Lab reads (LAB_TICKERS). Members
 * the app has no instrument for (delisted former members) are kept by symbol
 * alone; a later app listing of the same symbol is attached to that row.
 *
 * Instrument and membership rows carry the source tag of the cloud
 * (`tm-cloud`): they are not vendor data, so the drill keeps them.
 */

export const CLOUD_VENDOR = 'tm-cloud';
export const CLOUD_FEED = 'companion-api';

export interface LabTicker {
  symbol: string;
  assetClass: 'stock' | 'etf';
  name?: string;
}

/**
 * Tickers Pattern Lab reads that neither the app nor a membership period names (N866): the group
 * files name some former members by a later ticker, while Alpaca keeps the years before under the
 * ticker of their day (the companion's LAB_PRICE_SOURCES), and three are read for context. With them
 * the ML and research readers can take every member's bars from here.
 */
export const LAB_TICKERS: readonly LabTicker[] = [
  { symbol: 'BHI', assetClass: 'stock' },
  { symbol: 'CBS', assetClass: 'stock' },
  { symbol: 'CDAY', assetClass: 'stock' },
  { symbol: 'COG', assetClass: 'stock' },
  { symbol: 'LB', assetClass: 'stock' },
  { symbol: 'PSKY', assetClass: 'stock' },
  { symbol: 'TSO', assetClass: 'stock' },
  { symbol: 'XLC', assetClass: 'etf' },
  { symbol: 'XLRE', assetClass: 'etf' },
  // Every company whose prices are put together here, whether or not the app lists it yet (N880).
  ...PRICE_SOURCES.map((s) => ({ symbol: s.symbol, assetClass: 'stock' as const, name: s.name })),
];

export interface UniverseEntry {
  appInstrumentId: string | null;
  symbol: string;
  assetClass: string;
  name: string | null;
  groups: string[];
}

/** The scope (b) list from the cloud's answers (pure). */
export function buildUniverse(
  instruments: readonly Instrument[],
  periods: readonly MembershipPeriod[],
  labTickers: readonly LabTicker[] = [],
): UniverseEntry[] {
  const byId = new Map(instruments.map((i) => [i.id, i]));
  const out = new Map<string, UniverseEntry>();
  const add = (key: string, entry: UniverseEntry, group: string | null) => {
    const seen = out.get(key) ?? entry;
    if (group && !seen.groups.includes(group)) seen.groups.push(group);
    out.set(key, seen);
  };
  for (const p of periods) {
    const inst = p.instrumentId ? byId.get(p.instrumentId) : undefined;
    if (inst) {
      add(
        inst.id,
        {
          appInstrumentId: inst.id,
          symbol: inst.symbol,
          assetClass: inst.assetClass,
          name: inst.displayName,
          groups: [],
        },
        p.groupId,
      );
    } else {
      add(
        `sym:${p.symbol}`,
        { appInstrumentId: null, symbol: p.symbol, assetClass: 'stock', name: null, groups: [] },
        p.groupId,
      );
    }
  }
  for (const i of instruments) {
    if (i.kind !== 'tradable') continue;
    const etf = i.assetClass === 'etf';
    if (!etf && i.assetClass !== 'stock') continue;
    add(
      i.id,
      {
        appInstrumentId: i.id,
        symbol: i.symbol,
        assetClass: i.assetClass,
        name: i.displayName,
        groups: [],
      },
      etf ? 'etf' : out.has(i.id) ? null : 'app',
    );
  }
  for (const t of labTickers)
    add(
      `sym:${t.symbol}`,
      {
        appInstrumentId: null,
        symbol: t.symbol,
        assetClass: t.assetClass,
        name: t.name ?? null,
        groups: [],
      },
      'lab',
    );
  // A symbol-only member whose symbol the app lists is the same instrument.
  const listed = new Set([...out.values()].filter((e) => e.appInstrumentId).map((e) => e.symbol));
  for (const [key, e] of out) if (!e.appInstrumentId && listed.has(e.symbol)) out.delete(key);
  return [...out.values()].sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));
}

export interface SyncedUniverse {
  instruments: number;
  added: number;
  renamed: number;
  periods: number;
}

/** Writes the universe into the store: instruments, symbol history and membership periods. */
export async function syncUniverse(
  sql: Sql,
  source: UniverseSource,
  input: { version: number; today: string; scopeFrom: string },
): Promise<SyncedUniverse> {
  const [instruments, periods] = await Promise.all([source.allInstruments(), source.membership()]);
  const entries = buildUniverse(instruments, periods, source.labTickers);
  const batch = await openBatch(sql, {
    version: input.version,
    vendor: CLOUD_VENDOR,
    feed: CLOUD_FEED,
    endpoint: '/api/companion/v1/instruments,/api/companion/v1/membership',
  });
  let added = 0;
  let renamed = 0;
  await sql.begin(async (tx) => {
    const tag = [batch.vendor, batch.feed, batch.fetchedAt, batch.batchId] as const;
    await tx`UPDATE store.instrument SET in_scope = false`;
    for (const e of entries) {
      type Row = { instrument_id: string; symbol: string };
      let [row] = e.appInstrumentId
        ? await tx<Row[]>`SELECT instrument_id, symbol FROM store.instrument
            WHERE app_instrument_id = ${e.appInstrumentId}`
        : await tx<Row[]>`SELECT instrument_id, symbol FROM store.instrument
            WHERE app_instrument_id IS NULL AND ticker_of IS NULL AND symbol = ${e.symbol}`;
      if (!row && e.appInstrumentId) {
        // A former member kept by symbol that the app now lists.
        [row] = await tx<Row[]>`UPDATE store.instrument SET app_instrument_id = ${e.appInstrumentId}
          WHERE app_instrument_id IS NULL AND ticker_of IS NULL AND symbol = ${e.symbol}
          RETURNING instrument_id, symbol`;
      }
      if (!row) {
        const [created] = await tx<Row[]>`
          INSERT INTO store.instrument
            (app_instrument_id, symbol, asset_class, name, vendor, feed, fetched_at, batch_id)
          VALUES (${e.appInstrumentId}, ${e.symbol}, ${e.assetClass}, ${e.name}, ${tag[0]},
                  ${tag[1]}, ${tag[2]}, ${tag[3]})
          RETURNING instrument_id, symbol`;
        row = must(created, 'new instrument');
        await tx`INSERT INTO store.symbol_history
            (instrument_id, symbol, valid_from, vendor, feed, fetched_at, batch_id)
          VALUES (${row.instrument_id}, ${e.symbol}, ${input.scopeFrom}, ${tag[0]}, ${tag[1]},
                  ${tag[2]}, ${tag[3]})`;
        added += 1;
      } else if (row.symbol !== e.symbol) {
        // The app renamed it: close the old symbol, open the new one from today.
        await tx`UPDATE store.symbol_history SET valid_to = ${addDays(input.today, -1)}
          WHERE instrument_id = ${row.instrument_id} AND vendor = ${CLOUD_VENDOR} AND valid_to IS NULL`;
        await tx`INSERT INTO store.symbol_history
            (instrument_id, symbol, valid_from, vendor, feed, fetched_at, batch_id)
          VALUES (${row.instrument_id}, ${e.symbol}, ${input.today}, ${tag[0]}, ${tag[1]},
                  ${tag[2]}, ${tag[3]})
          ON CONFLICT (instrument_id, valid_from, vendor) DO UPDATE SET symbol = excluded.symbol`;
        renamed += 1;
      }
      await tx`UPDATE store.instrument SET symbol = ${e.symbol}, asset_class = ${e.assetClass},
          name = coalesce(${e.name}, name), in_scope = true
        WHERE instrument_id = ${row.instrument_id}`;
    }
    await tx`DELETE FROM store.membership_period WHERE vendor = ${CLOUD_VENDOR}`;
    for (const p of periods) {
      await tx`INSERT INTO store.membership_period
          (group_id, symbol, app_instrument_id, from_date, to_date, vendor, feed, fetched_at, batch_id)
        VALUES (${p.groupId}, ${p.symbol}, ${p.instrumentId}, ${p.fromDate}, ${p.toDate},
                ${tag[0]}, ${tag[1]}, ${tag[2]}, ${tag[3]})
        ON CONFLICT (group_id, symbol, from_date) DO NOTHING`;
    }
  });
  await closeBatch(sql, batch, {
    status: 'done',
    requests: 2,
    rows: entries.length + periods.length,
  });
  return { instruments: entries.length, added, renamed, periods: periods.length };
}

export interface ScopeInstrument {
  instrumentId: number;
  symbol: string;
}

/**
 * The instruments in scope, by their current symbol: one per ticker, the company that has it now.
 * What Alpaca answers for days before that goes to the ticker's former owner (owners.ts, N837).
 */
export async function scopeInstruments(
  sql: Sql,
  symbols?: readonly string[],
): Promise<ScopeInstrument[]> {
  const rows = symbols?.length
    ? await sql<{ instrument_id: string; symbol: string }[]>`
        SELECT instrument_id, symbol FROM store.instrument
        WHERE symbol IN ${sql(symbols as string[])} AND ticker_of IS NULL ORDER BY symbol`
    : await sql<{ instrument_id: string; symbol: string }[]>`
        SELECT instrument_id, symbol FROM store.instrument
        WHERE in_scope AND ticker_of IS NULL ORDER BY symbol`;
  return rows.map((r) => ({ instrumentId: Number(r.instrument_id), symbol: r.symbol }));
}
