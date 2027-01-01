/** Small statistics the study needs (pure). */

export const mean = (xs: readonly number[]) =>
  xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN;

export function sd(xs: readonly number[]): number {
  if (xs.length < 2) return NaN;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
}

/** The mean's t against zero, days taken as independent. */
export const tStat = (xs: readonly number[]) => mean(xs) / (sd(xs) / Math.sqrt(xs.length));

/** Linear interpolation between order statistics, as the companion's scorer reads them. */
export function percentile(xs: readonly number[], p: number): number {
  const v = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (v.length === 0) return NaN;
  const at = (p / 100) * (v.length - 1);
  const lo = Math.floor(at);
  const hi = Math.ceil(at);
  return (v[lo] as number) + ((v[hi] as number) - (v[lo] as number)) * (at - lo);
}

/** A seeded generator (mulberry32), so every shuffle can be repeated exactly. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A standard normal draw (Box-Muller) from a uniform generator. */
export function normal(rand: () => number): number {
  const u = Math.max(rand(), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
}

/**
 * A permutation of 0..n-1 that moves each index only among indices of the same group
 * (Fisher-Yates within each group).
 */
export function permuteWithin(groups: readonly string[], rand: () => number): Int32Array {
  const out = new Int32Array(groups.length);
  const by = new Map<string, number[]>();
  groups.forEach((g, i) => {
    const list = by.get(g) ?? [];
    list.push(i);
    by.set(g, list);
  });
  for (const idx of by.values()) {
    const shuffled = [...idx];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j] as number, shuffled[i] as number];
    }
    idx.forEach((to, k) => {
      out[to] = shuffled[k] as number;
    });
  }
  return out;
}

/** Slope of y on x with its t (ordinary least squares). */
export function slope(x: readonly number[], y: readonly number[]): { beta: number; t: number } {
  const n = x.length;
  const mx = mean(x);
  const my = mean(y);
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    sxx += ((x[i] as number) - mx) ** 2;
    sxy += ((x[i] as number) - mx) * ((y[i] as number) - my);
  }
  const beta = sxy / sxx;
  let sse = 0;
  for (let i = 0; i < n; i++)
    sse += ((y[i] as number) - my - beta * ((x[i] as number) - mx)) ** 2;
  const se = Math.sqrt(sse / (n - 2) / sxx);
  return { beta, t: beta / se };
}

/** Each value's third (0, 1, 2) among the values given, as the companion's vixThirds cuts them. */
export function thirds(values: readonly (number | null)[]): number[] {
  const v = values.filter((x): x is number => x !== null && Number.isFinite(x) && x > 0);
  const a = percentile(v, 100 / 3);
  const b = percentile(v, 200 / 3);
  return values.map((x) =>
    x === null || !Number.isFinite(x) || x <= 0 ? -1 : x <= a ? 0 : x <= b ? 1 : 2,
  );
}

/** Worst fall from a high of the compounded series of daily returns, as a fraction. */
export function maxDrawdown(returns: readonly number[]): number {
  let equity = 1;
  let peak = 1;
  let worst = 0;
  for (const r of returns) {
    equity *= 1 + r;
    peak = Math.max(peak, equity);
    worst = Math.max(worst, 1 - equity / peak);
  }
  return worst;
}
