import { FNG_COMPONENT_KEYS, fngRatingOf, isTradingDay } from '@tm/domain';
import type { Fetch } from './cnn';

/**
 * An in-process stand-in for CNN's Fear & Greed endpoint (tests and
 * FNG_FAKE=true), shaped like the answers the step-0 spike recorded on
 * 2026-12-01: history points at midnight UTC of each trading day (plus the
 * odd holiday, as CNN lists Thanksgiving), today's point moving, and a last
 * point stamped with the real time.
 */
export const FAKE_CNN_URL = 'https://fake-cnn.invalid/index/fearandgreed/graphdata';

export type FakeCnnMode = 'ok' | 'teapot' | 'error' | 'bad_shape' | 'unreachable';

export class FakeCnn {
  mode: FakeCnnMode = 'ok';
  /** Requests seen, newest last: the start date or '' for the base call. */
  readonly calls: string[] = [];
  /** Overrides of a day's score, `YYYY-MM-DD` → score. */
  readonly scores = new Map<string, number>();
  /** Starts older than this answer 500, as CNN's do. */
  oldestStart = '2021-09-01';
  /** Holidays CNN lists anyway. */
  extraDates = new Set(['2026-11-26']);
  /** The headline's previous_close, when set (CNN keeps the evening value there). */
  previousClose: number | undefined;

  constructor(private readonly now: () => Date = () => new Date()) {}

  /** A day's score: an override, or a smooth made-up value between 5 and 95. */
  scoreOf(date: string): number {
    const set = this.scores.get(date);
    if (set !== undefined) return set;
    const n = Math.floor(Date.parse(`${date}T00:00:00Z`) / 86_400_000);
    return Math.round((50 + 45 * Math.sin(n / 23)) * 1e6) / 1e6;
  }

  payload(start: string | undefined): unknown {
    const now = this.now();
    const end = now.toISOString().slice(0, 10);
    const from = start ?? new Date(now.getTime() - 365 * 86_400_000).toISOString().slice(0, 10);
    const data: { x: number; y: number; rating: string }[] = [];
    for (let t = Date.parse(`${from}T00:00:00Z`); ; t += 86_400_000) {
      const date = new Date(t).toISOString().slice(0, 10);
      if (date > end) break;
      if (!isTradingDay(date) && !this.extraDates.has(date)) continue;
      const y = this.scoreOf(date);
      data.push({ x: t, y, rating: fngRatingOf(y) });
    }
    const today = data.at(-1)?.y ?? 50;
    data.push({ x: now.getTime(), y: today, rating: fngRatingOf(today) });
    const back = (days: number) =>
      this.scoreOf(new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10));
    const body: Record<string, unknown> = {
      fear_and_greed: {
        score: today,
        rating: fngRatingOf(today),
        timestamp: now.toISOString(),
        previous_close: this.previousClose ?? Math.max(0, today - 1),
        previous_1_week: back(7),
        previous_1_month: back(30),
        previous_1_year: back(365),
      },
      fear_and_greed_historical: {
        timestamp: now.getTime(),
        score: today,
        rating: fngRatingOf(today),
        data,
      },
    };
    for (const [i, key] of FNG_COMPONENT_KEYS.entries()) {
      const s = (i * 11) % 100;
      body[key] = {
        timestamp: now.getTime(),
        score: s,
        rating: fngRatingOf(s),
        data: [{ x: now.getTime(), y: 1 + i, rating: 'neutral' }],
      };
    }
    return body;
  }

  readonly fetch: Fetch = async (url) => {
    const m = /graphdata(?:\/(\d{4}-\d{2}-\d{2}))?$/.exec(url);
    const start = m?.[1];
    this.calls.push(start ?? '');
    switch (this.mode) {
      case 'unreachable':
        throw new TypeError('fetch failed');
      case 'teapot':
        return new Response("I'm a teapot. You're a bot.", { status: 418 });
      case 'error':
        return new Response('Internal Server Error', { status: 500 });
      case 'bad_shape':
        return Response.json({ fear_and_greed: { score: 'high' } });
    }
    if (start && start < this.oldestStart)
      return new Response('Internal Server Error', { status: 500 });
    return Response.json(this.payload(start));
  };
}
