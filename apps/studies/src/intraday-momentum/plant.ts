import { regularSession, tradingDays } from '@tm/domain';
import { a1Control, a1Figures, a1Verdict, type A1Row } from './a1';
import { a2Days, runA2 } from './a2';
import { buildDays, type DailyRow, type Minute } from './days';
import { DEFINITIONS, WINDOWS, type WindowName } from './definitions';
import { normal, permuteWithin, rng, thirds } from './stats';

/**
 * Known-answer plants (review 5.5), run before any real run. Each rule must find the planted
 * effect and must not find anything in the copy with nothing planted.
 */

export interface PlantLine {
  rule: string;
  copy: 'planted' | 'nothing planted';
  /** Mean day's return at the middle cost, bps, pooled; the control's 95th; the verdict. */
  meanBps: number;
  p95Bps: number;
  found: boolean;
  reasons: string[];
}

/**
 * A1 on real rows: the nothing-planted copy moves each day's last half hour to another day of
 * the same year and VIX third (so the signal cannot predict it); the planted copy adds 5 bps on
 * the signal's side to that.
 */
function shuffledRests(rows: readonly A1Row[], seed: number): A1Row[] {
  const third = thirds(rows.map((r) => r.vix));
  const p = permuteWithin(
    rows.map((r, i) => `${r.date.slice(0, 4)}|${third[i]}`),
    rng(seed),
  );
  return rows.map((r, i) => ({ ...r, rest: (rows[p[i] as number] as A1Row).rest }));
}

export function plantA1(name: string, rows: readonly A1Row[], seed: number): PlantLine[] {
  const none = shuffledRests(rows, seed);
  const planted = none.map((r) => ({
    ...r,
    rest: r.rest + (r.dir * DEFINITIONS.plant.a1Bps) / 1e4,
  }));
  return (
    [
      ['nothing planted', none],
      ['planted', planted],
    ] as const
  ).map(([copy, list]) => {
    const windows = Object.fromEntries(
      WINDOWS.map((w) => [w, a1Figures(list.filter((r) => r.window === w))]),
    ) as Record<WindowName, ReturnType<typeof a1Figures>>;
    const pooled = a1Figures(list);
    const control = a1Control(list);
    const v = a1Verdict(pooled, windows, control);
    return {
      rule: name,
      copy,
      meanBps: pooled.meanBps.middle,
      p95Bps: control.p95Bps,
      found: v.holds,
      reasons: v.reasons,
    };
  });
}

/** Synthetic SPY sessions over both windows (and the month before), with or without momentum. */
export function syntheticSpy(
  drift: boolean,
  seed: number = DEFINITIONS.plant.a2.seed,
): {
  days: ReturnType<typeof buildDays>['days'];
  vix: Map<string, number>;
  sessions: string[];
} {
  const { minuteSdBps, gapSdBps, driftBps } = DEFINITIONS.plant.a2;
  const rand = rng(seed);
  const sessions = tradingDays('2015-12-01', DEFINITIONS.windows.W2.to);
  const daily: DailyRow[] = [];
  const minutes = new Map<string, Minute[]>();
  const vix = new Map<string, number>();
  let close = 200;
  for (const date of sessions) {
    const open = close * (1 + (normal(rand) * gapSdBps) / 1e4);
    let p = open;
    const list: Minute[] = [];
    const session = regularSession(date);
    const length = session
      ? Math.round((Date.parse(session.close) - Date.parse(session.open)) / 60_000)
      : 390;
    for (let t = 0; t < length; t++) {
      const side = Math.sign(p / open - 1);
      const next = p * (1 + (normal(rand) * minuteSdBps + (drift ? side * driftBps : 0)) / 1e4);
      list.push({ t, o: p, h: Math.max(p, next), l: Math.min(p, next), c: next, v: 1000 });
      p = next;
    }
    minutes.set(date, list);
    daily.push([
      date,
      open,
      Math.max(...list.map((m) => m.h)),
      Math.min(...list.map((m) => m.l)),
      p,
    ]);
    vix.set(date, 15 + 10 * rand());
    close = p;
  }
  const { days } = buildDays(daily, minutes);
  return { days, vix, sessions };
}

export function plantA2(): PlantLine[] {
  return (
    [
      ['nothing planted', false],
      ['planted', true],
    ] as const
  ).map(([copy, drift]) => {
    const s = syntheticSpy(drift);
    const r = runA2(a2Days(s.days, s.vix, s.sessions));
    return {
      rule: 'A2 (synthetic SPY)',
      copy,
      meanBps: r.pooled.middle.meanBps,
      p95Bps: r.control.p95Bps,
      found: r.reproduces.yes,
      reasons: r.reproduces.reasons,
    };
  });
}

export interface Calibration {
  rule: string;
  copies: number;
  /** Nothing-planted copies whose figure came out above the control's 95th percentile. */
  above: number;
  pass: boolean;
}

const calibrated = (rule: string, above: number): Calibration => ({
  rule,
  copies: DEFINITIONS.plant.calibration.copies,
  above,
  pass: above <= DEFINITIONS.plant.calibration.maxAbove,
});

/** A1's calibration: more shuffled copies of the real rows (seeds after the plant's). */
export function calibrateA1(name: string, rows: readonly A1Row[], seed: number): Calibration {
  let above = 0;
  for (let i = 1; i <= DEFINITIONS.plant.calibration.copies; i++) {
    const list = shuffledRests(rows, seed + 1000 * i);
    if (a1Figures(list).meanBps.middle > a1Control(list, seed + 1000 * i + 1).p95Bps) above++;
  }
  return calibrated(name, above);
}

/** A2's calibration: more random walks (other seeds). */
export function calibrateA2(): Calibration {
  let above = 0;
  for (let i = 1; i <= DEFINITIONS.plant.calibration.copies; i++) {
    const s = syntheticSpy(false, DEFINITIONS.plant.a2.seed + 100 * i);
    const r = runA2(a2Days(s.days, s.vix, s.sessions));
    if (r.pooled.middle.meanBps > r.control.p95Bps) above++;
  }
  return calibrated('A2 (synthetic SPY)', above);
}

/** Pass: every planted copy found, no nothing-planted copy found, every calibration within bounds. */
export const plantPasses = (
  lines: readonly PlantLine[],
  calibrations: readonly Calibration[] = [],
) => lines.every((l) => l.found === (l.copy === 'planted')) && calibrations.every((c) => c.pass);
