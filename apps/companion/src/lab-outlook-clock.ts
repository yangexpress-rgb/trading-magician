import {
  isTradingDay,
  ML_OUTLOOK_CROSS_ASSET,
  nextTradingDay,
  nyDate,
  regularSession,
} from '@tm/domain';
import { spawn } from 'node:child_process';
import type postgres from 'postgres';
import { expectedLastDay } from './lab';
import { fetchIndexSeries, officialSeriesMissing, type IndexSeriesResult } from './lab-index';
import {
  ensureOutlookSchema,
  freezeSnapshot,
  PRECLOSE_BEFORE_CLOSE_MIN,
  noteMissed,
  priorTradingDay,
  recordOutcome,
  syncOutlookServer,
  type OutlookDeps,
} from './lab-outlook';
import type { OutlookSnapshot } from '@tm/domain';

/**
 * The index outlook's clock on the ML host (spec §4, §9; readings 28 to 30, 62;
 * owner, 2026-12-18): it makes the pre-open snapshot from 09:10 and the overnight
 * number at 15:50 New York (12:50 on a half day; owner, 2026-12-23) on trading days,
 * logs when each of the next day's inputs first arrived, records what each
 * finished session did, holds the Mac awake over the trading day, and notes
 * every snapshot that was not frozen in time with the reason. The evening
 * snapshot at 21:30 stopped after the one for 2026-12-28 (reading 64).
 *
 * It runs beside the companion's job loop, not in it: that loop runs one job
 * at a time and a long one (a first load of bars, a model run) would hold a
 * snapshot past its hour. A tick is cheap when nothing is due.
 */

/** How often the clock looks at the time. */
export const CLOCK_TICK_MS = 30_000;

/** New York minutes around a session that the clock works to. */
export const OUTLOOK_CLOCK = {
  /** The pre-open snapshot is due this long before the open (09:10). */
  preopenBeforeOpenMin: 20,
  /**
   * Until this long before the open (09:20) the pre-open run waits for a late SPX, NDX or VIX
   * close; from then on it goes out without it, with time left to try again (reading 64).
   */
  preopenWaitUntilBeforeOpenMin: 10,
  /**
   * The publishers' SPX, NDX, VIX and SKEW files are fetched while one is not held, every 15
   * minutes, the night after a session (21:00 to 02:00 New York, minutes after its open: SPX, VIX
   * and SKEW are posted by about 21:50, NDX near midnight) and again before the next pre-open run
   * (07:00 to 09:10, minutes before that open; reading 64).
   */
  filesNightAfterOpenMin: [690, 990],
  filesMorningBeforeOpenMin: [150, 20],
  filesRetryMin: 15,
  /** The overnight number for the next session is due this long before the close (15:50, 12:50 on a half day). */
  precloseBeforeCloseMin: PRECLOSE_BEFORE_CLOSE_MIN,
  /** What finished sessions did is first recorded this long after the close (16:31). */
  outcomeAfterCloseMin: 31,
  /** A snapshot not ready is tried again this often while its hour lasts. */
  retryMin: 2,
  /** Once the Mac may sleep, an outcome still owed (or its official closes) is tried this often. */
  slowRetryMin: 15,
  /** The Mac is held awake from this long before the open (08:58). */
  awakeBeforeOpenMin: 32,
  /**
   * ... until the session is scored, at the latest this long after the open (21:45 New York;
   * owner, 2026-12-18).
   */
  awakeUntilAfterOpenMin: 735,
  /** Sessions looked back over for outcomes and misses after time offline. */
  lookbackSessions: 6,
  /** How often the record is compared with its newest backup copy. */
  backupMin: 5,
} as const;

/** The clock's own notes: when it last ran, and why a snapshot is still waiting. Not part of the record. */
export const LAB_OUTLOOK_CLOCK_SCHEMA = [
  // When each evening input was first held on this computer, per session (owner, 2026-12-18).
  `CREATE TABLE IF NOT EXISTS lab.outlook_input_arrival (
     day date NOT NULL,
     input text NOT NULL,
     held_at timestamptz NOT NULL,
     PRIMARY KEY (day, input)
   )`,
  // Held already at the clock's first look after the companion started: when it arrived is
  // unknown (only that it was in by then), so the arrival report leaves such rows out (Mac, 2026-12-19).
  `ALTER TABLE lab.outlook_input_arrival ADD COLUMN IF NOT EXISTS after_start boolean NOT NULL DEFAULT false`,
  `CREATE TABLE IF NOT EXISTS lab.outlook_clock (
     id integer PRIMARY KEY CHECK (id = 1),
     started_at timestamptz NOT NULL,
     seen_at timestamptz NOT NULL,
     waiting jsonb NOT NULL DEFAULT '{}'::jsonb,
     enabled boolean NOT NULL DEFAULT false
   )`,
  // When the pre-close run first ran on this computer: no session before it is a miss.
  `ALTER TABLE lab.outlook_clock ADD COLUMN IF NOT EXISTS preclose_since timestamptz`,
];

const MIN = 60_000;
const at = (iso: string | undefined, minutes: number) =>
  iso ? Date.parse(iso) + minutes * MIN : NaN;

const nyTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York',
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

/**
 * The longest stretch the Mac is held awake on a trading day: from 08:58 to
 * 21:45 New York. The clock lets go earlier, once the session is scored. macOS
 * keeps one repeating wake time only (the 08:55 the owner set), so nothing could
 * wake it again for the runs at 15:50 and 16:31: it is kept from idling to sleep
 * in between. A closed lid still puts it to sleep.
 */
export function awakeWindow(now: Date): { from: number; until: number } | undefined {
  const session = regularSession(nyDate(now));
  if (!session) return undefined;
  const from = at(session.open, -OUTLOOK_CLOCK.awakeBeforeOpenMin);
  const until = at(session.open, OUTLOOK_CLOCK.awakeUntilAfterOpenMin);
  return now.getTime() >= from && now.getTime() < until ? { from, until } : undefined;
}

/**
 * Notes the first time each input dated the finished session `day` is held: every index series
 * dated `day` (a quote apart from the publisher's row), the FRED series dated the
 * session before, the six cross-asset ETFs' daily bars, and
 * each index's members' daily bars once every member has one. Returns the inputs noted now.
 */
export async function noteArrivals(
  sql: postgres.Sql,
  day: string,
  now: Date,
  afterStart = false,
): Promise<string[]> {
  let prior = addDay(day, -1);
  while (!isTradingDay(prior)) prior = addDay(prior, -1);
  const rows = await sql<{ input: string }[]>`
    select distinct series || case when source = 'quote' then '_quote' else '' end as input
      from lab.index_series where day = ${day}::date
    union
    select distinct series || '_prior' from lab.index_series
     where series in ('baa10y', 't10y2y') and day = ${prior}::date
    union
    select 'etf_bars' from lab.context_symbol c
      join lab.bar b on b.instrument_id = c.instrument_id and b.bar_size = '1d' and b.day = ${day}::date
     where c.symbol = any(${[...ML_OUTLOOK_CROSS_ASSET]}::text[])
    having count(distinct c.symbol) = ${ML_OUTLOOK_CROSS_ASSET.length}
    union
    select 'member_bars_' || m.group_id from lab.membership m
      left join lab.bar b on b.instrument_id = m.instrument_id and b.bar_size = '1d' and b.day = ${day}::date
     where m.group_id in ('sp500', 'ndx') and m.instrument_id is not null
       and m.from_date <= ${day}::date and (m.to_date is null or m.to_date > ${day}::date)
     group by m.group_id
    having count(*) = count(b.instrument_id)`;
  const inputs = rows.map((r) => r.input);
  if (!inputs.length) return [];
  const added = await sql<{ input: string }[]>`
    insert into lab.outlook_input_arrival (day, input, held_at, after_start)
    select ${day}::date, x, ${now.toISOString()}::timestamptz, ${afterStart}
      from unnest(${inputs}::text[]) as x
    on conflict do nothing
    returning input`;
  return added.map((r) => r.input);
}

/**
 * The last session the evening snapshot was made for (the run at 21:30 on 2026-12-24). The owner
 * stopped it from 2026-12-28 (reading 64): no session after this one owes one.
 */
export const EVENING_LAST_SESSION = '2026-12-28';

/** The two-week arrival log starts with the first session frozen at 21:30 (owner, 2026-12-18). */
export const ARRIVAL_LOG_FROM = '2026-12-21';

/** The official files the pre-open run needs from the evening before (reading 64). */
const OFFICIAL_FILES = ['spx', 'ndx', 'vix', 'skew'] as const;

export interface ArrivalDay {
  day: string;
  /** When the evening snapshot for the next session was frozen (New York), if it was. */
  frozenAt: string | null;
  /** Each input first held (New York HH:MM), or "in at start" when the companion had just started. */
  inputs: Record<string, string>;
  /** Per official file: held before the freeze (true), after it or never by now (false). */
  officialAtFreeze: Record<(typeof OFFICIAL_FILES)[number], boolean | null>;
  /** Per official file: held by the next pre-open run at 09:10; null while that is still to come. */
  officialAtPreopen: Record<(typeof OFFICIAL_FILES)[number], boolean | null>;
}

const nyClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

/**
 * The arrival log by session from `from`: when each evening input was first held, the freeze
 * time, and whether each official file (the publishers' SPX, NDX, VIX and SKEW rows) was in hand
 * at the freeze and at the next session's pre-open run. Rows first seen at the clock's first look after a start are shown as "in at start"
 * and never count as in hand at a known time. `officialAtFreeze` is null without a freeze.
 */
export async function arrivalLog(
  sql: postgres.Sql,
  from = ARRIVAL_LOG_FROM,
  now = new Date(),
): Promise<ArrivalDay[]> {
  const rows = await sql<
    { day: string; input: string; held_at: Date | string; after_start: boolean }[]
  >`
    select to_char(day, 'YYYY-MM-DD') as day, input, held_at, after_start
      from lab.outlook_input_arrival where day >= ${from}::date order by day, held_at, input`;
  const days = [...new Set(rows.map((r) => r.day))];
  const out: ArrivalDay[] = [];
  for (const day of days) {
    const [snap] = await sql<{ frozen_at: Date | string | null }[]>`
      select frozen_at from lab.outlook_snapshot
       where day = ${nextTradingDay(day)}::date and snapshot = 'close'`;
    const frozen = asDate(snap?.frozen_at);
    const mine = rows.filter((r) => r.day === day);
    const inputs: Record<string, string> = {};
    for (const r of mine) {
      const held = asDate(r.held_at);
      inputs[r.input] = r.after_start ? 'in at start' : held ? nyClock.format(held) : '?';
    }
    const officialAtFreeze = Object.fromEntries(
      OFFICIAL_FILES.map((name) => {
        if (!frozen) return [name, null];
        const r = mine.find((x) => x.input === name);
        const held = asDate(r?.held_at);
        // A row first seen after a start only counts when that look was itself before the freeze.
        return [name, !!held && held.getTime() <= frozen.getTime()];
      }),
    ) as ArrivalDay['officialAtFreeze'];
    const preopen = at(
      regularSession(nextTradingDay(day))?.open,
      -OUTLOOK_CLOCK.preopenBeforeOpenMin,
    );
    const officialAtPreopen = Object.fromEntries(
      OFFICIAL_FILES.map((name) => {
        const held = asDate(mine.find((x) => x.input === name)?.held_at)?.getTime();
        return [
          name,
          held !== undefined && held <= preopen ? true : now.getTime() < preopen ? null : false,
        ];
      }),
    ) as ArrivalDay['officialAtPreopen'];
    out.push({
      day,
      frozenAt: frozen ? nyClock.format(frozen) : null,
      inputs,
      officialAtFreeze,
      officialAtPreopen,
    });
  }
  return out;
}

const addDay = (day: string, n: number) =>
  new Date(Date.parse(`${day}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** Keeps this computer from sleeping for `seconds`; returns how to let go early. */
export type HoldAwake = (seconds: number) => { stop: () => void };

/** macOS: `caffeinate` for the stretch, ending by itself. Elsewhere nothing is held. */
export const caffeinate: HoldAwake = (seconds) => {
  if (process.platform !== 'darwin') return { stop: () => undefined };
  // -i: no idle sleep; -s: no system sleep on mains power. A closed lid still sleeps.
  const child = spawn('/usr/bin/caffeinate', ['-i', '-s', '-t', String(Math.ceil(seconds))], {
    stdio: 'ignore',
  });
  child.on('error', () => undefined);
  return { stop: () => void child.kill() };
};

export interface OutlookClockDeps extends OutlookDeps {
  holdAwake?: HoldAwake;
  /** Reads the publishers' files, all or only those named (tests pass a stand-in). */
  readFiles?: (sql: postgres.Sql, only?: readonly string[]) => Promise<IndexSeriesResult[]>;
  /** Copies the daily record to the backup folder when it has changed (outlook-backup.ts). */
  backup?: () => Promise<{ status: string; note: string }>;
}

export interface OutlookClockState {
  /** Whether the server answers this computer's outlook requests: undefined until asked. */
  enabled?: boolean;
  /** When each task may next be tried. */
  next: Map<string, number>;
  /** Snapshots sent and outcomes final, so a tick does not look again. */
  done: Set<string>;
  /** Why a snapshot is still waiting, by `day:kind`. */
  waiting: Map<string, string>;
  awake?: { until: number; stop: () => void } | undefined;
  /** How the last look at the backup ended, so a standing problem is logged once. */
  backup?: string;
  /** The clock's look before this one (from its notes after a restart): where time away shows. */
  lastSeen?: Date | null;
  /** When the clock first ran on this computer: nothing before it is a miss. */
  startedAt?: Date;
  /** When the clock first knew the pre-close run: no session before it is a miss. */
  precloseSince?: Date;
}

export const newOutlookClockState = (): OutlookClockState => ({
  next: new Map(),
  done: new Set(),
  waiting: new Map(),
});

const key = (day: string, kind: string) => `${day}:${kind}`;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The companion's connection is shared with drizzle (`localDatabase`), which swaps postgres.js's
 * date serializers and parsers for its own: a Date sent as a parameter is refused and a timestamp
 * comes back as text. So the clock sends ISO text and reads either form back.
 */
const iso = (d: Date) => d.toISOString();
const asDate = (v: Date | string | null | undefined): Date | null => {
  if (v === null || v === undefined) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

async function loadClock(sql: postgres.Sql, state: OutlookClockState, now: Date): Promise<void> {
  await ensureOutlookSchema(sql);
  for (const statement of LAB_OUTLOOK_CLOCK_SCHEMA) await sql.unsafe(statement);
  const [row] = await sql<
    {
      started_at: Date | string;
      seen_at: Date | string;
      waiting: Record<string, string> | string | null;
      enabled: boolean;
      preclose_since: Date | string | null;
    }[]
  >`select started_at, seen_at, waiting, enabled, preclose_since from lab.outlook_clock where id = 1`;
  state.lastSeen = asDate(row?.seen_at);
  state.startedAt = asDate(row?.started_at) ?? now;
  state.precloseSince = asDate(row?.preclose_since) ?? now;
  if (row?.enabled) state.enabled = true;
  const waiting = typeof row?.waiting === 'string' ? JSON.parse(row.waiting) : row?.waiting;
  for (const [k, v] of Object.entries((waiting ?? {}) as Record<string, string>))
    state.waiting.set(k, v);
}

async function saveClock(sql: postgres.Sql, state: OutlookClockState, now: Date): Promise<void> {
  const waiting = JSON.stringify(Object.fromEntries(state.waiting));
  await sql`
    insert into lab.outlook_clock (id, started_at, seen_at, waiting, enabled, preclose_since)
    values (1, ${iso(state.startedAt ?? now)}::timestamptz, ${iso(now)}::timestamptz,
            ${waiting}::text::jsonb, ${state.enabled === true},
            ${iso(state.precloseSince ?? now)}::timestamptz)
    on conflict (id) do update
      set seen_at = excluded.seen_at, waiting = excluded.waiting, enabled = excluded.enabled,
          preclose_since = coalesce(lab.outlook_clock.preclose_since, excluded.preclose_since)`;
  state.lastSeen = now;
}

/** Whether a snapshot is in the record, or already noted as missed. */
async function settled(
  sql: postgres.Sql,
  day: string,
  kind: OutlookSnapshot,
): Promise<'frozen' | 'missed' | null> {
  const [row] = await sql<{ frozen: boolean; missed: boolean }[]>`
    select exists (select 1 from lab.outlook_snapshot where day = ${day} and snapshot = ${kind}) as frozen,
           exists (select 1 from lab.outlook_missed where day = ${day} and snapshot = ${kind}) as missed`;
  return row?.frozen ? 'frozen' : row?.missed ? 'missed' : null;
}

/**
 * Notes each snapshot whose period has started without it (the session's open; for the
 * pre-close one the close before it), once, with the
 * reason: what it was still waiting for, or that the companion was not
 * running (asleep, switched off, stopped) and from when to when.
 */
async function noteMisses(
  deps: OutlookClockDeps,
  state: OutlookClockState,
  now: Date,
): Promise<void> {
  const { sql } = deps;
  const started = (state.startedAt ?? now).getTime();
  const note = async (day: string, kind: OutlookSnapshot, deadline: number, by: string) => {
    const k = key(day, kind);
    if (state.done.has(`missed:${k}`)) return;
    if (!(await settled(sql, day, kind))) {
      const waited = state.waiting.get(k);
      // No look in the two minutes before the deadline: this computer was away.
      const away =
        state.lastSeen && state.lastSeen.getTime() < deadline - 2 * MIN
          ? `the companion was not running from ${nyTime.format(state.lastSeen)} to ${nyTime.format(now)} New York time (asleep, switched off or stopped)`
          : null;
      const reason = waited
        ? `Not ready by ${by}: ${waited}${away ? `; ${away}` : ''}`
        : away
          ? away.charAt(0).toUpperCase() + away.slice(1)
          : `The companion did not get to it before ${by}`;
      await noteMissed(sql, day, kind, reason);
      deps.log?.(`index outlook: ${day} ${kind} snapshot missed: ${reason}`);
    }
    state.done.add(`missed:${k}`);
    state.waiting.delete(k);
  };
  let day = nyDate(now);
  if (!isTradingDay(day)) day = priorTradingDay(day);
  for (let i = 0; i < OUTLOOK_CLOCK.lookbackSessions; i++, day = priorTradingDay(day)) {
    const session = regularSession(day);
    const open = Date.parse(session?.open ?? '');
    // Not opened yet, or opened before the clock ever ran on this computer.
    if (open <= now.getTime() && open > started)
      for (const kind of day <= EVENING_LAST_SESSION
        ? (['close', 'preopen'] as const)
        : (['preopen'] as const))
        await note(day, kind, open, 'the open');
    // The overnight number into the session after `day`, owed by the close of `day`.
    const close = Date.parse(session?.close ?? '');
    if (close <= now.getTime() && close > (state.precloseSince ?? now).getTime())
      await note(nextTradingDay(day), 'preclose', close, `the close of ${day}`);
  }
}

/** One try at a snapshot inside its hour; says when to try next. */
async function trySnapshot(
  deps: OutlookClockDeps,
  state: OutlookClockState,
  kind: OutlookSnapshot,
  day: string,
  now: Date,
  options: { waitForCloses?: boolean; retryMs: number },
): Promise<void> {
  const k = key(day, kind);
  if (state.done.has(k) || (state.next.get(k) ?? 0) > now.getTime()) return;
  state.next.set(k, now.getTime() + options.retryMs);
  const r = await freezeSnapshot(deps, kind, {
    day,
    ...(options.waitForCloses === undefined ? {} : { waitForCloses: options.waitForCloses }),
  }).catch((error: unknown) => {
    // What stopped it is the reason on record should the snapshot be missed.
    state.waiting.set(k, message(error));
    throw error;
  });
  if (r.status === 'frozen' || r.status === 'already') {
    state.waiting.delete(k);
    // Frozen but not sent: the next try sends the stored snapshot again.
    if (r.pushed) {
      state.done.add(k);
      await syncOutlookServer(deps, priorTradingDay(day)).catch(() => undefined);
    }
    if (r.status === 'frozen')
      deps.log?.(
        `index outlook: ${day} ${kind} snapshot frozen at ${nyTime.format(now)} New York time${r.note ? ` (${r.note})` : ''}, ${r.pushed ? 'sent' : 'not sent yet'}`,
      );
    return;
  }
  if (r.status === 'not_ready') {
    if (state.waiting.get(k) !== r.reason)
      deps.log?.(`index outlook: ${day} ${kind} snapshot waits: ${r.reason}`);
    state.waiting.set(k, r.reason);
  }
}

/** Sessions whose outcome is still owed: none recorded, or only on the rebuilt close. */
async function outcomesOwed(sql: postgres.Sql, last: string): Promise<string[]> {
  const days: string[] = [];
  let day = last;
  for (let i = 0; i < OUTLOOK_CLOCK.lookbackSessions; i++, day = priorTradingDay(day))
    days.push(day);
  const rows = await sql<{ day: string; frozen: boolean; official: number }[]>`
    select d::text as day,
           exists (select 1 from lab.outlook_snapshot s where s.day = d::date) as frozen,
           (select count(*)::int from lab.outlook_outcome o
             where o.day = d::date and not o.rebuilt_close) as official
      from unnest(${days}::text[]) as t(d)`;
  // Only sessions this computer made a snapshot for: nothing else is scored.
  return rows.filter((r) => r.frozen && r.official < 2).map((r) => r.day);
}

/**
 * One look at the time. Everything it does is safe to do again: a frozen
 * snapshot is never made twice, an outcome row is written once, a miss is
 * noted once.
 */
export async function outlookTick(deps: OutlookClockDeps, state: OutlookClockState): Promise<void> {
  const now = (deps.now ?? (() => new Date()))();
  const t = now.getTime();
  const { sql } = deps;

  if (state.lastSeen === undefined) await loadClock(sql, state, now);
  if ((state.next.get('probe') ?? 0) <= t) {
    // Only the owner's ML host is answered (a platform admin's companion). Asked once an hour.
    state.next.set('probe', t + 60 * MIN);
    try {
      await syncOutlookServer(deps, priorTradingDay(nyDate(now)));
      state.enabled = true;
    } catch (error) {
      if (/admin|producer/i.test(message(error))) {
        if (state.enabled !== false)
          deps.log?.(`index outlook: not run on this computer: ${message(error)}`);
        state.enabled = false;
      } else {
        // The server could not be reached: a computer that ran the outlook before goes on,
        // and what it freezes is sent later.
        state.next.set('probe', t + OUTLOOK_CLOCK.retryMin * MIN);
        deps.log?.(`index outlook: the server could not be asked: ${message(error)}`);
      }
    }
  }
  if (!state.enabled) return;

  const today = nyDate(now);
  const session = regularSession(today);

  // Hold the Mac awake over the trading day, until the session is scored (at most 21:45).
  const window = awakeWindow(now);
  const released = `awake:${today}`;
  if (window && !state.done.has(released) && (!state.awake || state.awake.until <= t)) {
    const hold = (deps.holdAwake ?? caffeinate)((window.until - t) / 1000);
    state.awake = { until: window.until, stop: hold.stop };
  }

  // 09:10 to the open: the pre-open snapshot for today.
  if (
    session &&
    t >= at(session.open, -OUTLOOK_CLOCK.preopenBeforeOpenMin) &&
    t < at(session.open, 0)
  )
    await trySnapshot(deps, state, 'preopen', today, now, {
      waitForCloses: t < at(session.open, -OUTLOOK_CLOCK.preopenWaitUntilBeforeOpenMin),
      retryMs: OUTLOOK_CLOCK.retryMin * MIN,
    });

  // 15:50 to the close (12:50 on a half day): the overnight number for the next session, at
  // every look until it is in the app (reading 62).
  if (
    session &&
    t >= at(session.close, -OUTLOOK_CLOCK.precloseBeforeCloseMin) &&
    t < at(session.close, 0)
  )
    await trySnapshot(deps, state, 'preclose', nextTradingDay(today), now, {
      retryMs: 0,
    });

  // The finished session: what its next run reads as it arrives, and what it did.
  const last = expectedLastDay(now);
  const lastSession = regularSession(last);
  const lastClose = lastSession?.close;
  const nextOpen = at(regularSession(nextTradingDay(last))?.open, 0);
  const outcomeFrom = at(lastClose, OUTLOOK_CLOCK.outcomeAfterCloseMin);
  const awakeUntil = at(lastSession?.open, OUTLOOK_CLOCK.awakeUntilAfterOpenMin);
  const readFiles =
    deps.readFiles ??
    ((s: postgres.Sql, only?: readonly string[]) => fetchIndexSeries(s, only ? { only } : {}));
  // The official files its next pre-open run reads, fetched ahead of it: nothing else is made here.
  const [nightFrom, nightTo] = OUTLOOK_CLOCK.filesNightAfterOpenMin;
  const [morningFrom, morningTo] = OUTLOOK_CLOCK.filesMorningBeforeOpenMin;
  if (
    ((t >= at(lastSession?.open, nightFrom) && t < at(lastSession?.open, nightTo)) ||
      (t >= nextOpen - morningFrom * MIN && t < nextOpen - morningTo * MIN)) &&
    (state.next.get('files') ?? 0) <= t
  ) {
    state.next.set('files', t + OUTLOOK_CLOCK.filesRetryMin * MIN);
    const missing = await officialSeriesMissing(sql, last, OFFICIAL_FILES);
    if (missing.length) {
      const failed = await readFiles(sql, missing).then(
        (results) => results.filter((r) => r.error).map((r) => `${r.series}: ${r.error}`),
        (error: unknown) => [message(error)],
      );
      if (failed.length) deps.log?.(`index outlook: official files not read: ${failed.join('; ')}`);
      const still = await officialSeriesMissing(sql, last, OFFICIAL_FILES);
      const came = missing.filter((m) => !still.includes(m));
      if (came.length) {
        // Noted in the arrival log at this look, not the next one.
        if (state.next.has('arrivals')) state.next.set('arrivals', t);
        deps.log?.(
          `index outlook: official close of ${last} held for ${came.join(', ')}${still.length ? `; still missing: ${still.join(', ')}` : ''}`,
        );
      }
    }
  }
  // When each input dated that session first arrives, from its close to the next open.
  if (
    lastClose &&
    t >= at(lastClose, 0) &&
    t < nextOpen &&
    (state.next.get('arrivals') ?? 0) <= t
  ) {
    const firstLook = !state.next.has('arrivals');
    state.next.set('arrivals', t + OUTLOOK_CLOCK.retryMin * MIN);
    await noteArrivals(sql, last, now, firstLook).catch((error: unknown) =>
      deps.log?.(`index outlook: arrival times not noted: ${message(error)}`),
    );
  }
  // What finished sessions did: first on the rebuilt close, again when the official closes arrive.
  if (t >= outcomeFrom && (state.next.get('outcomes') ?? 0) <= t) {
    // While the Mac is held awake for it, the finished session is tried every two minutes.
    const holding = !state.done.has(`awake:${today}`) && t < awakeUntil;
    state.next.set(
      'outcomes',
      t + (holding ? OUTLOOK_CLOCK.retryMin : OUTLOOK_CLOCK.slowRetryMin) * MIN,
    );
    const owed = await outcomesOwed(sql, last);
    if (owed.length) {
      // Not again within 15 minutes of the last read: the publishers post once a day.
      if ((state.next.get('files') ?? 0) <= t) {
        state.next.set('files', t + OUTLOOK_CLOCK.filesRetryMin * MIN);
        await readFiles(sql).catch(() => undefined);
      }
      for (const day of owed.reverse()) {
        const [had] = await sql<{ n: number }[]>`
          select count(*)::int as n from lab.outlook_outcome where day = ${day}`;
        const prior = priorTradingDay(day);
        const [closes] = await sql<{ n: number }[]>`
          select count(*)::int as n from lab.index_series
           where series in ('spx', 'ndx') and day in (${day}::date, ${prior}::date) and source <> 'quote'`;
        // A rebuilt outcome is run again only once all four official closes are held.
        if ((had?.n ?? 0) > 0 && (closes?.n ?? 0) < 4) continue;
        const r = await recordOutcome(deps, { day });
        if (r.status === 'recorded')
          deps.log?.(
            `index outlook: ${day} outcome recorded, ${r.scores} score(s), ${r.pushed ? 'sent' : 'not sent yet'}`,
          );
        else if (r.status === 'not_ready')
          deps.log?.(`index outlook: ${day} outcome waits: ${r.reason}`);
      }
    }
  }

  // Arrival times and the owner's calls, for the record and `ml-outlook status`.
  if ((state.next.get('sync') ?? 0) <= t) {
    state.next.set('sync', t + 30 * MIN);
    await syncOutlookServer(deps, priorTradingDay(last)).catch(() => undefined);
  }

  await noteMisses(deps, state, now);
  await releaseAwake(deps, state, now, { last, outcomeFrom });

  // A copy of the record whenever it has changed (reading 22), looked at every five minutes.
  if (deps.backup && (state.next.get('backup') ?? 0) <= t) {
    state.next.set('backup', t + OUTLOOK_CLOCK.backupMin * MIN);
    const r = await deps
      .backup()
      .catch((error: unknown) => ({ status: 'failed', note: message(error) }));
    // A copy is always logged; anything else once, when it starts (a drive not plugged in).
    const quiet = r.status === 'unchanged' || r.status === 'empty';
    if (r.status === 'copied' || (!quiet && r.status !== state.backup))
      deps.log?.(`index outlook backup: ${r.note}`);
    state.backup = r.status;
  }
  await saveClock(sql, state, now);
}

/**
 * Lets the Mac sleep again once the finished session is scored (when it had a snapshot). At the
 * hard stop with the outcome still owed, says so; the work goes on whenever the Mac is awake.
 */
async function releaseAwake(
  deps: OutlookClockDeps,
  state: OutlookClockState,
  now: Date,
  at_: { last: string; outcomeFrom: number },
): Promise<void> {
  const t = now.getTime();
  const today = nyDate(now);
  const released = `awake:${today}`;
  if (state.done.has(released) || at_.last !== today || t < at_.outcomeFrom) return;
  const [row] = await deps.sql<{ snapshot: boolean; scored: boolean }[]>`
    select exists (select 1 from lab.outlook_snapshot where day = ${at_.last}::date) as snapshot,
           exists (select 1 from lab.outlook_outcome where day = ${at_.last}::date) as scored`;
  if (!row?.snapshot || row.scored) {
    state.awake?.stop();
    state.awake = undefined;
    state.done.add(released);
    deps.log?.(
      `index outlook: the day's work is done (${row?.snapshot ? `${at_.last} scored` : `${at_.last} had no snapshot to score`}); the Mac may sleep again`,
    );
    return;
  }
  if (state.awake && state.awake.until <= t) {
    state.awake = undefined;
    state.done.add(released);
    deps.log?.(
      `index outlook: the awake hold ended at its latest time with the outcome of ${at_.last} still owed; it is tried again whenever the Mac is awake`,
    );
  }
}

/** Runs the clock until the signal stops it. A failed tick is logged and the next one tries again. */
export async function runOutlookClock(
  deps: OutlookClockDeps,
  signal: AbortSignal,
  tickMs = CLOCK_TICK_MS,
): Promise<void> {
  const state = newOutlookClockState();
  let lastError = '';
  while (!signal.aborted) {
    try {
      await outlookTick(deps, state);
      lastError = '';
    } catch (error) {
      // The same failure every 30 seconds is logged once.
      if (message(error) !== lastError) deps.log?.(`index outlook clock: ${message(error)}`);
      lastError = message(error);
    }
    await new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      const timer = setTimeout(resolve, tickMs);
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
  }
  state.awake?.stop();
}

/** When the clock last ran on this computer, for `ml-outlook status`. */
export async function outlookClockSeen(sql: postgres.Sql): Promise<Date | null> {
  for (const statement of ['CREATE SCHEMA IF NOT EXISTS lab', ...LAB_OUTLOOK_CLOCK_SCHEMA])
    await sql.unsafe(statement);
  const [row] = await sql<
    { seen_at: Date | string }[]
  >`select seen_at from lab.outlook_clock where id = 1`;
  return asDate(row?.seen_at);
}
