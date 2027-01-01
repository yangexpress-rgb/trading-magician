import { LAB_DEFAULT_OBJECTIVE, type LabEventSource, type LabRunSpec } from '@tm/domain';
import postgres from 'postgres';
import { LAB_SCHEMA } from './lab';
import { rng } from './lab-event-score';
import { LAB_EVENT_PARITY_EVENTS, runLabEvent } from './lab-events';
import type { LabRunReporter } from './lab-runs';
import { COMPANION_SCHEMA } from './store';

/**
 * The known-answer check of "After an event I choose" (design v3 §9; reported, not a gate,
 * N977): on a copy of Pattern Lab's daily bars, an effect is planted after the event (a rise
 * over the window) for QQQ and for each member, and the run's own code must find it; planted
 * after other days of the same years instead, it must not. The live store is only read; the copy
 * is a database of its own, made and dropped by this check.
 *
 * Planted after other days (N993): the real rule may have a small effect of its own, which a
 * fair scorer rightly finds (each stock lower three sessions in a row: +0.11%/+0.07% on real
 * bars, Jan 1 2027). So that trial is judged against the same events with nothing planted: it is
 * "found" only if planting on other days lifts the event's difference against both yardsticks by
 * at least LAB_KNOWN_DECOY_LIFT over that unplanted run.
 */

export const LAB_KNOWN_EFFECT = 0.02;
/** A quarter of the planted effect: the lift over the unplanted run that counts as found (N993). */
export const LAB_KNOWN_DECOY_LIFT = LAB_KNOWN_EFFECT / 4;

export interface LabKnownTrial {
  name: string;
  planted: 'after the events' | 'after other days';
  events: number;
  verdict: string;
  /** The first yardstick's difference and whether it passed; the second's likewise. */
  first: { diff: number | null; pass: boolean } | null;
  second: { diff: number | null; pass: boolean } | null;
  /** The same events with nothing planted: each yardstick's difference (N993). */
  unplanted: { first: number | null; second: number | null };
  /** Planted less unplanted, on each yardstick. */
  lift: { first: number | null; second: number | null };
  /**
   * Found. Planted after the events: holds up against both yardsticks. Planted after other days:
   * lifts both yardsticks' differences by at least LAB_KNOWN_DECOY_LIFT over the unplanted run.
   */
  found: boolean;
  expected: boolean;
  seconds: number;
}

const quiet: LabRunReporter = {
  stage: async () => undefined,
  progress: async () => undefined,
  signal: new AbortController().signal,
};

function specOf(source: LabEventSource, from: string, to: string): LabRunSpec {
  return {
    id: '00000000-0000-4000-8000-00000000ca11',
    runNo: 1,
    objective: {
      ...LAB_DEFAULT_OBJECTIVE,
      win: { kind: 'spike', movePct: 3, bars: 10 },
      searchFrom: from,
      searchTo: to,
      source,
    },
    lockbox: { from: '2025-01-02', to: '2025-12-31', committedAt: new Date().toISOString() },
    seed: 1,
    trialCap: 1,
    maxConditions: 1,
    requestedAt: new Date().toISOString(),
  };
}

/** Copies what an event run reads into a database of its own. */
async function copyInto(live: postgres.Sql, copy: postgres.Sql, log: (l: string) => void) {
  for (const ddl of [...COMPANION_SCHEMA, ...LAB_SCHEMA]) await copy.unsafe(ddl);
  // Members as a plain table: the copy needs their periods, not how they were chosen.
  await copy.unsafe('DROP VIEW IF EXISTS lab.pattern_membership CASCADE');
  await copy.unsafe(`CREATE TABLE lab.pattern_membership (
    group_id text, symbol text, instrument_id uuid, from_date date, to_date date)`);
  const plain = async (table: string, query: postgres.PendingQuery<postgres.Row[]>) => {
    const rows = await query;
    // At most 65,534 parameters a statement: a few hundred rows of a wide table.
    const per = Math.max(1, Math.floor(30_000 / Math.max(1, Object.keys(rows[0] ?? {}).length)));
    for (let i = 0; i < rows.length; i += per)
      await copy`insert into ${copy(table)} ${copy(rows.slice(i, i + per) as never)}`;
    return rows.length;
  };
  await plain(
    'lab.pattern_membership',
    live`select group_id, symbol, instrument_id, from_date, to_date from lab.pattern_membership`,
  );
  await plain('companion.instrument', live`select * from companion.instrument`);
  await plain('lab.context_symbol', live`select * from lab.context_symbol`);
  let bars = 0;
  for await (const chunk of live`select * from lab.bar where bar_size = '1d'`.cursor(20_000)) {
    for (let i = 0; i < chunk.length; i += 5_000)
      await copy`insert into lab.bar ${copy(chunk.slice(i, i + 5_000) as never)}`;
    bars += chunk.length;
  }
  log(`lab known answer: copied ${bars} daily bars`);
  const span = (sql: postgres.Sql) =>
    sql<{ a: string; b: string; n: string }[]>`
      select min(day)::text as a, max(day)::text as b, count(distinct day)::text as n
        from lab.bar where bar_size = '1d'`;
  const [l] = await span(live);
  const [c] = await span(copy);
  if (l?.a !== c?.a || l?.b !== c?.b || l?.n !== c?.n)
    throw new Error(
      `The copy's days differ from the store's (${c?.a}..${c?.b}, ${c?.n} days against ${l?.a}..${l?.b}, ${l?.n}).`,
    );
  await copy.unsafe('CREATE TABLE lab.bar_orig AS SELECT * FROM lab.bar');
}

/** Puts the copy's bars back as copied. */
async function restore(copy: postgres.Sql) {
  await copy.unsafe('TRUNCATE lab.bar');
  await copy.unsafe('INSERT INTO lab.bar SELECT * FROM lab.bar_orig');
}

/**
 * Raises each instrument's prices after the given bars: a ramp of `effect` over the window from
 * the next bar, given back after the bar whose open fills the window's exit (the bars' own moves are unchanged
 * elsewhere, and the event bar's own closes are not touched).
 */
async function plant(
  copy: postgres.Sql,
  at: ReadonlyMap<string, string[]>,
  window: number,
  effect: number,
) {
  for (const [id, days] of at) {
    const rows = await copy<{ day: string }[]>`
      select day::text as day from lab.bar where instrument_id = ${id}::uuid and bar_size = '1d'
       order by day`;
    const index = new Map(rows.map((r, i) => [r.day, i]));
    const add = new Float64Array(rows.length);
    for (const d of days) {
      const t = index.get(d);
      if (t === undefined) continue;
      // Inside the window only, through the bar whose open fills its exit (t + window + 1), then
      // given back: a step kept for good lifts every later window that overlaps it, and on one
      // series those are the yardstick's own bars (the QQQ miss of Dec 31).
      for (let i = t + 1; i <= Math.min(t + window + 1, rows.length - 1); i++)
        add[i] = (add[i] as number) + effect * Math.min(1, (i - t) / window);
    }
    const factors = rows
      .map((r, i) => ({ day: r.day, k: Math.exp(add[i] as number) }))
      .filter((x) => x.k !== 1);
    for (let i = 0; i < factors.length; i += 2_000) {
      const part = factors.slice(i, i + 2_000);
      await copy`
        update lab.bar b set open = b.open * x.k, high = b.high * x.k, low = b.low * x.k,
               close = b.close * x.k
          from (select unnest(${copy.array(part.map((p) => p.day))}::date[]) as day,
                       unnest(${copy.array(part.map((p) => p.k))}::float8[]) as k) x
         where b.instrument_id = ${id}::uuid and b.bar_size = '1d' and b.day = x.day`;
    }
  }
}

/** The event bars a run marks, by instrument id. */
async function eventDays(copy: postgres.Sql, spec: LabRunSpec) {
  const out = new Map<string, string[]>();
  await runLabEvent(copy, spec, quiet, Date.now, {
    noWhy: true,
    onEvent: (_symbol, key, _move, id) => out.set(id, [...(out.get(id) ?? []), key]),
  });
  return out;
}

/** The same number of bars in the same years, away from the events, chosen at random. */
async function otherDays(copy: postgres.Sql, events: ReadonlyMap<string, string[]>, seed: number) {
  const r = rng(seed);
  const out = new Map<string, string[]>();
  for (const [id, days] of events) {
    const all = (
      await copy<{ day: string }[]>`
        select day::text as day from lab.bar where instrument_id = ${id}::uuid and bar_size = '1d'
         order by day`
    ).map((x) => x.day);
    const taken = new Set(days);
    const near = new Set<number>();
    all.forEach((d, i) => {
      if (taken.has(d)) for (let k = i - 10; k <= i + 10; k++) near.add(k);
    });
    const byYear = new Map<string, number[]>();
    all.forEach((d, i) => {
      if (near.has(i)) return;
      const y = d.slice(0, 4);
      byYear.set(y, [...(byYear.get(y) ?? []), i]);
    });
    const pick: string[] = [];
    for (const d of days) {
      const pool = byYear.get(d.slice(0, 4)) ?? [];
      if (pool.length) pick.push(all[pool[Math.floor(r() * pool.length)] as number] as string);
    }
    out.set(id, pick);
  }
  return out;
}

export async function labEventKnownAnswer(
  live: postgres.Sql,
  liveUrl: string,
  options: { from?: string; to?: string; log?: (line: string) => void } = {},
): Promise<LabKnownTrial[]> {
  const log = options.log ?? (() => undefined);
  const from = options.from ?? '2016-01-04';
  const to = options.to ?? '2024-12-31';
  const name = `tm_lab_known_${Date.now()}`;
  await live.unsafe(`CREATE DATABASE ${name}`);
  const copy = postgres(liveUrl.replace(/\/[^/]*$/, `/${name}`), {
    max: 1,
    onnotice: () => undefined,
    // A date read from the live store comes back as UTC midnight; written in New York time it
    // would land a day early (the Studio's first runs of Dec 31 read every bar shifted).
    connection: { TimeZone: 'UTC' },
  });
  const trials: LabKnownTrial[] = [];
  try {
    await copyInto(live, copy, log);
    const [qqq, each] = Object.values(LAB_EVENT_PARITY_EVENTS) as [LabEventSource, LabEventSource];
    for (const [label, source] of [
      ['QQQ lower three sessions in a row, watched on QQQ', qqq],
      ['each stock lower three sessions in a row, watched on itself', each],
    ] as const) {
      const spec = specOf(source, from, to);
      const events = await eventDays(copy, spec);
      const fixedEvents = new Map([...events].map(([id, days]) => [id, new Set(days)]));
      // The rule's own effect, with nothing planted (N993).
      const base = await runLabEvent(copy, spec, quiet, Date.now, { noWhy: true, fixedEvents });
      const [ba, bb] = base.screen?.yardsticks ?? [];
      const unplanted = { first: ba?.diff ?? null, second: bb?.diff ?? null };
      log(
        `lab known answer: ${label}, nothing planted: ${unplanted.first ?? '–'} / ${unplanted.second ?? '–'}`,
      );
      for (const [planted, at] of [
        ['after the events', events],
        ['after other days', await otherDays(copy, events, 7)],
      ] as const) {
        const started = Date.now();
        await plant(copy, at, 10, LAB_KNOWN_EFFECT);
        // Scored on the events as marked before the planting: a planted rise moves the closes
        // that make later events, and on one series most of the run's events would otherwise be
        // other days than those planted after (76 -> 59 for QQQ on Dec 31).
        const r = await runLabEvent(copy, spec, quiet, Date.now, { noWhy: true, fixedEvents });
        const [a, b] = r.screen?.yardsticks ?? [];
        const minus = (x: number | null | undefined, y: number | null) =>
          x === null || x === undefined || y === null ? null : x - y;
        const lift = {
          first: minus(a?.diff, unplanted.first),
          second: minus(b?.diff, unplanted.second),
        };
        const found =
          planted === 'after the events'
            ? !!a?.pass && !!b?.pass
            : (lift.first ?? 0) >= LAB_KNOWN_DECOY_LIFT &&
              (lift.second ?? 0) >= LAB_KNOWN_DECOY_LIFT;
        trials.push({
          name: label,
          planted,
          events: r.count.apart,
          verdict: r.verdict.text,
          first: a ? { diff: a.diff, pass: a.pass } : null,
          second: b ? { diff: b.diff, pass: b.pass } : null,
          unplanted,
          lift,
          found,
          expected: planted === 'after the events',
          seconds: Math.round((Date.now() - started) / 1000),
        });
        log(`lab known answer: ${label}, planted ${planted}: found ${found ? 'yes' : 'no'}`);
        await restore(copy);
      }
    }
  } finally {
    await copy.end({ timeout: 5 });
    await live.unsafe(`DROP DATABASE IF EXISTS ${name}`);
  }
  return trials;
}
