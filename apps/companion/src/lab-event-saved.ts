import type { LabEventForwardRow } from '@tm/domain';
import {
  LAB_DEFAULT_OBJECTIVE,
  LAB_EVENT_LOCKBOX_MIN,
  type LabEventLockboxResult,
  type LabRunSpec,
  type LabSavedEventTask,
} from '@tm/domain';
import type postgres from 'postgres';
import type { CompanionClient } from './api';
import { lastCopyAt } from './lab-copy';
import { LAB_EVENT_ENGINE, runLabEvent } from './lab-events';
import type { LabRunReporter } from './lab-runs';
import { pushOnce } from './ml';

/**
 * A saved event's work on the ML host (design v3 §6 and §7, step 4, N974): the lockbox's count,
 * the lockbox's answer once an admin opens it, and each night the forward record on the new bars.
 * Each is worked out with the same code as the run, on the frozen definition.
 */

/** Does what a saved event is owed; says what it did, or null when nothing was owed. */
export type LabSavedEventWorker = (
  task: LabSavedEventTask,
  sql: postgres.Sql,
) => Promise<string | null>;

const quiet = (signal: AbortSignal): LabRunReporter => ({
  stage: async () => undefined,
  progress: async () => undefined,
  signal,
});

/** A run spec for the saved event over other dates (nothing is stored for it). */
function specFor(task: LabSavedEventTask, from: string, to: string): LabRunSpec {
  const d = task.definition;
  return {
    id: task.id,
    runNo: task.runNo,
    objective: {
      ...LAB_DEFAULT_OBJECTIVE,
      win: d.win,
      costs: { ...LAB_DEFAULT_OBJECTIVE.costs, ...d.costs },
      searchFrom: from,
      searchTo: to,
      source: d.source,
      period: d.period,
    },
    lockbox: { ...d.lockbox, committedAt: task.savedAt },
    seed: 0,
    trialCap: 1,
    maxConditions: 1,
    requestedAt: task.savedAt,
  };
}

const nextDay = (day: string) => {
  const t = new Date(`${day}T12:00:00Z`);
  t.setUTCDate(t.getUTCDate() + 1);
  return t.toISOString().slice(0, 10);
};

const nyDay = (at: Date) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(at);

/** The forward record starts the day after the lockbox ends, or after the save if later. */
export function labForwardFrom(task: Pick<LabSavedEventTask, 'savedAt' | 'definition'>): string {
  const saved = nyDay(new Date(task.savedAt));
  const end = task.definition.lockbox.to;
  return nextDay(saved > end ? saved : end);
}

/** What changed in the forward record: new events, outcomes now known, corrections, and gone. */
export function labForwardChanges(
  before: readonly LabEventForwardRow[],
  now: readonly { symbol: string; day: string; move: number }[],
): LabEventForwardRow[] {
  const key = (r: { symbol: string; day: string }) => `${r.symbol}|${r.day}`;
  const had = new Map(before.map((r) => [key(r), r]));
  const out: LabEventForwardRow[] = [];
  const seen = new Set<string>();
  for (const r of now) {
    const k = key(r);
    seen.add(k);
    const move = Number.isFinite(r.move) ? r.move : null;
    const kind = move === null ? 'seen' : 'outcome';
    const old = had.get(k);
    if (old && old.kind === kind && old.move === move) continue;
    out.push({ symbol: r.symbol, day: r.day, kind, move });
  }
  for (const r of before)
    if (!seen.has(key(r)) && r.kind !== 'gone')
      out.push({ symbol: r.symbol, day: r.day, kind: 'gone', move: null });
  return out.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
}

export interface LabSavedEventOptions {
  client: CompanionClient;
  now?: () => Date;
  log?: (line: string) => void;
}

export function labSavedEvents(options: LabSavedEventOptions): LabSavedEventWorker {
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => undefined);
  return async (task, sql) => {
    const signal = new AbortController().signal;
    const push = (clientKey: string, update: unknown) =>
      pushOnce(sql, options.client, 'lab_event_update', clientKey, {
        savedEventId: task.id,
        madeAt: now().toISOString(),
        engine: LAB_EVENT_ENGINE,
        update,
      });
    const { lockbox } = task.definition;
    // 1. The lockbox's count, so the page can show how many it holds.
    if (!task.lockboxCount) {
      const r = await runLabEvent(
        sql,
        specFor(task, lockbox.from, lockbox.to),
        quiet(signal),
        Date.now,
        { countOnly: true, minimum: { events: LAB_EVENT_LOCKBOX_MIN, years: 1 } },
      );
      await push(`lab_event_update:count:${task.id}:${LAB_EVENT_ENGINE}`, {
        kind: 'lockbox_count',
        events: r.count.events,
        apart: r.count.apart,
        years: r.count.years,
      });
      log(`lab saved event ${task.runNo}: the lockbox holds ${r.count.apart} events`);
      return 'lockbox count';
    }
    // 2. An opening waiting for its answer: the first screen on the lockbox, nothing refitted.
    if (task.opening) {
      const key = `lab_event_update:lockbox:${task.opening.id}`;
      const [sent] = await sql<{ n: number }[]>`
        select count(*)::int as n from companion.pushed where client_key = ${key}`;
      if ((sent?.n ?? 0) === 0) {
        let result: LabEventLockboxResult | null = null;
        let error: string | null = null;
        try {
          const r = await runLabEvent(
            sql,
            specFor(task, lockbox.from, lockbox.to),
            quiet(signal),
            Date.now,
            { noWhy: true, minimum: { events: LAB_EVENT_LOCKBOX_MIN, years: 1 } },
          );
          result = {
            from: lockbox.from,
            to: lockbox.to,
            count: r.count,
            verdict: r.verdict,
            yardsticks: r.screen?.yardsticks ?? [],
            move: r.screen?.numbers.move ?? null,
            spikeShare: r.screen?.numbers.spikeShare ?? null,
            engine: LAB_EVENT_ENGINE,
          };
        } catch (e) {
          error = (e instanceof Error ? e.message : String(e)).slice(0, 480);
        }
        await push(key, { kind: 'lockbox_result', openingId: task.opening.id, result, error });
        log(`lab saved event ${task.runNo}: lockbox answered${error ? ` (${error})` : ''}`);
        return 'lockbox result';
      }
    }
    // 3. The forward record, once after each night's copy of new bars.
    const copied = await lastCopyAt(sql);
    if (!copied) return null;
    if (task.forward.at && new Date(task.forward.at) >= copied) return null;
    const from = labForwardFrom(task);
    const to = nyDay(now());
    if (from > to) return null;
    const events: { symbol: string; day: string; move: number }[] = [];
    await runLabEvent(sql, specFor(task, from, to), quiet(signal), Date.now, {
      noWhy: true,
      minimum: { events: 0, years: 0 },
      onEvent: (symbol, day, move) => events.push({ symbol, day, move }),
    });
    const rows = labForwardChanges(task.forward.events, events).slice(0, 5_000);
    await push(`lab_event_update:forward:${task.id}:${copied.toISOString()}`, {
      kind: 'forward',
      from,
      to,
      rows,
    });
    log(`lab saved event ${task.runNo}: forward record to ${to}, ${rows.length} new lines`);
    return 'forward';
  };
}
