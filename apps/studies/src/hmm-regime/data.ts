import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { deserialize, serialize } from 'node:v8';
import {
  loadData,
  planSeries,
  seriesKey,
  type BarSource,
  type InstrumentRef,
  type LoadedData,
} from '@tm/backtest';
import { isLongGap, type Bar, type MembershipSpan } from '@tm/domain';
import {
  companionHome,
  connect,
  createIndexStoreHistory,
  createStoreHistory,
  currentStoreVersion,
  defaultDeps,
  instanceServer,
  readStoreSettings,
  resolveInstance,
  STORE_DB,
  storeHome,
  withIndexHistory,
  type Sql,
} from '@tm/market-store';
import Decimal from 'decimal.js';
import { armDefinition, backtestInputs, SPY_ID } from './arms';
import { DEFINITIONS, LAST_DAY, sha256 } from './definitions';
import type { IndexCloses, IndexInputs } from './regime';

/**
 * The study's one read of the store: daily bars of every S&P 500 member of the sample and SPY, the
 * SPX and VIX closes, and the member periods, all as one store version holds them and nothing after
 * LAST_DAY. They are kept in a file on the same computer, so every later step runs on the same data
 * and needs no store. Nothing is written to the store and nothing is fetched.
 */

export interface MemberRow {
  symbol: string;
  appInstrumentId: string | null;
  from: string;
  to: string | null;
  /** The app's own symbol and asset class for the instrument. */
  appSymbol: string | null;
  assetClass: string | null;
}

export interface Universe {
  instruments: Map<string, InstrumentRef>;
  members: string[];
  memberSpans: Map<string, MembershipSpan[]>;
  /** Members left out, with why. */
  leftOut: { symbol: string; reason: string }[];
}

/** The run's members and instruments, as the app's worker resolves them, with the study's rules. */
export function universeOf(rows: readonly MemberRow[], spySymbol = 'SPY'): Universe {
  const u: Universe = {
    instruments: new Map([[SPY_ID, { symbol: spySymbol, assetClass: 'etf', lotSize: '1' }]]),
    members: [],
    memberSpans: new Map(),
    leftOut: [],
  };
  const rules = DEFINITIONS.data;
  const gone = new Map<string, string>();
  for (const r of rows) {
    if (!r.appInstrumentId || !r.appSymbol || !r.assetClass) {
      gone.set(r.symbol, 'no instrument in the app');
      continue;
    }
    if ((rules.leftOut as readonly string[]).includes(r.appSymbol)) {
      gone.set(r.appSymbol, "the ticker's bars are another company's");
      continue;
    }
    const id = r.appInstrumentId;
    u.instruments.set(id, { symbol: r.appSymbol, assetClass: r.assetClass, lotSize: '1' });
    u.memberSpans.set(id, [...(u.memberSpans.get(id) ?? []), { from: r.from, to: r.to }]);
  }
  u.members = [...u.memberSpans.keys()].sort();
  u.leftOut = [...gone].map(([symbol, reason]) => ({ symbol, reason }));
  return u;
}

/** Drops the memberships the rules leave out by a day, also from a snapshot older than the rule. */
export function withoutOtherCompanies(u: Universe): Universe {
  const rules = DEFINITIONS.data.leftOutUntil as Record<string, string>;
  const memberSpans = new Map(u.memberSpans);
  const leftOut = [...u.leftOut];
  for (const [id, spans] of u.memberSpans) {
    const symbol = u.instruments.get(id)?.symbol ?? id;
    const until = rules[symbol];
    if (until === undefined) continue;
    const kept = spans.filter((s) => s.to === null || s.to > until);
    if (kept.length === spans.length) continue;
    leftOut.push({ symbol, reason: `to ${until}: the ticker's bars are another company's` });
    if (kept.length) memberSpans.set(id, kept);
    else memberSpans.delete(id);
  }
  return { ...u, members: [...memberSpans.keys()].sort(), memberSpans, leftOut };
}

const dayOf = (bar: Bar | undefined) => bar?.start.slice(0, 10) ?? '';

/** A ticker's bars in parts, with no long time without a trade inside one. */
export function tradedParts(bars: readonly Bar[]): Bar[][] {
  const parts: { from: number; to: number }[] = [];
  bars.forEach((b, i) => {
    if (b.volume.isZero()) return;
    const part = parts.at(-1);
    if (part && !isLongGap(dayOf(bars[part.to]), dayOf(b))) part.to = i;
    else parts.push({ from: i, to: i });
  });
  return parts.map((p) => bars.slice(p.from, p.to + 1));
}

/** The indexes at which a part starts anew because its close moved by more than the limit. */
function movesIn(part: readonly Bar[]): number[] {
  const limit = DEFINITIONS.data.maxCloseMove;
  return part.flatMap((b, i) => {
    const before = part[i - 1];
    if (!before) return [];
    const ratio = b.close.div(before.close).toNumber();
    return ratio > limit || ratio < 1 / limit ? [i] : [];
  });
}

/**
 * Cuts each member's bars where the ticker stopped trading for long and gives every membership the
 * part that holds most of its days, so no stock's history joins two companies that had one ticker
 * in turn. That part is cut again at moves no price adjustment covers, each piece a stock of its
 * own for its days. A membership with no bars on any of its days is left out.
 */
export function splitMembers(
  u: Universe,
  series: ReadonlyMap<string, Bar[]>,
): { universe: Universe; series: Map<string, Bar[]>; cut: string[] } {
  const universe: Universe = {
    instruments: new Map(u.instruments),
    members: [],
    memberSpans: new Map(),
    leftOut: [...u.leftOut],
  };
  const out = new Map(series);
  const cut: string[] = [];
  for (const id of u.members) {
    const ref = u.instruments.get(id) as InstrumentRef;
    const parts = tradedParts(series.get(dailyKey(id)) ?? []);
    out.delete(dailyKey(id));
    for (const span of u.memberSpans.get(id) ?? []) {
      const period = `${span.from} to ${span.to ?? 'now'}`;
      const held = parts.map(
        (part) =>
          part.filter((b) => dayOf(b) >= span.from && (span.to === null || dayOf(b) < span.to))
            .length,
      );
      const most = Math.max(0, ...held);
      if (most === 0) {
        universe.leftOut.push({
          symbol: ref.symbol,
          reason: `no bars while it was a member, ${period}`,
        });
        continue;
      }
      const n = held.indexOf(most);
      const part = parts[n] as Bar[];
      if (parts.length > 1)
        cut.push(
          `${ref.symbol}, member ${period}: bars ${dayOf(part[0])} to ${dayOf(part.at(-1))}`,
        );
      const starts = [0, ...movesIn(part)];
      starts.forEach((start, k) => {
        const next = starts[k + 1];
        const from = k === 0 || span.from > dayOf(part[start]) ? span.from : dayOf(part[start]);
        const end = next === undefined ? null : dayOf(part[next]);
        const to = end === null || (span.to !== null && span.to < end) ? span.to : end;
        if (to !== null && from >= to) return;
        const last = n === parts.length - 1 && next === undefined;
        const own = last ? id : `${id}#${n + 1}.${k + 1}`;
        if (k > 0) cut.push(`${ref.symbol}: a new stock from ${from}`);
        universe.instruments.set(own, ref);
        universe.memberSpans.set(own, [...(universe.memberSpans.get(own) ?? []), { from, to }]);
        out.set(dailyKey(own), part.slice(start, next));
      });
    }
  }
  universe.members = [...universe.memberSpans.keys()].sort();
  return { universe, series: out, cut };
}

/** Bars as the file keeps them: times and prices as numbers, checked to be exact. */
interface PackedSeries {
  key: string;
  start: Float64Array;
  end: Float64Array;
  /** open, high, low, close, volume of each bar. */
  values: Float64Array;
}

export function packBars(key: string, bars: readonly Bar[]): PackedSeries {
  const p: PackedSeries = {
    key,
    start: new Float64Array(bars.length),
    end: new Float64Array(bars.length),
    values: new Float64Array(bars.length * 5),
  };
  bars.forEach((b, i) => {
    p.start[i] = Date.parse(b.start);
    p.end[i] = Date.parse(b.end);
    [b.open, b.high, b.low, b.close, b.volume].forEach((v, j) => {
      const n = v.toNumber();
      if (!new Decimal(n).eq(v)) throw new Error(`${key}: ${v.toString()} does not fit a number`);
      p.values[i * 5 + j] = n;
    });
  });
  return p;
}

export function unpackBars(p: PackedSeries): Bar[] {
  const v = (i: number, j: number) => new Decimal(p.values[i * 5 + j] as number);
  return Array.from(p.start, (start, i) => ({
    start: new Date(start).toISOString(),
    end: new Date(p.end[i] as number).toISOString(),
    open: v(i, 0),
    high: v(i, 1),
    low: v(i, 2),
    close: v(i, 3),
    volume: v(i, 4),
  }));
}

interface Snapshot {
  universe: Universe;
  index: IndexInputs;
  series: PackedSeries[];
  dataVersions: string[];
  warnings: string[];
  leftOutBars: { symbol: string; reason: string }[];
}

export interface Manifest {
  loadedAt: string;
  storeVersion: number | null;
  commit: string | null;
  lastDay: string;
  sha256: string;
  members: number;
  membersWithBars: number;
  bars: number;
  spx: { first: string; last: string; days: number };
  vix: { first: string; last: string; days: number };
  leftOut: { symbol: string; reason: string }[];
  warnings: string[];
}

const DATA_FILE = 'snapshot.v8';
const MANIFEST_FILE = 'manifest.json';

/** A bar source that neither asks for a sealed day nor passes one on. */
export function unsealedBars(source: BarSource): BarSource {
  return {
    async getBars(request) {
      if (request.to > LAST_DAY) throw new Error(`${request.to} is sealed`);
      const series = await source.getBars(request);
      const sealed = series.bars.find((b) => b.start.slice(0, 10) > LAST_DAY);
      if (sealed) throw new Error(`${request.symbol} gave a bar of ${sealed.start}, sealed`);
      return series;
    },
  };
}

async function readMembers(sql: Sql): Promise<MemberRow[]> {
  return sql<MemberRow[]>`
    SELECT p.symbol, p.app_instrument_id AS "appInstrumentId", p.from_date::text AS "from",
           p.to_date::text AS "to", i.symbol AS "appSymbol", i.asset_class AS "assetClass"
      FROM store.membership_period p
      LEFT JOIN store.instrument i ON i.app_instrument_id = p.app_instrument_id
     WHERE p.group_id = 'sp500' AND p.from_date <= ${LAST_DAY}
       AND (p.to_date IS NULL OR p.to_date > ${DEFINITIONS.sample.from})
     ORDER BY p.symbol, p.from_date`;
}

async function readIndex(sql: Sql, symbol: string, version: number | null): Promise<IndexCloses> {
  const rows = await sql<{ day: string; close: string }[]>`
    SELECT d->>0 AS day, d->>4 AS close
      FROM (SELECT days FROM store.index_history
             WHERE symbol = ${symbol} ${version === null ? sql`` : sql`AND version <= ${version}`}
             ORDER BY version DESC LIMIT 1) h, jsonb_array_elements(h.days) d
     WHERE d->>0 <= ${LAST_DAY}
     ORDER BY 1`;
  return rows.map((r) => {
    const close = Number(r.close);
    if (!(close > 0)) throw new Error(`${symbol} has no close on ${r.day}`);
    return [r.day, close] as const;
  });
}

/** Reads the store once and writes the snapshot and its manifest into `dir`. */
export async function loadFromStore(dir: string, commit: string | null): Promise<Manifest> {
  const settings = await readStoreSettings(storeHome());
  // The store's own sign-in, as its back tests use; a server that is not running is not started.
  const server = await instanceServer(resolveInstance(settings), defaultDeps(companionHome()));
  const sql = connect(server, STORE_DB, 4);
  try {
    // Every statement on these connections may only read.
    await sql`SELECT set_config('default_transaction_read_only', 'on', false)`;
    const version = (await currentStoreVersion(sql))?.version ?? null;
    const asOfVersion = () => version;
    const universe = universeOf(await readMembers(sql));
    const index = {
      spx: await readIndex(sql, 'SPX', version),
      vix: await readIndex(sql, 'VIX', version),
    };
    const source = withIndexHistory(
      createStoreHistory(sql, {
        rounding: { priceDecimals: settings.priceDecimals, roundVolume: settings.roundVolume },
        openingAuctions: true,
        asOfVersion,
      }),
      createIndexStoreHistory(sql, { asOfVersion }),
    );
    // Arm C reads every series the other arms do: its SPY gate is the only one outside the members.
    const plans = planSeries(armDefinition('C'), backtestInputs(), universe.members);
    const data = await loadData(
      unsealedBars(source),
      plans,
      universe.instruments,
      undefined,
      new Set(universe.members),
    );
    const snapshot: Snapshot = {
      universe,
      index,
      series: [...data.series].map(([key, bars]) => packBars(key, bars)),
      dataVersions: data.dataVersions,
      warnings: data.warnings,
      leftOutBars: data.leftOut ?? [],
    };
    return await writeSnapshot(dir, snapshot, version, commit);
  } finally {
    await sql.end();
  }
}

export async function writeSnapshot(
  dir: string,
  snapshot: Snapshot,
  storeVersion: number | null,
  commit: string | null,
): Promise<Manifest> {
  const bytes = serialize(snapshot);
  const span = (c: IndexCloses) => ({
    first: c[0]?.[0] ?? '',
    last: c.at(-1)?.[0] ?? '',
    days: c.length,
  });
  const withBars = new Set(
    snapshot.series.filter((s) => s.start.length > 0).map((s) => s.key.split('|')[0]),
  );
  const manifest: Manifest = {
    loadedAt: new Date().toISOString(),
    storeVersion,
    commit,
    lastDay: LAST_DAY,
    sha256: sha256(bytes),
    members: snapshot.universe.members.length,
    membersWithBars: snapshot.universe.members.filter((m) => withBars.has(m)).length,
    bars: snapshot.series.reduce((n, s) => n + s.start.length, 0),
    spx: span(snapshot.index.spx),
    vix: span(snapshot.index.vix),
    leftOut: [...snapshot.universe.leftOut, ...snapshot.leftOutBars],
    warnings: snapshot.warnings,
  };
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, DATA_FILE), bytes, { mode: 0o600 });
  await writeFile(join(dir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

export interface StudyData {
  manifest: Manifest;
  universe: Universe;
  index: IndexInputs;
  data: LoadedData;
  /** Memberships whose ticker's bars were cut, and the part each kept. */
  cut: string[];
}

/** The snapshot with its tickers cut into companies, refused when its bytes are not the ones the manifest names. */
export async function readSnapshot(dir: string): Promise<StudyData> {
  const manifest = JSON.parse(await readFile(join(dir, MANIFEST_FILE), 'utf8')) as Manifest;
  const bytes = await readFile(join(dir, DATA_FILE));
  if (sha256(bytes) !== manifest.sha256) throw new Error('The snapshot has changed since its load');
  const s = deserialize(bytes) as Snapshot;
  const split = splitMembers(
    withoutOtherCompanies(s.universe),
    new Map(s.series.map((p) => [p.key, unpackBars(p)])),
  );
  return {
    manifest,
    universe: split.universe,
    index: s.index,
    cut: split.cut,
    data: {
      series: split.series,
      dataVersions: s.dataVersions,
      warnings: s.warnings,
    },
  };
}

/** Members' sessions in the sample that have no bar, by symbol, the most first. */
export function missingDays(
  s: StudyData,
  sessions: readonly string[],
): { symbol: string; sessions: number }[] {
  return s.universe.members
    .map((id) => {
      const held = new Set((s.data.series.get(dailyKey(id)) ?? []).map(dayOf));
      const spans = s.universe.memberSpans.get(id) ?? [];
      const missing = sessions.filter(
        (d) => !held.has(d) && spans.some((x) => d >= x.from && (x.to === null || d < x.to)),
      );
      return { symbol: s.universe.instruments.get(id)?.symbol ?? id, sessions: missing.length };
    })
    .filter((x) => x.sessions > 0)
    .sort((a, b) => b.sessions - a.sessions);
}

export const dailyKey = (instrumentId: string) =>
  seriesKey({
    instrumentId,
    interval: '1d',
    adjustment: DEFINITIONS.backtest.adjustment,
    session: 'regular',
  });
