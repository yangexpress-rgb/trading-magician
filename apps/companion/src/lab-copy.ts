import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  inNightWindow,
  LAB_LIBRARY_VERSION,
  nyClockOf,
  samePrice,
  TOLERANCES,
  type LabCheckResult,
} from '@tm/domain';
import type postgres from 'postgres';
import type { OpenBarStore } from './backtest-store';
import { claimBlocked } from './backtest-windows';
import { memberList, type MemberList } from './lab-members';
import type { RunResult } from './python';

/**
 * Pattern Lab's daily bars taken from the Mac Studio's market store (N896, ADR 0227).
 *
 * After each finished night update of the store, `python -m lab.bars.copy_in` lays the store's daily
 * bars, in lab.bar's own shape, into `lab.bar_copy_in`; the pass then replaces what differs in
 * `lab.bar`. Features, ranks and labels are worked out from `lab.bar` as before, so they follow by
 * themselves. The companion's own downloads go on: they bring the day's bars after the close,
 * which the store holds only at night, and they are the reserve when the store has no new version.
 *
 * - Off by default: `lab-copy.json` in the companion's folder (`tm-companion lab-bars copy on|off`).
 * - Every replaced bar is kept in `lab.bar_prior` with its cause.
 * - A day only lab.bar has is never removed. A stock whose prices differ on more days than T1
 *   allows, other than by a re-adjustment, waits until it is named (`accept`), and nothing is copied
 *   when the other stocks' days together pass T1; a day of a vendor's correction can be named too.
 * - A history that has ended is left to the store: the companion no longer downloads it (N937).
 * - A company only Pattern Lab's corrected member list names (N904) has all its bars from here: the
 *   Lab holds nothing to compare them with.
 * - Switched off, the bars and what rests on them go back to the kept values.
 */

const BAR = '1d';
/** Calendar days without a bar, up to the store's last day, after which a history has ended (N937). */
const ENDED_DAYS = 10;

export const LAB_COPY_SCHEMA = [
  // The store's bars as last laid out by `python -m lab.bars.copy_in`; filled again each time.
  `CREATE UNLOGGED TABLE IF NOT EXISTS lab.bar_copy_in (
     instrument_id uuid NOT NULL,
     day date NOT NULL,
     open double precision NOT NULL,
     high double precision NOT NULL,
     low double precision NOT NULL,
     close double precision NOT NULL,
     volume double precision NOT NULL,
     close_raw double precision,
     volume_raw double precision,
     PRIMARY KEY (instrument_id, day)
   )`,
  // One row per copy: the store version, and how many bars changed by cause.
  `CREATE TABLE IF NOT EXISTS lab.bar_copy (
     id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
     store_version bigint NOT NULL,
     data_through date NOT NULL,
     accept text NOT NULL DEFAULT '',
     counts jsonb NOT NULL,
     held jsonb NOT NULL DEFAULT '[]'::jsonb,
     missing jsonb NOT NULL DEFAULT '[]'::jsonb,
     applied_at timestamptz NOT NULL DEFAULT now(),
     undone_at timestamptz
   )`,
  // Each bar a copy replaced or added, before and after (open, high, low, close, volume, close as
  // traded, volume as traded). Vendor prices, so it stays on this computer. `undo` is 'pending'
  // from the day the copy is switched off until the stock's own download has replaced it ('done').
  `CREATE TABLE IF NOT EXISTS lab.bar_prior (
     id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
     instrument_id uuid NOT NULL,
     bar_size text NOT NULL,
     day date NOT NULL,
     store_version bigint NOT NULL,
     cause text NOT NULL,
     before double precision[],
     after double precision[] NOT NULL,
     replaced_at timestamptz NOT NULL DEFAULT now(),
     undo text
   )`,
  `CREATE INDEX IF NOT EXISTS lab_bar_prior_idx ON lab.bar_prior (instrument_id, bar_size, day)`,
  // The library's feature rows a change of bars replaced, while the copy is on.
  `CREATE TABLE IF NOT EXISTS lab.feature_prior (
     instrument_id uuid NOT NULL,
     bar_size text NOT NULL,
     version integer NOT NULL,
     day date NOT NULL,
     v real[] NOT NULL,
     replaced_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (instrument_id, bar_size, version, day, replaced_at)
   )`,
];

export interface LabCopySettings {
  on: boolean;
  /**
   * What has been looked at and accepted beyond T1: a stock by its symbol, or a day (YYYY-MM-DD) on
   * which the vendor corrected many stocks at once.
   */
  accept: string[];
}

export const labCopyFile = (home: string) => join(home, 'lab-copy.json');

/** The switch. A missing file means off. */
export async function readLabCopy(home: string): Promise<LabCopySettings> {
  let text: string;
  try {
    text = await readFile(labCopyFile(home), 'utf8');
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return { on: false, accept: [] };
    throw error;
  }
  const raw = JSON.parse(text) as { on?: unknown; accept?: unknown };
  if (typeof raw.on !== 'boolean')
    throw new Error(`${labCopyFile(home)}: "on" must be true or false`);
  const accept = raw.accept ?? [];
  if (!Array.isArray(accept) || accept.some((s) => typeof s !== 'string'))
    throw new Error(`${labCopyFile(home)}: "accept" must be a list of symbols`);
  return { on: raw.on, accept: accept as string[] };
}

export async function writeLabCopy(home: string, settings: LabCopySettings): Promise<void> {
  const part = `${labCopyFile(home)}.part`;
  await writeFile(part, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  await rename(part, labCopyFile(home));
}

/** Why there is nothing to copy. */
export interface NothingNew {
  nothing: string;
}

/** What `python -m lab.bars.copy_in` says it laid out. */
export interface LaidOut {
  version: number;
  data_through: string;
  instruments: number;
  rows: number;
  /** Instruments the store does not hold: they stay as they are. */
  missing: string[];
}

export interface LabCopyJob {
  settings: () => Promise<LabCopySettings>;
  /** Lays out the newest night update after this store version (0: whatever is newest). */
  layOut: (after: number) => Promise<LaidOut | NothingNew>;
  /**
   * Set by the lab job while the night's copy is still awaited (N949): the store is then asked
   * every minute instead of every half hour.
   */
  hurry?: { on: boolean };
}

/** The store is asked for a new night update at most this often. */
export const ASK_EVERY_MS = 30 * 60_000;
/** ... and this often while the night's copy is awaited (N949). */
export const ASK_AT_NIGHT_MS = 60_000;
/** The night's work ends by 08:00 New York (the store's own window). */
const NIGHT_END = '08:00';

/** When the last copy (not undone) was applied; null before any. */
export async function lastCopyAt(sql: postgres.Sql): Promise<Date | null> {
  // The shared client hands timestamps back as strings once drizzle has wrapped it (localDatabase).
  const [row] = await sql<{ at: Date | string | null }[]>`
    select max(applied_at) as at from lab.bar_copy where undone_at is null`;
  return row?.at ? new Date(row.at) : null;
}

/**
 * Whether the night's copy is still awaited (N949): inside the night (the owner's start until
 * 08:00 New York) with no copy applied since this night began.
 */
export function awaitingNightCopy(now: Date, lastAt: Date | null, nightAt: string): boolean {
  if (!inNightWindow(nyClockOf(now), nightAt, NIGHT_END)) return false;
  if (!lastAt) return true;
  const sameNight =
    now.getTime() - lastAt.getTime() < 12 * 3_600_000 &&
    inNightWindow(nyClockOf(lastAt), nightAt, NIGHT_END);
  return !sameNight;
}

/**
 * Lays the store's bars out with `python -m lab.bars.copy_in`. The store's own module, where the
 * owner has set one, starts its database if it is down and keeps it up while it is read.
 */
export function storeLayOut(options: {
  openStore?: OpenBarStore | undefined;
  run: (args: string[]) => Promise<RunResult>;
  now?: () => number;
  /** How long to leave the store before asking again (N949: a minute while the night's copy is awaited). */
  askEveryMs?: () => number;
}): LabCopyJob['layOut'] {
  const now = options.now ?? Date.now;
  const every = options.askEveryMs ?? (() => ASK_EVERY_MS);
  let asked: { at: number; after: number } | null = null;
  return async (after) => {
    const wait = every();
    if (asked && asked.after === after && now() - asked.at < wait)
      return {
        nothing: wait >= ASK_EVERY_MS ? 'asked less than half an hour ago' : 'asked a moment ago',
      };
    asked = { at: now(), after };
    const open = await options.openStore?.();
    try {
      const result = await options.run(['-m', 'lab.bars.copy_in', '--after', String(after)]);
      const last = result.tail.at(-1) ?? '';
      if (result.code !== 0) throw new Error(last.slice(0, 300) || `exit ${result.code}`);
      return JSON.parse(last) as LaidOut | NothingNew;
    } finally {
      await open?.close();
    }
  };
}

/**
 * Why a bar changed:
 * - `company`: a day the Lab lacked, or another price as traded: the stock's own history corrected;
 * - `readjustment`: the same trades, adjusted again for a dividend or split since, or rounded again;
 * - `volume`: only the volume;
 * - `other`: a price corrected, or an adjustment that was wrong for a stretch;
 * - `new`: a day after the last one the Lab held.
 */
export type CopyCause = 'company' | 'readjustment' | 'volume' | 'other' | 'new';
export const COPY_CAUSES: readonly CopyCause[] = [
  'company',
  'readjustment',
  'volume',
  'other',
  'new',
];

/** Open, high, low, close, volume, close as traded, volume as traded. */
export type Figures = readonly [
  number,
  number,
  number,
  number,
  number,
  number | null,
  number | null,
];

export interface CopyPair {
  day: string;
  lab: Figures | null;
  store: Figures;
}

const C = 3;
const same = (a: number | null, b: number | null) =>
  a === null || b === null ? a === b : samePrice(a, b);
/** Steps in the ratio of the two closes that a history adjusted again can show: missed dividends. */
const MAX_STEPS = 4;

/** Whether every close the two sides do not share is explained by later dividends or splits. */
function adjustedAgain(pairs: readonly CopyPair[]): boolean {
  const both = pairs.filter((p) => p.lab && p.lab[C] > 0 && p.store[C] > 0);
  const off = (p: CopyPair) => !samePrice(p.store[C], (p.lab as Figures)[C]);
  if (!both.some(off)) return true;
  if (both.some((p) => !same(p.store[5], (p.lab as Figures)[5]))) return false;
  // A later event scales every earlier price, so the first day is off whenever any day is.
  if (!off(both[0] as CopyPair)) return false;
  let steps = 0;
  let level = 1;
  for (const [i, p] of both.entries()) {
    const l = p.lab as Figures;
    if (samePrice(p.store[C], l[C] * level)) continue;
    level = p.store[C] / l[C];
    if (i > 0 && ++steps > MAX_STEPS) return false;
  }
  return true;
}

export interface Judged {
  /** The days that change and why, in day order. */
  changes: { pair: CopyPair; cause: CopyCause }[];
  /** Days whose prices differ beyond T1 for another reason than a re-adjustment. */
  off: string[];
}

/**
 * What a copy would change of one stock and why (pure). `lastDay` is the last one the Lab holds;
 * an accepted day changes like any other and is not counted as off.
 */
export function judgeCopy(
  pairs: readonly CopyPair[],
  lastDay: string | null,
  acceptedDays: ReadonlySet<string> = new Set(),
): Judged {
  const again = adjustedAgain(pairs);
  const changes: Judged['changes'] = [];
  const off: string[] = [];
  for (const pair of pairs) {
    const { lab, store } = pair;
    if (!lab) {
      const fresh = lastDay !== null && pair.day > lastDay;
      changes.push({ pair, cause: fresh ? 'new' : 'company' });
      if (!fresh) off.push(pair.day);
      continue;
    }
    if (lab.every((x, i) => x === store[i])) continue;
    const prices = [0, 1, 2, 3];
    if (!same(lab[5], store[5])) {
      changes.push({ pair, cause: 'company' });
      off.push(pair.day);
    } else if (prices.every((i) => lab[i] === store[i])) {
      changes.push({ pair, cause: 'volume' });
    } else {
      const k = again && lab[C] > 0 ? store[C] / lab[C] : 1;
      const follows =
        lab[C] !== store[C] &&
        prices.every((i) => samePrice((lab[i] as number) * k, store[i] as number));
      changes.push({ pair, cause: follows ? 'readjustment' : 'other' });
      if (!follows && !prices.every((i) => samePrice(lab[i] as number, store[i] as number)))
        off.push(pair.day);
    }
  }
  return { changes, off: off.filter((d) => !acceptedDays.has(d)) };
}

export type CopyCounts = Record<CopyCause, number> & {
  /** Bars compared, and instruments with a change. */
  bars: number;
  instruments: number;
  /** Days only the Lab has, up to the store's last day: kept. */
  onlyLab: number;
  /** Stocks left for the next night: a dividend since the store's last day. */
  waiting: number;
};

export interface CopyResult {
  version: number;
  through: string;
  counts: CopyCounts;
  held: { symbol: string; days: number }[];
  missing: string[];
}

export interface CopyMarks {
  /** Marks the ml_v1 rows from a day on (lab.ts), every instrument's without an id. */
  ml: (tx: postgres.Sql, id: string | null, from: string) => Promise<void>;
  /** Works a stock's ml_v1 labels resting on these days out again (lab-ml.ts). */
  labels: (tx: postgres.Sql, id: string, days: ReadonlySet<string>) => Promise<unknown>;
  /** Marks the ranks and market context from a day on (lab.ts). */
  ranks: (tx: postgres.Sql, from: string) => Promise<void>;
}

const figures = (r: Record<string, unknown>, prefix: string): Figures =>
  ['open', 'high', 'low', 'close', 'volume', 'close_raw', 'volume_raw'].map(
    (k) => r[prefix + k] as number,
  ) as unknown as Figures;

/** Replaces what differs in lab.bar by what `lab.bar_copy_in` holds, stock by stock. */
export async function applyCopy(
  sql: postgres.Sql,
  laid: LaidOut,
  accept: readonly string[],
  marketIds: ReadonlySet<string>,
  marks: CopyMarks,
  log?: (line: string) => void,
): Promise<CopyResult> {
  const through = laid.data_through;
  const [compared] = await sql<{ bars: number; only_lab: number }[]>`
    select (select count(*) from lab.bar_copy_in)::int as bars,
           (select count(*) from lab.bar b
             where b.bar_size = ${BAR} and b.day <= ${through}::date
               and exists (select 1 from lab.bar_copy_in s where s.instrument_id = b.instrument_id)
               and not exists (select 1 from lab.bar_copy_in s
                                where s.instrument_id = b.instrument_id and s.day = b.day))::int as only_lab`;
  const counts: CopyCounts = {
    bars: compared?.bars ?? 0,
    instruments: 0,
    onlyLab: compared?.only_lab ?? 0,
    waiting: 0,
    company: 0,
    readjustment: 0,
    volume: 0,
    other: 0,
    new: 0,
  };
  const ids = await sql<
    { id: string; symbol: string; last: string | null; status: string | null }[]
  >`
    with d as (
      select distinct s.instrument_id from lab.bar_copy_in s
        left join lab.bar b on b.instrument_id = s.instrument_id and b.bar_size = ${BAR} and b.day = s.day
       where b.instrument_id is null
          or (s.open, s.high, s.low, s.close, s.volume, s.close_raw, s.volume_raw)
             is distinct from (b.open, b.high, b.low, b.close, b.volume, b.close_raw, b.volume_raw))
    select d.instrument_id::text as id, t.last_day::text as last, t.status,
           coalesce(f.symbol, x.symbol, i.symbol, m.symbol, d.instrument_id::text) as symbol
      from d left join lab.bar_state t on t.instrument_id = d.instrument_id and t.bar_size = ${BAR}
      left join lab.former_member f on f.instrument_id = d.instrument_id
      left join lab.context_symbol x on x.instrument_id = d.instrument_id
      left join companion.instrument i on i.id = d.instrument_id
      left join lab.ml_instrument m on m.instrument_id = d.instrument_id
     order by 1`;
  const accepted = new Set(accept);
  const held: CopyResult['held'] = [];
  const todo: ((typeof ids)[number] & { judged: Judged; stagedTo: string })[] = [];
  /** Days off of the stocks within T1's own allowance, together under the allowance for all bars. */
  const off = new Map<string, number>();
  for (const it of ids) {
    const rows = await sql<Record<string, unknown>[]>`
      select s.day::text, b.instrument_id is not null as held,
             s.open as s_open, s.high as s_high, s.low as s_low, s.close as s_close,
             s.volume as s_volume, s.close_raw as s_close_raw, s.volume_raw as s_volume_raw,
             b.open as b_open, b.high as b_high, b.low as b_low, b.close as b_close,
             b.volume as b_volume, b.close_raw as b_close_raw, b.volume_raw as b_volume_raw
        from lab.bar_copy_in s
        left join lab.bar b on b.instrument_id = s.instrument_id and b.bar_size = ${BAR} and b.day = s.day
       where s.instrument_id = ${it.id}::uuid order by s.day`;
    const pairs = rows.map((r) => ({
      day: r.day as string,
      lab: r.held ? figures(r, 'b_') : null,
      store: figures(r, 's_'),
    }));
    const stagedTo = pairs.at(-1)?.day as string;
    // The Lab already holds a later day: only while both are on one basis. A dividend since the
    // store's last day has moved the Lab's whole history, and the next night moves the store's.
    if (it.last && it.last > stagedTo) {
      const newest = pairs.filter((p) => p.lab).at(-1);
      if (
        it.status === 'rebase' ||
        (newest && !samePrice((newest.lab as Figures)[C], newest.store[C]))
      ) {
        counts.waiting++;
        continue;
      }
    }
    const judged = judgeCopy(pairs, it.last, accepted);
    if (!judged.changes.length) continue;
    if (it.last !== null && !accepted.has(it.symbol)) {
      if (judged.off.length > TOLERANCES.t1.barsOffPerStock) {
        held.push({ symbol: it.symbol, days: judged.off.length });
        continue;
      }
      for (const day of judged.off) off.set(day, (off.get(day) ?? 0) + 1);
    }
    todo.push({ ...it, judged, stagedTo });
  }
  const allowed = Math.max(
    TOLERANCES.t1.barsOffPerStock,
    Math.floor((1 - TOLERANCES.t1.barsSameShare) * counts.bars),
  );
  const total = [...off.values()].reduce((a, b) => a + b, 0);
  if (total > allowed) {
    const days = [...off].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    throw new Error(
      `${total} bars differ beyond T1 (at most ${allowed} of ${counts.bars}): nothing copied from store version ${laid.version}. ` +
        `Most on ${days
          .slice(0, 5)
          .map(([day, k]) => `${day} (${k})`)
          .join(', ')}` +
        (held.length ? `; held: ${held.map((h) => `${h.symbol} (${h.days})`).join(', ')}` : ''),
    );
  }
  for (const { id, symbol, last, judged, stagedTo } of todo) {
    await sql.begin(async (t) => {
      const tx = t as unknown as postgres.Sql;
      const list = judged.changes;
      if (last === null) {
        await tx`
          insert into lab.bar_state (instrument_id, bar_size, status, note)
          values (${id}::uuid, ${BAR}, 'ok', 'from the market store only')
          on conflict (instrument_id, bar_size) do nothing`;
        // Days ranked without it are ranked again.
        await marks.ranks(tx, list[0]?.pair.day as string);
      }
      for (let i = 0; i < list.length; i += 1_000) {
        const part = list.slice(i, i + 1_000);
        const text = (f: Figures | null) =>
          f ? `{${f.map((x) => (x === null ? 'NULL' : String(x))).join(',')}}` : null;
        await tx`
          insert into lab.bar_prior (instrument_id, bar_size, day, store_version, cause, before, after)
          select ${id}::uuid, ${BAR}, day, ${laid.version}, cause, b::float8[], a::float8[] from unnest(
            ${part.map((c) => c.pair.day)}::text[]::date[], ${part.map((c) => c.cause)}::text[],
            ${part.map((c) => text(c.pair.lab))}::text[], ${part.map((c) => text(c.pair.store))}::text[]
          ) as x(day, cause, b, a)`;
      }
      // A day without a bar can still have an ml_v1 row, of a history read before the present one:
      // kept as it is, so the way back finds it, whatever the new bar makes of it.
      await tx`
        insert into lab.ml_feature_prior (version, instrument_id, day, revision, v, reason)
        select f.version, f.instrument_id, f.day, f.revision, f.v, ${NO_BAR}
          from lab.ml_feature f join lab.bar_copy_in s using (instrument_id, day)
         where f.instrument_id = ${id}::uuid
           and not exists (select 1 from lab.bar b where b.instrument_id = f.instrument_id
                              and b.bar_size = ${BAR} and b.day = f.day)`;
      await tx`
        insert into lab.bar (instrument_id, bar_size, day, open, high, low, close, volume, close_raw, volume_raw)
        select s.instrument_id, ${BAR}, s.day, s.open, s.high, s.low, s.close, s.volume, s.close_raw, s.volume_raw
          from lab.bar_copy_in s
          left join lab.bar b on b.instrument_id = s.instrument_id and b.bar_size = ${BAR} and b.day = s.day
         where s.instrument_id = ${id}::uuid
           and (b.instrument_id is null
                or (s.open, s.high, s.low, s.close, s.volume, s.close_raw, s.volume_raw)
                   is distinct from (b.open, b.high, b.low, b.close, b.volume, b.close_raw, b.volume_raw))
        on conflict (instrument_id, bar_size, day) do update set open = excluded.open,
          high = excluded.high, low = excluded.low, close = excluded.close, volume = excluded.volume,
          close_raw = excluded.close_raw, volume_raw = excluded.volume_raw`;
      // Read at night with the day's volume final, so the stock's last day is settled (N857).
      await tx`
        update lab.bar_state s set first_day = b.first, last_day = b.last, updated_at = now(),
               status = case when s.last_day <= ${stagedTo}::date then 'ok' else s.status end,
               tried_for = greatest(s.tried_for, ${stagedTo}::date),
               settled_for = greatest(s.settled_for, ${stagedTo}::date)
          from (select min(day) as first, max(day) as last from lab.bar
                 where instrument_id = ${id}::uuid and bar_size = ${BAR}) b
         where s.instrument_id = ${id}::uuid and s.bar_size = ${BAR}`;
      const first = (causes: readonly CopyCause[]) =>
        list.find((c) => causes.includes(c.cause))?.pair.day ?? null;
      const market = marketIds.has(id);
      const from = first(['company', 'readjustment', 'volume', 'other']);
      if (from) {
        await tx`
          update lab.bar_state set features_from = least(features_from, ${from}::date)
           where instrument_id = ${id}::uuid and bar_size = ${BAR}
             and exists (select 1 from lab.feature where instrument_id = ${id}::uuid
                            and bar_size = ${BAR} and version = ${LAB_LIBRARY_VERSION} and day >= ${from}::date)`;
        if (market) await marks.ranks(tx, from);
      }
      // ml_v1 rows and labels are not worked out again for a re-adjustment (ADR 0205): it moves
      // the ratios between days by a rounding only.
      const ml = first(['company', 'volume', 'other']);
      if (ml) await marks.ml(tx, id, ml);
      // A run started before this stock's features are worked out again leaves out its days from
      // the first real correction (N949); a re-adjustment alone is read as it stands.
      if (ml && from)
        await tx`
          update lab.bar_state set changed_from = least(changed_from, ${ml}::date)
           where instrument_id = ${id}::uuid and bar_size = ${BAR} and features_from is not null`;
      const priced = list.filter((c) => c.cause === 'company' || c.cause === 'other');
      const day = priced[0]?.pair.day;
      // Every ml_v1 row reads SPY's closes (beta, idiosyncratic volatility).
      if (symbol === 'SPY' && day) await marks.ml(tx, null, day);
      if (priced.length) await marks.labels(tx, id, new Set(priced.map((c) => c.pair.day)));
    });
    counts.instruments++;
    for (const c of judged.changes) counts[c.cause]++;
  }
  await sql`
    insert into lab.bar_copy (store_version, data_through, accept, counts, held, missing)
    values (${laid.version}, ${through}::date, ${acceptKey(accept, await memberList(sql))}, ${JSON.stringify(counts)}::text::jsonb,
            ${JSON.stringify(held)}::text::jsonb, ${JSON.stringify(laid.missing)}::text::jsonb)`;
  log?.(copyLine({ version: laid.version, through, counts, held, missing: laid.missing }));
  return { version: laid.version, through, counts, held, missing: laid.missing };
}

/** Why an ml_v1 row is kept when the copy brings the bar its day lacked. */
const NO_BAR = 'a row of a day without a bar, before the market store brought one';

/** What a copy was made with: the newest night is copied again when a name or the member list changes. */
const acceptKey = (accept: readonly string[], list: MemberList) =>
  [...accept].sort().join(',') + (list === 'corrected' ? ' + corrected members' : '');
const n = (x: number) => x.toLocaleString('en-US');

export function copyLine(r: CopyResult): string {
  const c = r.counts;
  const parts = COPY_CAUSES.map((k) => `${k} ${n(c[k])}`).join(', ');
  return (
    `lab bars from the store: version ${r.version}, through ${r.through}: ${n(c.bars)} bars compared, ` +
    `${n(c.instruments)} instruments changed (${parts}); ${n(c.onlyLab)} days only here kept` +
    (c.waiting ? `; ${c.waiting} wait for the next night` : '') +
    (r.held.length
      ? `; HELD, more days differ than T1 allows: ${r.held.map((h) => `${h.symbol} (${h.days})`).join(', ')}`
      : '') +
    (r.missing.length ? `; not in the store: ${r.missing.join(', ')}` : '')
  );
}

interface LastCopy {
  version: number;
  through: string;
  accept: string;
  held: { symbol: string; days: number }[];
  counts: CopyCounts;
}

async function lastCopy(sql: postgres.Sql): Promise<LastCopy | null> {
  const [row] = await sql<
    { version: string; through: string; accept: string; held: string; counts: string }[]
  >`
    select store_version::text as version, data_through::text as through, accept,
           held::text as held, counts::text as counts
      from lab.bar_copy where undone_at is null order by id desc limit 1`;
  if (!row) return null;
  return {
    version: Number(row.version),
    through: row.through,
    accept: row.accept,
    held: JSON.parse(row.held) as LastCopy['held'],
    counts: JSON.parse(row.counts) as CopyCounts,
  };
}

/**
 * A history that ended before the last copied day is the store's alone (N937): a former member's, cut
 * soon after it left. The feed adds nothing to it, and where the store has corrected its prices the
 * feed's no longer fit, so the companion's download would bring the uncorrected history back until
 * the next copy, and rank every day again twice. It counts as read instead. A stock that trades on
 * is read as before, also one that has missed some days; should an ended one trade again, the store
 * brings its days.
 */
export async function leaveEndedToStore(sql: postgres.Sql, expected: string): Promise<number> {
  const last = await lastCopy(sql);
  if (!last) return 0;
  const left = await sql`
    update lab.bar_state s set tried_for = ${expected}::date, settled_for = ${expected}::date
     where s.bar_size = ${BAR} and s.status = 'ok'
       and s.last_day < ${last.through}::date - ${ENDED_DAYS}::int
       and (s.tried_for is distinct from ${expected}::date or s.settled_for is distinct from ${expected}::date)
       and exists (select 1 from lab.bar_copy_in c where c.instrument_id = s.instrument_id)
    returning 1`;
  return left.count;
}

/** The copy's part of a lab pass; without a new night update it changes nothing. */
export async function runCopy(
  sql: postgres.Sql,
  job: LabCopyJob,
  settings: LabCopySettings,
  now: Date,
  marketIds: ReadonlySet<string>,
  marks: CopyMarks,
  log?: (line: string) => void,
): Promise<CopyResult | null> {
  // Clear of the outlook's windows, whose runs read these bars.
  if (claimBlocked(now)) return null;
  if (!settings.on) {
    await undoCopies(sql, marks, log);
    return null;
  }
  const last = await lastCopy(sql);
  const key = acceptKey(settings.accept, await memberList(sql));
  const laid = await job.layOut(last?.accept === key ? last.version : 0);
  if ('nothing' in laid) return null;
  return applyCopy(sql, laid, settings.accept, marketIds, marks, log);
}

/**
 * The way back: every bar, feature row, ml_v1 row and label goes back to the value kept beside it.
 * A stock whose bars changed after the copy (a dividend since moved its whole history) can't be put
 * back day by day: it is downloaded again from the cloud, as before the switch, and storeBars has
 * what rested on it worked out again (`undoneDays`). Days that came after the first copy stay.
 */
async function undoCopies(
  sql: postgres.Sql,
  marks: CopyMarks,
  log?: (line: string) => void,
): Promise<void> {
  const [any] = await sql`select 1 from lab.bar_copy where undone_at is null limit 1`;
  if (!any) return;
  const done = await sql.begin(async (t) => {
    const tx = t as unknown as postgres.Sql;
    // Each copied day's bar before the first copy and after the last one.
    await tx`
      create temp table lab_undo on commit drop as
      select distinct on (instrument_id, day) instrument_id, day, before,
             last_value(after) over w as after, first_value(cause) over w as cause
        from lab.bar_prior where bar_size = ${BAR} and undo is null and cause <> 'new'
      window w as (partition by instrument_id, day order by id
                   rows between unbounded preceding and unbounded following)
       order by instrument_id, day, id`;
    const [since] = await tx<{ at: string; through: string; first: string | null }[]>`
      select (select min(replaced_at)::text from lab.bar_prior where undo is null) as at,
             (select min(data_through)::text from lab.bar_copy where undone_at is null) as through,
             (select min(day)::text from lab_undo) as first`;
    await tx`
      create temp table lab_undo_again on commit drop as
      select distinct u.instrument_id from lab_undo u
        left join lab.bar b on b.instrument_id = u.instrument_id and b.bar_size = ${BAR} and b.day = u.day
       where b.instrument_id is null
          or array[b.open, b.high, b.low, b.close, b.volume, b.close_raw, b.volume_raw] is distinct from u.after`;
    const again = await tx`
      update lab.bar_state s set status = 'rebase', updated_at = now(),
             note = 'copy from the market store switched off'
       where s.bar_size = ${BAR} and s.instrument_id in (select instrument_id from lab_undo_again) returning 1`;
    await tx`
      update lab.bar_prior p set undo = case when p.instrument_id in (select instrument_id from lab_undo_again)
                                              and p.cause in ('company', 'other') then 'pending' else 'done' end
       where p.undo is null`;
    await tx`delete from lab_undo where instrument_id in (select instrument_id from lab_undo_again)`;
    await tx`
      delete from lab.bar b using lab_undo u
       where b.instrument_id = u.instrument_id and b.bar_size = ${BAR} and b.day = u.day and u.before is null`;
    const bars = await tx`
      update lab.bar b set open = u.before[1], high = u.before[2], low = u.before[3], close = u.before[4],
             volume = u.before[5], close_raw = u.before[6], volume_raw = u.before[7]
        from lab_undo u
       where b.instrument_id = u.instrument_id and b.bar_size = ${BAR} and b.day = u.day and u.before is not null`;
    // A company the Lab had no bar of before the copy goes whole, its later days too.
    await tx`
      create temp table lab_undo_new on commit drop as
      select distinct instrument_id from lab_undo u
       where not exists (select 1 from lab.bar b where b.instrument_id = u.instrument_id
                            and b.bar_size = ${BAR} and b.day <= ${since?.through ?? null}::date)`;
    for (const table of ['bar', 'feature', 'bar_state'])
      await tx`
        delete from lab.${tx(table)} where bar_size = ${BAR}
           and instrument_id in (select instrument_id from lab_undo_new)`;
    await tx`
      update lab.bar_state s set first_day = b.first, last_day = b.last, updated_at = now(),
             ml_from = case when s.ml_from <= ${since?.through ?? null}::date then null else s.ml_from end
        from (select instrument_id, min(day) as first, max(day) as last from lab.bar
               where bar_size = ${BAR} and instrument_id in (select instrument_id from lab_undo) group by 1) b
       where s.instrument_id = b.instrument_id and s.bar_size = ${BAR}`;
    if (since?.first) {
      const at = since.at;
      const through = since.through;
      // The first value kept since the switch, of days the first copy covered.
      await tx`
        update lab.feature f set v = p.v
          from (select distinct on (instrument_id, version, day) instrument_id, version, day, v
                  from lab.feature_prior
                 where bar_size = ${BAR} and replaced_at >= ${at}::timestamptz and day <= ${through}::date
                 order by instrument_id, version, day, replaced_at) p
         where f.instrument_id = p.instrument_id and f.bar_size = ${BAR} and f.version = p.version
           and f.day = p.day and f.instrument_id not in (select instrument_id from lab_undo_again)`;
      await tx`
        delete from lab.feature f using lab_undo u
         where f.instrument_id = u.instrument_id and f.bar_size = ${BAR} and f.day = u.day and u.before is null`;
      await restoreMl(tx, at, through);
      await marks.ranks(tx, since.first);
    }
    await tx`update lab.bar_copy set undone_at = now() where undone_at is null`;
    return { bars: bars.count, again: again.length };
  });
  log?.(
    `lab bars from the store: off; ${n(done.bars)} bars as before the switch, ${done.again} histories will be downloaded again`,
  );
}

/** ml_v1 rows and labels back to what they were at the switch; the ones they replace are kept too. */
async function restoreMl(tx: postgres.Sql, at: string, through: string): Promise<void> {
  const reason = 'bars from the market store switched off';
  await tx`
    create temp table lab_undo_ml on commit drop as
    select distinct on (version, instrument_id, day) version, instrument_id, day, revision, v
      from lab.ml_feature_prior p
     where replaced_at >= ${at}::timestamptz and day <= ${through}::date
       and instrument_id not in (select instrument_id from lab_undo_again)
       -- A day the copy brought had a row before only where one was kept for that reason.
       and (reason = ${NO_BAR} or not exists (select 1 from lab_undo u
             where u.instrument_id = p.instrument_id and u.day = p.day and u.before is null))
     order by version, instrument_id, day, replaced_at`;
  await tx`
    insert into lab.ml_feature_prior (version, instrument_id, day, revision, v, reason)
    select f.version, f.instrument_id, f.day, f.revision, f.v, ${reason}
      from lab.ml_feature f join lab_undo_ml p using (version, instrument_id, day)
     where f.v is distinct from p.v`;
  await tx`
    update lab.ml_feature f set v = p.v, revision = f.revision + 1 from lab_undo_ml p
     where f.version = p.version and f.instrument_id = p.instrument_id and f.day = p.day
       and f.v is distinct from p.v`;
  await tx`
    delete from lab.ml_feature f using lab_undo u
     where f.instrument_id = u.instrument_id and f.day = u.day and u.before is null
       and not exists (select 1 from lab_undo_ml p where p.version = f.version
                          and p.instrument_id = f.instrument_id and p.day = f.day)`;
  // Rows dropped while the copy was on, because their day has no bar, come back.
  await tx`
    insert into lab.ml_feature (version, instrument_id, day, v, revision)
    select version, instrument_id, day, v, revision from lab_undo_ml
    on conflict do nothing`;
  await tx`
    create temp table lab_undo_label on commit drop as
    select distinct on (version, instrument_id, day) * from lab.ml_label_prior
     where replaced_at >= ${at}::timestamptz and day <= ${through}::date
       and instrument_id not in (select instrument_id from lab_undo_again)
     order by version, instrument_id, day, replaced_at`;
  await tx`
    insert into lab.ml_label_prior (version, instrument_id, day, y_fwd_ret_5, y_fwd_ret_10,
      y_hit_up3_dn3_10, label_end_5, label_end_10, reason)
    select l.version, l.instrument_id, l.day, l.y_fwd_ret_5, l.y_fwd_ret_10, l.y_hit_up3_dn3_10,
           l.label_end_5, l.label_end_10, ${reason}
      from lab.ml_label l join lab_undo_label p using (version, instrument_id, day)`;
  await tx`
    delete from lab.ml_label l using lab_undo u
     where l.instrument_id = u.instrument_id and l.day = u.day and u.before is null`;
  await tx`
    insert into lab.ml_label (version, instrument_id, day, y_fwd_ret_5, y_fwd_ret_10,
      y_hit_up3_dn3_10, label_end_5, label_end_10)
    select version, instrument_id, day, y_fwd_ret_5, y_fwd_ret_10, y_hit_up3_dn3_10, label_end_5, label_end_10
      from lab_undo_label
    on conflict (version, instrument_id, day) do update set y_fwd_ret_5 = excluded.y_fwd_ret_5,
      y_fwd_ret_10 = excluded.y_fwd_ret_10, y_hit_up3_dn3_10 = excluded.y_hit_up3_dn3_10,
      label_end_5 = excluded.label_end_5, label_end_10 = excluded.label_end_10`;
}

/** The days of a stock whose copied prices a fresh download has just replaced, once. */
export async function undoneDays(tx: postgres.Sql, id: string): Promise<string[]> {
  const rows = await tx<{ day: string }[]>`
    select distinct day::text from lab.bar_prior
     where instrument_id = ${id}::uuid and bar_size = ${BAR} and undo = 'pending' order by 1`;
  if (rows.length)
    await tx`
      update lab.bar_prior set undo = 'done'
       where instrument_id = ${id}::uuid and bar_size = ${BAR} and undo = 'pending'`;
  return rows.map((r) => r.day);
}

/** The status's check while the copy is on. */
export async function copyCheck(
  sql: postgres.Sql,
  settings: LabCopySettings,
  error: string | null,
): Promise<LabCheckResult | null> {
  if (!settings.on) return null;
  const last = await lastCopy(sql);
  const held = last?.held ?? [];
  const passed = !error && !!last && held.length === 0;
  const detail = error
    ? `The last copy failed; the companion's own bars are read: ${error}`
    : !last
      ? "Nothing copied from the market store yet; the companion's own bars are read."
      : held.length
        ? `Held, more days differ than allowed: ${held.map((h) => `${h.symbol} (${h.days})`).join(', ')}.`
        : `Bars through ${last.through} are the market store's version ${last.version}.`;
  return {
    id: 'bars_from_store',
    label: "Daily bars follow the Mac Studio's market store",
    passed,
    checked: last?.counts.bars ?? 0,
    detail: detail.slice(0, 380),
  };
}
