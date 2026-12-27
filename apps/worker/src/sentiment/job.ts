import {
  getScanState,
  saveSentimentDays,
  saveSentimentPayload,
  saveSentimentReading,
  sentimentCoverage,
  setScanState,
  type Database,
} from '@tm/db';
import {
  finalDays,
  FNG_BACKFILL_YEARS,
  FNG_RETRY_AT,
  fngAlignmentProblems,
  fngKnownAt,
  fngPublishInstant,
  FngShapeError,
  fngRatingOf,
  isTradingDay,
  latestExpectedFngDay,
  nyDate,
  parseFng,
  tradingDays,
  zonedWallTimeToIso,
  type ParsedFng,
} from '@tm/domain';
import type { CnnAnswer, CnnClient } from './cnn';
import { setupRuns } from '../setup-runs';

/**
 * The Fear & Greed job (brief v0.2 §4, N498, ADR 0140), one small loop in
 * the worker:
 * - once, the backfill: one dated call about five years back, merged in
 *   (missing days only), its depth and gaps logged;
 * - the evening poll at the publication time on trading days, storing the
 *   days that are final and the latest reading;
 * - the next morning at 08:00, one retry, only if the evening poll failed.
 * A failure is logged with its raw answer kept and the feed's health set;
 * stored days are never rewritten, and nothing else in the worker waits on it.
 */

export interface SentimentJobOptions {
  db: Database;
  client: CnnClient;
  logger: { info(obj: object, msg: string): void; warn(obj: object, msg: string): void };
  now?: () => Date;
}

const shortError = (e: unknown) =>
  (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').slice(0, 300);

class FetchRefused extends Error {}

/** Reads and parses one answer; any failure keeps the raw answer and throws. */
async function fetchParsed(
  o: SentimentJobOptions,
  now: Date,
  start?: string,
): Promise<{ parsed: ParsedFng; answer: CnnAnswer }> {
  const answer = await o.client.graphdata(start);
  const fail = async (error: string) => {
    await saveSentimentPayload(o.db, 'failed', {
      fetchedAt: now,
      status: answer.status,
      error,
      body: answer.body,
    });
    throw new FetchRefused(error);
  };
  if (answer.status !== 200)
    return fail(
      answer.status === -1
        ? `CNN could not be reached (${answer.body.slice(0, 120)})`
        : answer.status === 418
          ? 'CNN refused the request as a bot (418)'
          : `CNN answered ${answer.status}`,
    );
  let json: unknown;
  try {
    json = JSON.parse(answer.body);
  } catch {
    return fail('CNN answered with something that is not JSON');
  }
  try {
    const parsed = parseFng(json, now);
    await saveSentimentPayload(o.db, 'good', {
      fetchedAt: now,
      status: answer.status,
      error: null,
      body: answer.body,
    });
    return { parsed, answer };
  } catch (e) {
    if (e instanceof FngShapeError) return fail(`CNN's answer changed shape: ${e.message}`);
    throw e;
  }
}

export interface BackfillReport {
  start: string;
  first: string | null;
  last: string | null;
  stored: number;
  gaps: string[];
  dropped: string[];
}

/** The backfill's start: about five years back, as far as CNN serves. */
export function backfillStarts(today: string): string[] {
  const d = new Date(`${today}T12:00:00Z`);
  const starts: string[] = [];
  // Five years back first; if CNN refuses that start, a month later each time.
  for (let months = 0; months <= 6; months++) {
    const s = new Date(d);
    s.setUTCFullYear(s.getUTCFullYear() - FNG_BACKFILL_YEARS);
    s.setUTCMonth(s.getUTCMonth() + months);
    starts.push(s.toISOString().slice(0, 10));
  }
  return starts;
}

export async function runFngBackfill(o: SentimentJobOptions): Promise<BackfillReport> {
  const now = (o.now ?? (() => new Date()))();
  await setScanState(o.db, 'fng_backfill', { status: 'running', lastRunAt: now });
  let lastError = '';
  for (const start of backfillStarts(nyDate(now))) {
    let got: { parsed: ParsedFng };
    try {
      got = await fetchParsed(o, now, start);
    } catch (e) {
      lastError = shortError(e);
      // CNN answers 500 for starts beyond what it keeps: try a later start.
      if (/answered 500/.test(lastError)) continue;
      break;
    }
    const days = finalDays(got.parsed.days, now);
    const saved = await saveSentimentDays(
      o.db,
      days.map((d) => ({ ...d, knownAt: fngKnownAt(d.date, now, true) })),
      { via: 'backfill', fetchedAt: now },
    );
    const have = new Set(days.map((d) => d.date));
    const first = days[0]?.date ?? null;
    const last = days.at(-1)?.date ?? null;
    const gaps = first && last ? tradingDays(first, last).filter((d) => !have.has(d)) : [];
    const report: BackfillReport = {
      start,
      first,
      last,
      stored: saved.inserted.length,
      gaps,
      dropped: got.parsed.droppedDates,
    };
    o.logger.info({ ...report, disagreements: saved.disagreements.length }, 'fng backfill done');
    await setScanState(o.db, 'fng_backfill', {
      status: 'done',
      lastOkAt: now,
      lastError: null,
      coveredFrom: first,
      coveredTo: last,
      note: `from ${start}: ${days.length} days, ${gaps.length} gaps${gaps.length ? ` (${gaps.slice(0, 10).join(', ')})` : ''}`,
    });
    await saveSentimentReading(o.db, got.parsed.reading, now);
    return report;
  }
  await setScanState(o.db, 'fng_backfill', { status: 'failed', lastError });
  throw new Error(`fng backfill failed: ${lastError}`);
}

export interface PollResult {
  stored: string[];
  disagreements: number;
  alignment: string[];
}

/** One poll: the days final by now that are not stored yet, plus the latest reading. */
export async function runFngPoll(o: SentimentJobOptions): Promise<PollResult> {
  const now = (o.now ?? (() => new Date()))();
  await setScanState(o.db, 'fng_poll', { status: 'running', lastRunAt: now });
  try {
    const { parsed } = await fetchParsed(o, now);
    const days = finalDays(parsed.days, now);
    const expected = latestExpectedFngDay(now);
    // The evening poll runs on the day itself; the 08:00 retry the morning after.
    const sameDay = nyDate(now) === expected;
    const saved = await saveSentimentDays(
      o.db,
      days.map((d) => {
        if (d.date !== expected) return { ...d, knownAt: fngKnownAt(d.date, now, false) };
        // Overnight CNN rewrites the day's history point with later moves (observed
        // 2026-12-01: 34.97 all evening, 34.91 by 08:00), while previous_close keeps
        // the evening value, so the morning retry stores previous_close.
        const score = sameDay ? d.score : parsed.reading.previousClose;
        return {
          ...d,
          score,
          rating: sameDay ? d.rating : fngRatingOf(score),
          knownAt: fngKnownAt(d.date, now, false),
          // The components' scores are CNN's current ones: they belong to the day only that evening.
          components: sameDay ? parsed.reading.components : undefined,
        };
      }),
      { via: 'poll', fetchedAt: now },
    );
    await saveSentimentReading(o.db, parsed.reading, now);
    const alignment = fngAlignmentProblems(parsed);
    // CNN rewrites the day before's point overnight (ADR 0140): expected, so not counted.
    const recent = tradingDays(
      new Date(Date.parse(`${expected}T12:00:00Z`) - 10 * 86_400_000).toISOString().slice(0, 10),
      expected,
    );
    const overnight = new Set(recent.slice(-2));
    const disagreements = saved.disagreements.filter((d) => !overnight.has(d.date));
    for (const d of disagreements)
      o.logger.warn(
        { date: d.date, stored: d.stored, fetched: d.fetched },
        'fng: CNN now shows a different value for a stored day (kept as stored)',
      );
    if (alignment.length > 0)
      o.logger.warn({ unmatched: alignment }, 'fng: comparisons match no listed day');
    const cover = await sentimentCoverage(o.db);
    o.logger.info(
      { stored: saved.inserted, disagreements: disagreements.length, ...cover },
      'fng poll done',
    );
    await setScanState(o.db, 'fng_poll', {
      status: 'done',
      lastOkAt: now,
      lastError: null,
      coveredFrom: cover.first,
      coveredTo: cover.last,
      note:
        disagreements.length > 0
          ? `${disagreements.length} stored days differ from CNN's current values (kept)`
          : null,
    });
    return {
      stored: saved.inserted,
      disagreements: disagreements.length,
      alignment,
    };
  } catch (e) {
    const error = shortError(e);
    await setScanState(o.db, 'fng_poll', { status: 'failed', lastError: error });
    o.logger.warn({ err: error }, 'fng poll failed');
    throw e;
  }
}

const at = (date: string, time: string) =>
  Date.parse(zonedWallTimeToIso(`${date}T${time}:00`, 'America/New_York') ?? '');

/**
 * Which poll is due (brief v0.2 §4): the evening one once the publication
 * time has passed on a trading day, unless one ran since; else the 08:00
 * retry, once, only when the last evening slot ended without a good poll.
 */
export function pollDue(
  state: { lastRunAt: Date | null; lastOkAt: Date | null } | undefined,
  now: Date,
): 'evening' | 'retry' | undefined {
  const today = nyDate(now);
  const t = now.getTime();
  const lastRun = state?.lastRunAt?.getTime() ?? -Infinity;
  const lastOk = state?.lastOkAt?.getTime() ?? -Infinity;
  if (isTradingDay(today)) {
    const publish = Date.parse(fngPublishInstant(today));
    if (t >= publish) return lastRun < publish ? 'evening' : undefined;
  }
  const retry = at(today, FNG_RETRY_AT);
  if (t < retry || lastRun >= retry) return undefined;
  // The evening slot before this morning: the latest trading day whose publication time has passed.
  const slot = Date.parse(fngPublishInstant(latestExpectedFngDay(now)));
  return lastOk < slot ? 'retry' : undefined;
}

/** One pass: the backfill until it has worked, then whichever poll is due. */
export async function runSentimentPass(o: SentimentJobOptions): Promise<void> {
  const now = (o.now ?? (() => new Date()))();
  const backfill = await getScanState(o.db, 'fng_backfill');
  if (backfill?.status !== 'done') {
    // A failed backfill is tried again after six hours, not every pass.
    const last = backfill?.lastRunAt?.getTime() ?? -Infinity;
    if (backfill?.status === 'failed' && now.getTime() - last < 6 * 3600_000) return;
    await runFngBackfill(o);
    return;
  }
  const due = pollDue(await getScanState(o.db, 'fng_poll'), now);
  if (due) {
    o.logger.info({ due }, 'fng poll due');
    await runFngPoll(o);
  }
}

export interface SentimentLoop {
  stop(): Promise<void>;
}

export function startSentimentLoop(o: SentimentJobOptions & { pollMs?: number }): SentimentLoop {
  const pollMs = o.pollMs ?? 60_000;
  let running = true;
  let wake: (() => void) | undefined;
  const done = (async () => {
    while (running) {
      try {
        await setupRuns.time('railway.sentiment', () => runSentimentPass(o));
      } catch (e) {
        o.logger.warn({ err: shortError(e) }, 'fng pass failed');
      }
      if (!running) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pollMs);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  })();
  return {
    stop: async () => {
      running = false;
      wake?.();
      await done;
    },
  };
}
