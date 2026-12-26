import { describe, expect, it } from 'vitest';
import { canonical } from './definitions';
import { emStep, filteredProbabilities, fitHmm, type HmmParams } from './hmm';
import { drawDistinct, mulberry32 } from './random';
import {
  cutAt,
  lookaheadTest,
  modelRows,
  nextSwitch,
  regimeSeries,
  spells,
  type IndexInputs,
  type RegimeSeries,
} from './regime';

const normal = (random: () => number) =>
  Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());

/** A calm and a stressed state, each with its own return spread and VIX level. */
function sample(from: number, to: number, seed = 7): IndexInputs & { truth: boolean[] } {
  const random = mulberry32(seed);
  const spx: [string, number][] = [];
  const vix: [string, number][] = [];
  const truth: boolean[] = [];
  let stressed = false;
  let close = 300;
  for (let t = Date.UTC(from, 0, 1); t <= Date.UTC(to, 11, 31); t += 7 * 86_400_000) {
    if (random() < (stressed ? 0.06 : 0.02)) stressed = !stressed;
    const day = new Date(t).toISOString().slice(0, 10);
    close *= Math.exp((stressed ? 0.02 : 0.006) * normal(random));
    spx.push([day, close]);
    vix.push([day, Math.exp((stressed ? 3.3 : 2.7) + 0.12 * normal(random))]);
    truth.push(stressed);
  }
  return { spx, vix, truth };
}

const TWO: HmmParams = {
  states: 2,
  dims: 1,
  initial: [0.6, 0.4],
  transition: [
    [0.9, 0.1],
    [0.2, 0.8],
  ],
  means: [[0], [1]],
  covariances: [[[1]], [[4]]],
};

describe('the hidden Markov model', () => {
  it('filters as Bayes by hand', () => {
    const density = (x: number, mean: number, variance: number) =>
      Math.exp(-((x - mean) ** 2) / (2 * variance)) / Math.sqrt(2 * Math.PI * variance);
    const x = [0.5, 2.5];
    const p = filteredProbabilities(Float64Array.from(x), TWO);
    const a = 0.6 * density(0.5, 0, 1);
    const b = 0.4 * density(0.5, 1, 4);
    expect(p[1]).toBeCloseTo(b / (a + b), 12);
    const priorB = (p[0] as number) * 0.1 + (p[1] as number) * 0.8;
    const c = (1 - priorB) * density(2.5, 0, 1);
    const d = priorB * density(2.5, 1, 4);
    expect(p[3]).toBeCloseTo(d / (c + d), 12);
  });

  it('gives the exact likelihood and expectations of every path (brute force)', () => {
    const x = [0.3, -1.2, 2.2, 4.1, 0.1];
    const density = (v: number, s: number) => {
      const [m, q] = s === 0 ? [0, 1] : [1, 4];
      return Math.exp(-((v - m) ** 2) / (2 * q)) / Math.sqrt(2 * Math.PI * q);
    };
    let total = 0;
    const weight = [0, 0];
    const moment = [0, 0];
    const pair = [0, 0, 0, 0];
    for (let path = 0; path < 32; path++) {
      const s = x.map((_, t) => (path >> t) & 1);
      let p = 1;
      s.forEach((state, t) => {
        const before = s[t - 1];
        p *=
          before === undefined
            ? (TWO.initial[state] as number)
            : (TWO.transition[before]?.[state] as number);
        p *= density(x[t] as number, state);
      });
      total += p;
      s.forEach((state, t) => {
        weight[state] = (weight[state] as number) + p;
        moment[state] = (moment[state] as number) + p * (x[t] as number);
        const before = s[t - 1];
        if (before !== undefined)
          pair[before * 2 + state] = (pair[before * 2 + state] as number) + p;
      });
    }
    const step = emStep(Float64Array.from(x), TWO, 0);
    expect(step.logLikelihood).toBeCloseTo(Math.log(total), 10);
    expect(step.params.means[1]?.[0]).toBeCloseTo(
      (moment[1] as number) / (weight[1] as number),
      10,
    );
    expect(step.params.transition[0]?.[1]).toBeCloseTo(
      (pair[1] as number) / ((pair[0] as number) + (pair[1] as number)),
      10,
    );
  });

  it('finds the two states it was drawn from, the same way every time', () => {
    const data = sample(1990, 2024);
    const rows = modelRows(data, '1990-01-01');
    const options = {
      states: 2,
      seeds: [1, 2, 3, 4, 5],
      varianceFloor: 1e-4,
      stay: [0.8, 0.99] as const,
      maxIterations: 500,
      gain: 1e-4,
    };
    const fit = fitHmm(rows.values, 2, options);
    expect(fitHmm(rows.values, 2, options)).toEqual(fit);
    expect(fit.converged).toBe(true);
    const levels = fit.params.means.map((m) => m[1] as number).sort((a, b) => a - b);
    expect(levels[0]).toBeCloseTo(2.7, 1);
    expect(levels[1]).toBeCloseTo(3.3, 1);
    expect(Math.max(...fit.startLikelihoods)).toBe(fit.logLikelihood);
  });
});

// Each test fits the model over and over; a busy CI machine takes several times as long.
describe('the regime series', { timeout: 120_000 }, () => {
  const inputs = sample(1990, 2018);
  const full = regimeSeries(inputs);

  it('refits each year on the rows before it and follows the drawn states', () => {
    expect(full.fits.map((f) => f.year)).toEqual([2016, 2017, 2018]);
    for (const f of full.fits) expect(f.trainedThrough < `${f.year}-01-01`).toBe(true);
    const offset = inputs.spx.findIndex(([d]) => d === full.days[0]);
    const right = full.stress.filter((s, i) => s === inputs.truth[offset + i]).length;
    expect(right / full.days.length).toBeGreaterThan(0.9);
  });

  it('gives the same values when the data stops at the date', () => {
    const dates = drawDistinct(mulberry32(3), 60, full.days.length - 1, 6).map(
      (i) => full.days[i] as string,
    );
    const result = lookaheadTest(inputs, full, dates);
    expect(result.passed).toBe(true);
    expect(result.cuts).toHaveLength(6);
  });

  it('would fail a series that reads the future', () => {
    // Each session gets the next one's probability: the leak a smoother has, in its plainest form.
    const leaky = (i: IndexInputs): RegimeSeries => {
      const s = regimeSeries(i);
      return { ...s, probability: s.probability.map((p, t) => s.probability[t + 1] ?? p) };
    };
    const day = full.days[80] as string;
    expect(lookaheadTest(inputs, leaky(inputs), [day], leaky).passed).toBe(false);
  });

  it('keeps the switch on a session with no VIX close', () => {
    const gone = full.days[70] as string;
    const s = regimeSeries({
      spx: inputs.spx,
      vix: inputs.vix.filter(([d]) => d !== gone),
    });
    expect(s.probability[70]).toBeNull();
    expect(s.stress[70]).toBe(s.stress[69]);
    expect(cutAt(inputs, gone).spx.at(-1)?.[0]).toBe(gone);
  });
});

describe('small rules', () => {
  it('switches on at 0.70, off at 0.30, and holds between', () => {
    expect(nextSwitch(false, 0.7)).toBe(true);
    expect(nextSwitch(false, 0.69)).toBe(false);
    expect(nextSwitch(true, 0.31)).toBe(true);
    expect(nextSwitch(true, 0.3)).toBe(false);
    expect(nextSwitch(true, null)).toBe(true);
  });

  it('lists spells of consecutive sessions', () => {
    expect(spells(['a', 'b', 'c', 'd', 'e'], [true, true, false, false, true])).toEqual([
      { from: 'a', to: 'b', sessions: 2 },
      { from: 'e', to: 'e', sessions: 1 },
    ]);
  });

  it('writes canonical JSON with sorted keys', () => {
    expect(canonical({ b: [1, 'x'], a: { d: 0.7, c: true } })).toBe(
      '{"a":{"c":true,"d":0.7},"b":[1,"x"]}',
    );
  });
});
