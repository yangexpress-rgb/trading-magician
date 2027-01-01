import type { LabEventSide } from '@tm/domain';
import {
  apartEvents,
  rng,
  scoreEachStock,
  screenVerdict,
  vixThirds,
  watchedFigures,
  type LabEachStock,
} from './lab-event-score';

/**
 * The known-answer check's no-effect rules (design "each-stock scorer: a fair control" v1 §3,
 * N990): synthetic returns where nothing predicts what follows. Each stock gets a random yearly
 * drift plus independent daily noise; the loser rule marks a stock on the days it is in the
 * bottom tenth of the day's 20-bar returns, the winner rule the top tenth. Both must read "no
 * difference", and the shuffled copies must be centred within 0.3 of zero. Scorer v1's control
 * (other days of the same stock) fails this; scorer v2's (other members on the same day) passes.
 */

export const LAB_NO_EFFECT_CENTRE_MAX = 0.3;

export interface LabNoEffectTrial {
  rule: 'loser' | 'winner';
  control: 'same-day' | 'stock-year';
  events: number;
  eventDays: number;
  verdict: string;
  code: string;
  /** The shuffled figure's mean on each yardstick. */
  centre: [number | null, number | null];
  /** Reads "no difference" with the shuffles centred within 0.3 of zero. */
  ok: boolean;
}

export interface LabNoEffectOptions {
  stocks?: number;
  years?: number;
  window?: number;
  shuffles?: number;
  seed?: number;
  side?: LabEventSide;
  /** The year's drift: shared by every stock (the default), or each stock's own. */
  drift?: 'market' | 'stock';
}

const BARS_A_YEAR = 252;

/** A standard normal draw from a uniform generator (Box-Muller). */
function normal(r: () => number): () => number {
  return () => {
    const u = Math.max(r(), 1e-12);
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r());
  };
}

/** Synthetic stocks: a yearly drift each (sd 35% a year) and daily noise (sd 2%), all members. */
export function labNoEffectStocks(options: LabNoEffectOptions = {}) {
  const S = options.stocks ?? 120;
  const n = (options.years ?? 6) * BARS_A_YEAR;
  const window = options.window ?? 5;
  const z = normal(rng(options.seed ?? 11));
  const drift = options.drift ?? 'market';
  // The year's drift: shared by every stock ('market'), or each stock's own ('stock').
  const yearDrift = Array.from(
    { length: Math.ceil(n / BARS_A_YEAR) },
    () => (0.35 * z()) / BARS_A_YEAR,
  );
  const closes: Float64Array[] = [];
  const series = Array.from({ length: S }, () => {
    const open = new Float64Array(n);
    const close = new Float64Array(n);
    const high = new Float64Array(n);
    const low = new Float64Array(n);
    let mu = 0;
    let p = 100;
    for (let t = 0; t < n; t++) {
      if (t % BARS_A_YEAR === 0)
        mu =
          drift === 'stock'
            ? (0.35 * z()) / BARS_A_YEAR
            : (yearDrift[Math.floor(t / BARS_A_YEAR)] as number);
      open[t] = p * (1 + 0.002 * z());
      p = (open[t] as number) * Math.exp(mu + 0.02 * z());
      close[t] = p;
      high[t] = Math.max(open[t] as number, p) * 1.004;
      low[t] = Math.min(open[t] as number, p) * 0.996;
    }
    closes.push(close);
    return { open, high, low, close };
  });
  const figures = series.map((s) => watchedFigures(s, window, null, 5));
  const days = Array.from({ length: n }, (_, t) => {
    const y = 2016 + Math.floor(t / BARS_A_YEAR);
    const d = t % BARS_A_YEAR;
    const m = Math.floor(d / 21);
    return `${y}-${String(m + 1).padStart(2, '0')}-${String((d % 21) + 1).padStart(2, '0')}`;
  });
  const thirds = vixThirds(Array.from({ length: n }, () => 12 + 20 * Math.abs(z()) * 0.5));
  /** Each stock's 20-bar return at each bar. */
  const past = closes.map((c) =>
    Float64Array.from(c, (x, t) => (t >= 20 ? x / (c[t - 20] as number) - 1 : NaN)),
  );
  const ruleEvents = (rule: 'loser' | 'winner') => {
    const marked: number[][] = Array.from({ length: S }, () => []);
    for (let t = 20; t < n; t++) {
      const order = past
        .map((p, i) => ({ i, x: p[t] as number }))
        .filter((o) => Number.isFinite(o.x))
        .sort((a, b) => a.x - b.x);
      const k = Math.floor(order.length / 10);
      const pick = rule === 'loser' ? order.slice(0, k) : order.slice(order.length - k);
      for (const o of pick) (marked[o.i] as number[]).push(t);
    }
    return marked.map((m) => apartEvents(m, window));
  };
  return { figures, days, thirds, window, ruleEvents, n };
}

/** Both no-effect rules under one control. */
export function labEventNoEffect(
  control: 'same-day' | 'stock-year',
  options: LabNoEffectOptions = {},
): LabNoEffectTrial[] {
  const { figures, days, thirds, window, ruleEvents, n } = labNoEffectStocks(options);
  const out: LabNoEffectTrial[] = [];
  for (const rule of ['loser', 'winner'] as const) {
    const events = ruleEvents(rule);
    const stocks: LabEachStock[] = figures.map((f, i) => ({
      f,
      dayIndex: Int32Array.from({ length: n }, (_, t) => t),
      member: new Uint8Array(n).fill(1),
      events: events[i] as number[],
    }));
    const screen = scoreEachStock({
      stocks,
      days,
      thirds,
      window,
      seed: options.seed ?? 11,
      shuffles: options.shuffles ?? 200,
      side: options.side ?? 'either',
      control,
    });
    const v = screenVerdict(screen, 'the stock', false);
    const centre = (screen.control.centre ?? [null, null]) as [number | null, number | null];
    const centred = centre.every((c) => c !== null && Math.abs(c) <= LAB_NO_EFFECT_CENTRE_MAX);
    out.push({
      rule,
      control,
      events: screen.events,
      eventDays: screen.eventDays ?? 0,
      verdict: v.text,
      code: v.code,
      centre,
      ok: v.code === 'none' && centred,
    });
  }
  return out;
}
