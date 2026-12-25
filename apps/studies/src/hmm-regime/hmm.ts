import { drawDistinct, mulberry32 } from './random';

/**
 * A Gaussian hidden Markov model with full covariances: EM for the fit and a forward pass for the
 * probabilities. There is deliberately no smoother and no Viterbi path to call for results: both
 * read the future. The backward pass exists only inside the fit, on the training window.
 */

export interface HmmParams {
  states: number;
  dims: number;
  initial: number[];
  /** transition[i][j]: the chance to go from state i to state j. */
  transition: number[][];
  means: number[][];
  covariances: number[][][];
}

export interface HmmFit {
  params: HmmParams;
  logLikelihood: number;
  iterations: number;
  converged: boolean;
  seed: number;
  /** Every start's final log likelihood, by seed order. */
  startLikelihoods: number[];
}

export interface FitOptions {
  states: number;
  seeds: readonly number[];
  varianceFloor: number;
  stay: readonly [number, number];
  maxIterations: number;
  gain: number;
}

const at = (a: ArrayLike<number>, i: number) => a[i] as number;
const row = <T>(a: readonly T[], i: number) => a[i] as T;

/** Lower Cholesky factor; throws when the matrix is not positive definite. */
export function cholesky(m: readonly (readonly number[])[]): number[][] {
  const n = m.length;
  const l = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  for (let i = 0; i < n; i++)
    for (let j = 0; j <= i; j++) {
      let s = at(row(m, i), j);
      for (let k = 0; k < j; k++) s -= at(row(l, i), k) * at(row(l, j), k);
      if (i === j) {
        if (!(s > 0)) throw new Error('A covariance is not positive definite');
        row(l, i)[j] = Math.sqrt(s);
      } else row(l, i)[j] = s / at(row(l, j), j);
    }
  return l;
}

/** Log densities, rows × states, flat. */
function logDensities(data: Float64Array, dims: number, p: HmmParams): Float64Array {
  const n = data.length / dims;
  const out = new Float64Array(n * p.states);
  const z = new Float64Array(dims);
  for (let s = 0; s < p.states; s++) {
    const l = cholesky(row(p.covariances, s));
    const mean = row(p.means, s);
    let constant = -0.5 * dims * Math.log(2 * Math.PI);
    for (let d = 0; d < dims; d++) constant -= Math.log(at(row(l, d), d));
    for (let t = 0; t < n; t++) {
      let q = 0;
      for (let d = 0; d < dims; d++) {
        let v = at(data, t * dims + d) - at(mean, d);
        for (let k = 0; k < d; k++) v -= at(row(l, d), k) * at(z, k);
        v /= at(row(l, d), d);
        z[d] = v;
        q += v * v;
      }
      out[t * p.states + s] = constant - 0.5 * q;
    }
  }
  return out;
}

interface Forward {
  /** Filtered probabilities, rows × states: P(state at t | rows up to and including t). */
  filtered: Float64Array;
  /** Densities divided by the row's largest, for the backward pass. */
  scaled: Float64Array;
  /** Each row's normaliser on the scaled densities. */
  norms: Float64Array;
  logLikelihood: number;
}

function forward(data: Float64Array, p: HmmParams): Forward {
  const k = p.states;
  const n = data.length / p.dims;
  const logs = logDensities(data, p.dims, p);
  const filtered = new Float64Array(n * k);
  const scaled = new Float64Array(n * k);
  const norms = new Float64Array(n);
  const trans = Float64Array.from(p.transition.flat());
  let logLikelihood = 0;
  for (let t = 0; t < n; t++) {
    let top = -Infinity;
    for (let s = 0; s < k; s++) top = Math.max(top, at(logs, t * k + s));
    let sum = 0;
    for (let s = 0; s < k; s++) {
      let prior = 0;
      if (t === 0) prior = at(p.initial, s);
      else
        for (let i = 0; i < k; i++) prior += at(filtered, (t - 1) * k + i) * at(trans, i * k + s);
      const b = Math.exp(at(logs, t * k + s) - top);
      scaled[t * k + s] = b;
      const v = prior * b;
      filtered[t * k + s] = v;
      sum += v;
    }
    if (!(sum > 0)) throw new Error('The forward pass lost all probability');
    for (let s = 0; s < k; s++) filtered[t * k + s] = at(filtered, t * k + s) / sum;
    norms[t] = sum;
    logLikelihood += Math.log(sum) + top;
  }
  return { filtered, scaled, norms, logLikelihood };
}

/** P(state at t | rows up to and including t) for every row; rows × states, flat. */
export function filteredProbabilities(data: Float64Array, p: HmmParams): Float64Array {
  return forward(data, p).filtered;
}

/** One EM step: the updated parameters and the log likelihood of the ones it started from. */
export function emStep(
  data: Float64Array,
  p: HmmParams,
  varianceFloor: number,
): { params: HmmParams; logLikelihood: number } {
  const k = p.states;
  const dims = p.dims;
  const n = data.length / dims;
  const f = forward(data, p);
  const trans = Float64Array.from(p.transition.flat());
  const pairs = new Float64Array(k * k);
  const weights = new Float64Array(k);
  const sums = new Float64Array(k * dims);
  const squares = new Float64Array(k * dims * dims);
  const initial = new Array<number>(k).fill(0);
  let beta = new Float64Array(k).fill(1);
  let next = new Float64Array(k);
  // First moments about the old means, so nothing is lost to cancellation.
  for (let t = n - 1; t >= 0; t--) {
    for (let s = 0; s < k; s++) {
      const g = at(f.filtered, t * k + s) * at(beta, s);
      if (t === 0) initial[s] = g;
      weights[s] = at(weights, s) + g;
      const mean = row(p.means, s);
      for (let d = 0; d < dims; d++) {
        const v = at(data, t * dims + d) - at(mean, d);
        sums[s * dims + d] = at(sums, s * dims + d) + g * v;
        for (let e = 0; e <= d; e++) {
          const w = at(data, t * dims + e) - at(mean, e);
          const c = s * dims * dims + d * dims + e;
          squares[c] = at(squares, c) + g * v * w;
        }
      }
    }
    if (t === 0) break;
    const norm = at(f.norms, t);
    for (let i = 0; i < k; i++) {
      let b = 0;
      for (let j = 0; j < k; j++) {
        const step = (at(trans, i * k + j) * at(f.scaled, t * k + j) * at(beta, j)) / norm;
        b += step;
        pairs[i * k + j] = at(pairs, i * k + j) + at(f.filtered, (t - 1) * k + i) * step;
      }
      next[i] = b;
    }
    [beta, next] = [next, beta];
  }
  const total = initial.reduce((a, b) => a + b, 0);
  const means: number[][] = [];
  const covariances: number[][][] = [];
  const transition: number[][] = [];
  for (let s = 0; s < k; s++) {
    const w = at(weights, s);
    if (!(w > 0)) throw new Error('A state has no rows');
    const shift = Array.from({ length: dims }, (_, d) => at(sums, s * dims + d) / w);
    means.push(shift.map((v, d) => v + at(row(p.means, s), d)));
    covariances.push(
      Array.from({ length: dims }, (_, d) =>
        Array.from({ length: dims }, (__, e) => {
          const [hi, lo] = d >= e ? [d, e] : [e, d];
          const c = at(squares, s * dims * dims + hi * dims + lo) / w - at(shift, d) * at(shift, e);
          return d === e ? c + varianceFloor : c;
        }),
      ),
    );
    let out = 0;
    for (let j = 0; j < k; j++) out += at(pairs, s * k + j);
    transition.push(Array.from({ length: k }, (_, j) => at(pairs, s * k + j) / out));
  }
  return {
    params: {
      states: k,
      dims,
      initial: initial.map((v) => v / total),
      transition,
      means,
      covariances,
    },
    logLikelihood: f.logLikelihood,
  };
}

/** The covariance (ddof 1) of the rows. */
function covarianceOf(data: Float64Array, dims: number): number[][] {
  const n = data.length / dims;
  const mean = new Array<number>(dims).fill(0);
  for (let i = 0; i < data.length; i++) mean[i % dims] = at(mean, i % dims) + at(data, i) / n;
  return Array.from({ length: dims }, (_, d) =>
    Array.from({ length: dims }, (__, e) => {
      let s = 0;
      for (let t = 0; t < n; t++)
        s += (at(data, t * dims + d) - at(mean, d)) * (at(data, t * dims + e) - at(mean, e));
      return s / (n - 1);
    }),
  );
}

function startAt(data: Float64Array, dims: number, seed: number, o: FitOptions): HmmParams {
  const k = o.states;
  const random = mulberry32(seed);
  const rows = drawDistinct(random, 0, data.length / dims - 1, k);
  const covariance = covarianceOf(data, dims);
  for (let d = 0; d < dims; d++)
    row(covariance, d)[d] = at(row(covariance, d), d) + o.varianceFloor;
  const [low, high] = o.stay;
  return {
    states: k,
    dims,
    initial: new Array<number>(k).fill(1 / k),
    transition: Array.from({ length: k }, (_, i) => {
      const stay = low + (high - low) * random();
      return Array.from({ length: k }, (__, j) => (i === j ? stay : (1 - stay) / (k - 1)));
    }),
    means: rows.map((r) => Array.from(data.subarray(r * dims, (r + 1) * dims))),
    covariances: Array.from({ length: k }, () => covariance.map((c) => [...c])),
  };
}

/** Fits from every seed and keeps the best training likelihood; a tie goes to the earlier seed. */
export function fitHmm(data: Float64Array, dims: number, options: FitOptions): HmmFit {
  let best: Omit<HmmFit, 'startLikelihoods'> | undefined;
  const startLikelihoods: number[] = [];
  for (const seed of options.seeds) {
    let params = startAt(data, dims, seed, options);
    let last = -Infinity;
    let iterations = 0;
    let converged = false;
    try {
      while (iterations < options.maxIterations) {
        const step = emStep(data, params, options.varianceFloor);
        // `step.logLikelihood` belongs to `params`, so stopping here keeps the two together.
        if (step.logLikelihood - last < options.gain) {
          converged = true;
          last = step.logLikelihood;
          break;
        }
        last = step.logLikelihood;
        params = step.params;
        iterations++;
      }
      if (!converged) last = forward(data, params).logLikelihood;
    } catch {
      // A start that collapses is no candidate; it stays in the list as such.
      startLikelihoods.push(-Infinity);
      continue;
    }
    startLikelihoods.push(last);
    if (!best || last > best.logLikelihood)
      best = { params, logLikelihood: last, iterations, converged, seed };
  }
  if (!best) throw new Error('No start gave a model');
  return { ...best, startLikelihoods };
}
