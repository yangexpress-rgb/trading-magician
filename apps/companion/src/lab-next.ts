/**
 * The shared "what happened next" tables of "After an event I choose" (design v3 §6, N969).
 *
 * One table per bar size, lab.next_1d and lab.next_1h: one row per instrument and bar with what
 * its price did after that bar, from the next bar's open (@tm/domain labNextRow). Beside each, a
 * small basket table, lab.next_basket_1d and lab.next_basket_1h: the members' average per bar,
 * for runs watched on every stock and for the "average stock" yardstick.
 *
 * Every row carries the day its window ends; a search run reads only rows whose window ends
 * inside its search period.
 *
 * Refresh: an instrument is worked out again from the first year whose bars changed (a new
 * session, a corrected close, a dividend that re-adjusted the history), starting 21 bars before
 * that year so the rows whose window reaches into it come out again too. Daily bars are compared
 * by a print of each instrument-year in lab.bar; hourly ones by the time their stock-year was
 * laid out in lab.bar_state_1h. The basket is worked out again from the first day any of its
 * rows changed, or in full when the member list changed.
 */
import type postgres from 'postgres';
import {
  LAB_NEXT_BARS,
  LAB_NEXT_COLUMNS,
  LAB_NEXT_VERSION,
  labNextRows,
  longGapsAhead,
} from '@tm/domain';

export type LabNextBar = '1d' | '1h';
export const LAB_NEXT_BAR_SIZES: readonly LabNextBar[] = ['1d', '1h'];
const GROUP = 'sp500';

export const nextTable = (bar: LabNextBar) => `lab.next_${bar}`;
export const basketTable = (bar: LabNextBar) => `lab.next_basket_${bar}`;

const valueColumns = LAB_NEXT_COLUMNS.map((c) =>
  c.startsWith('t') ? `${c} smallint` : `${c} real NOT NULL`,
).join(',\n     ');
const basketColumns = LAB_NEXT_COLUMNS.map((c) => `${c} real`).join(',\n     ');

export function labNextSchema(bar: LabNextBar): string[] {
  return [
    `CREATE TABLE IF NOT EXISTS ${nextTable(bar)} (
     instrument_id uuid NOT NULL,
     day date NOT NULL,
     slot smallint NOT NULL,
     window_end date NOT NULL,
     ${valueColumns},
     PRIMARY KEY (instrument_id, day, slot)
   )`,
    `CREATE INDEX IF NOT EXISTS lab_next_${bar}_day_idx ON ${nextTable(bar)} (day, slot)`,
    // The members' average per bar; the bars until a level hold the share that reached it in 20 bars.
    `CREATE TABLE IF NOT EXISTS ${basketTable(bar)} (
     day date NOT NULL,
     slot smallint NOT NULL,
     window_end date NOT NULL,
     members integer NOT NULL,
     ${basketColumns},
     PRIMARY KEY (day, slot)
   )`,
  ];
}

export const LAB_NEXT_SCHEMA = [
  ...LAB_NEXT_BAR_SIZES.flatMap(labNextSchema),
  `CREATE TABLE IF NOT EXISTS lab.next_state (
     bar text NOT NULL,
     instrument_id uuid NOT NULL,
     year integer NOT NULL,
     print text NOT NULL,
     built_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (bar, instrument_id, year)
   )`,
  `CREATE TABLE IF NOT EXISTS lab.next_refresh (
     bar text PRIMARY KEY,
     version integer NOT NULL,
     members text,
     result jsonb,
     done_at timestamptz NOT NULL DEFAULT now()
   )`,
];

/** What each instrument-year's bars are, as of now: a change means its rows are worked out again. */
async function prints(
  sql: postgres.Sql,
  bar: LabNextBar,
): Promise<Map<string, Map<number, string>>> {
  const rows =
    bar === '1d'
      ? await sql<{ id: string; year: number; p: string }[]>`
          select instrument_id::text as id, extract(year from day)::int as year,
                 md5(string_agg(day::text || ':' || open::text || ':' || high::text || ':' ||
                     low::text || ':' || close::text, ',' order by day)) as p
            from lab.bar where bar_size = '1d' group by 1, 2`
      : await sql<{ id: string; year: number; p: string }[]>`
          select instrument_id::text as id, year,
                 built_at::text || ':' || bars::text || ':' || coalesce(factors, '') as p
            from lab.bar_state_1h where bars > 0`.catch(() => []);
  const out = new Map<string, Map<number, string>>();
  for (const r of rows) {
    const m = out.get(r.id) ?? new Map<number, string>();
    m.set(r.year, r.p);
    out.set(r.id, m);
  }
  return out;
}

interface Bars {
  day: string[];
  slot: number[];
  open: Float64Array;
  high: Float64Array;
  low: Float64Array;
  close: Float64Array;
}

async function barsOf(sql: postgres.Sql, bar: LabNextBar, id: string): Promise<Bars> {
  const rows =
    bar === '1d'
      ? await sql<{ day: string; slot: number; o: number; h: number; l: number; c: number }[]>`
          select day::text as day, 0 as slot, open as o, high as h, low as l, close as c
            from lab.bar where instrument_id = ${id}::uuid and bar_size = '1d' order by day`
      : await sql<{ day: string; slot: number; o: number; h: number; l: number; c: number }[]>`
          select day::text as day, slot, open as o, high as h, low as l, close as c
            from lab.bar_1h where instrument_id = ${id}::uuid order by ts`;
  const n = rows.length;
  const b: Bars = {
    day: new Array<string>(n),
    slot: new Array<number>(n),
    open: new Float64Array(n),
    high: new Float64Array(n),
    low: new Float64Array(n),
    close: new Float64Array(n),
  };
  rows.forEach((r, i) => {
    b.day[i] = r.day;
    b.slot[i] = r.slot;
    b.open[i] = r.o;
    b.high[i] = r.h;
    b.low[i] = r.l;
    b.close[i] = r.c;
  });
  return b;
}

/** The first year whose print differs from the one the rows were built from, or null. */
export function firstChangedYear(
  now: ReadonlyMap<number, string>,
  built: ReadonlyMap<number, string>,
): number | null {
  let first: number | null = null;
  for (const y of new Set([...now.keys(), ...built.keys()]))
    if (now.get(y) !== built.get(y) && (first === null || y < first)) first = y;
  return first;
}

/**
 * The first bar whose row can change when bars from `year` on changed: 21 bars before the
 * year's first bar, since a row reads the 20 bars after it.
 */
export function rebuildFrom(days: readonly string[], year: number): number {
  const first = days.findIndex((d) => Number(d.slice(0, 4)) >= year);
  if (first < 0) return Math.max(0, days.length - LAB_NEXT_BARS - 1);
  return Math.max(0, first - LAB_NEXT_BARS - 1);
}

export interface LabNextResult {
  bar: LabNextBar;
  instruments: number;
  rebuilt: number;
  rows: number;
  basketFrom: string | null;
  basketRows: number;
  seconds: number;
}

/** Writes one instrument's rows from bar `from` on; returns the first day rewritten and the rows. */
async function writeInstrument(
  sql: postgres.Sql,
  bar: LabNextBar,
  id: string,
  year: number | 'all',
): Promise<{ firstDay: string | null; rows: number }> {
  const b = await barsOf(sql, bar, id);
  const from = year === 'all' ? 0 : rebuildFrom(b.day, year);
  const gaps = longGapsAhead(b.day);
  const rows = labNextRows({ open: b.open, high: b.high, low: b.low, close: b.close, gaps }).filter(
    (r) => r.index >= from,
  );
  const firstDay = b.day[from] ?? null;
  const firstSlot = b.slot[from] ?? 0;
  await sql.begin(async (tx) => {
    if (year === 'all' || firstDay === null)
      await tx`delete from ${tx.unsafe(nextTable(bar))} where instrument_id = ${id}::uuid`;
    else
      await tx`
        delete from ${tx.unsafe(nextTable(bar))}
         where instrument_id = ${id}::uuid and (day, slot) >= (${firstDay}::date, ${firstSlot})`;
    for (let i = 0; i < rows.length; i += 2_000) {
      const part = rows.slice(i, i + 2_000).map((r) => {
        const o: Record<string, unknown> = {
          instrument_id: id,
          day: b.day[r.index],
          slot: b.slot[r.index],
          window_end: b.day[r.endIndex],
        };
        LAB_NEXT_COLUMNS.forEach((c, j) => (o[c] = r.values[j]));
        return o;
      });
      await tx`insert into ${tx.unsafe(nextTable(bar))} ${tx(part)}`;
    }
  });
  return { firstDay: year === 'all' ? null : firstDay, rows: rows.length };
}

/** The member list as it stands: any change works the whole basket out again. */
async function membersPrint(sql: postgres.Sql): Promise<string> {
  const [r] = await sql<{ p: string | null }[]>`
    select md5(string_agg(instrument_id::text || ':' || from_date::text || ':' ||
           coalesce(to_date::text, ''), ',' order by instrument_id, from_date)) as p
      from lab.pattern_membership where group_id = ${GROUP} and instrument_id is not null`;
  return r?.p ?? '';
}

/** Works the basket out again from `from` on (all of it when null). */
async function writeBasket(
  sql: postgres.Sql,
  bar: LabNextBar,
  from: string | null,
): Promise<number> {
  const avgs = LAB_NEXT_COLUMNS.map((c) =>
    c.startsWith('t')
      ? `avg((n.${c} is not null)::int)::real as ${c}`
      : `avg(n.${c})::real as ${c}`,
  ).join(', ');
  const since = from ? `and n.day >= '${from}'::date` : '';
  if (from && !/^\d{4}-\d{2}-\d{2}$/.test(from)) throw new Error(`not a day: ${from}`);
  return sql.begin(async (tx) => {
    await tx.unsafe(
      `delete from ${basketTable(bar)} ${from ? `where day >= '${from}'::date` : ''}`,
    );
    const r = await tx.unsafe(`
      insert into ${basketTable(bar)} (day, slot, window_end, members, ${LAB_NEXT_COLUMNS.join(', ')})
      select n.day, n.slot, max(n.window_end), count(*)::int, ${avgs}
        from ${nextTable(bar)} n
       where exists (select 1 from lab.pattern_membership p
                      where p.group_id = '${GROUP}' and p.instrument_id = n.instrument_id
                        and p.from_date <= n.day and (p.to_date is null or p.to_date > n.day))
             ${since}
       group by n.day, n.slot`);
    return r.count;
  });
}

/**
 * Brings one bar size's tables up to date (see the module's note). `only` limits the build to
 * some instruments (tests and trials); a full build passes `all`.
 */
export async function refreshLabNext(
  sql: postgres.Sql,
  bar: LabNextBar,
  options: { all?: boolean; only?: readonly string[]; log?: (line: string) => void } = {},
): Promise<LabNextResult> {
  const started = Date.now();
  for (const ddl of LAB_NEXT_SCHEMA) await sql.unsafe(ddl);
  const log = options.log ?? (() => undefined);
  const [state] = await sql<{ version: number; members: string | null }[]>`
    select version, members from lab.next_refresh where bar = ${bar}`;
  // A new version of the measures builds every row again.
  const all = options.all === true || (state !== undefined && state.version !== LAB_NEXT_VERSION);
  const now = await prints(sql, bar);
  const builtRows = await sql<{ id: string; year: number; print: string }[]>`
    select instrument_id::text as id, year, print from lab.next_state where bar = ${bar}`;
  const built = new Map<string, Map<number, string>>();
  for (const r of builtRows) {
    const m = built.get(r.id) ?? new Map<number, string>();
    m.set(r.year, r.print);
    built.set(r.id, m);
  }
  const ids = [...new Set([...now.keys(), ...built.keys()])]
    .filter((id) => !options.only || options.only.includes(id))
    .sort();
  const result: LabNextResult = {
    bar,
    instruments: ids.length,
    rebuilt: 0,
    rows: 0,
    basketFrom: null,
    basketRows: 0,
    seconds: 0,
  };
  let basketFrom: string | null | undefined;
  for (const id of ids) {
    const mine = now.get(id) ?? new Map<number, string>();
    const year = all ? 'all' : firstChangedYear(mine, built.get(id) ?? new Map());
    if (year === null) continue;
    const w = await writeInstrument(sql, bar, id, year);
    await sql.begin(async (tx) => {
      await tx`delete from lab.next_state where bar = ${bar} and instrument_id = ${id}::uuid`;
      const states = [...mine].map(([y, print]) => ({ bar, instrument_id: id, year: y, print }));
      if (states.length) await tx`insert into lab.next_state ${tx(states)}`;
    });
    result.rebuilt++;
    result.rows += w.rows;
    if (w.firstDay === null) basketFrom = null;
    else if (basketFrom !== null && (basketFrom === undefined || w.firstDay < basketFrom))
      basketFrom = w.firstDay;
    if (result.rebuilt % 100 === 0)
      log(`lab next ${bar}: ${result.rebuilt} instruments worked out`);
  }
  const members = await membersPrint(sql);
  if (state?.members !== members || all) basketFrom = null;
  if (basketFrom !== undefined) {
    result.basketRows = await writeBasket(sql, bar, basketFrom);
    result.basketFrom = basketFrom;
  }
  result.seconds = Math.round((Date.now() - started) / 100) / 10;
  await sql`
    insert into lab.next_refresh (bar, version, members, result, done_at)
    values (${bar}, ${LAB_NEXT_VERSION}, ${members}, ${JSON.stringify(result)}::text::jsonb, now())
    on conflict (bar) do update set version = excluded.version, members = excluded.members,
      result = excluded.result, done_at = excluded.done_at`;
  return result;
}

/**
 * Which bar sizes the nightly job owes a refresh: never built, a copy of the daily bars newer
 * than the last refresh (day), or a stock-year of hourly bars laid out after it (hour). Hourly
 * rows wait until some hourly bars are there.
 */
export async function labNextDue(sql: postgres.Sql): Promise<LabNextBar[]> {
  for (const ddl of LAB_NEXT_SCHEMA) await sql.unsafe(ddl);
  const [d] = await sql<{ day: boolean; hour: boolean }[]>`
    with r as (select bar, version, done_at from lab.next_refresh)
    select
      (exists (select 1 from lab.bar where bar_size = '1d') and coalesce(
        (select r.version <> ${LAB_NEXT_VERSION} or r.done_at < (select max(applied_at) from lab.bar_copy)
           from r where r.bar = '1d'), true)) as day,
      (to_regclass('lab.bar_state_1h') is not null) as hour`;
  const due: LabNextBar[] = d?.day ? ['1d'] : [];
  if (d?.hour) {
    const [h] = await sql<{ due: boolean }[]>`
      select exists (select 1 from lab.bar_state_1h where bars > 0) and coalesce(
        (select r.version <> ${LAB_NEXT_VERSION} or r.done_at < (select max(built_at) from lab.bar_state_1h)
           from lab.next_refresh r where r.bar = '1h'), true) as due`;
    if (h?.due) due.push('1h');
  }
  return due;
}
