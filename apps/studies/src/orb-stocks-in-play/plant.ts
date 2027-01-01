import { regularSession, tradingDays } from '@tm/domain';
import type { Minute } from '../intraday-momentum/days';
import { mean, normal, rng, tStat } from '../intraday-momentum/stats';
import { ORB } from './definitions';
import { nameDays, type Daily, type Record } from './features';
import { flipControl, outcome, picks } from './portfolio';

/**
 * Known answer on synthetic names (pure). Every name follows a random walk by the minute. In the
 * planted copy the first `planted` names trade five times their usual volume in the first five
 * minutes on every other day, so on those days they are the day's picks, and after their breakout they close exactly `driftBps`
 * in the trade's favour with no way back to the stop; the study must find that drift. In the
 * nothing-planted copy the same names are picked but walk at random; the study must find about 0,
 * and its side-flip control must pass at about the 1-in-20 rate.
 */

export interface PlantSize {
  names: number;
  planted: number;
  days: number;
}

export function syntheticDays(
  seed: number,
  planted: boolean,
  size: PlantSize = ORB.plant,
): { days: Map<string, Record[]>; tradingDays: string[] } {
  const p = ORB.plant;
  const all = tradingDays('2016-01-04', '2020-12-31').slice(0, size.days + 20);
  const rand = rng(seed);
  const byDay = new Map<string, Record[]>();
  for (let k = 0; k < size.names; k++) {
    const symbol = `N${k}`;
    const hot = k < size.planted;
    let price = 100;
    const daily: Daily[] = [];
    const minutes = new Map<string, Minute[]>();
    for (const [di, date] of all.entries()) {
      const session = regularSession(date);
      const length = session
        ? Math.round((Date.parse(session.close) - Date.parse(session.open)) / 60_000)
        : 390;
      price *= 1 + (normal(rand) * p.gapSdBps) / 1e4;
      const list: Minute[] = [];
      // Hot names are loud on every other day after the warm-up, so their relative volume stands out.
      const loud = hot && di >= 20 && di % 2 === 1;
      const plantToday = planted && loud;
      // The opening range: five walking minutes, forced away from a doji on planted names.
      for (let t = 0; t < ORB.orMinutes; t++) {
        const o = price;
        let c = o * (1 + (normal(rand) * p.minuteSdBps) / 1e4);
        if (plantToday && t === ORB.orMinutes - 1 && c === list[0]?.o) c *= 1.0001;
        const v = 5000 * (loud ? 5 : 0.8 + 0.4 * rand());
        list.push({ t, o, h: Math.max(o, c), l: Math.min(o, c), c, v });
        price = c;
      }
      if (plantToday) {
        const first = list[0] as Minute;
        const last = list.at(-1) as Minute;
        const side = last.c >= first.o ? 1 : -1;
        if (last.c === first.o) last.c = first.o * 1.0001;
        const hi = Math.max(...list.map((m) => m.h));
        const lo = Math.min(...list.map((m) => m.l));
        // Minute 5 opens one basis point past the level: that is the entry.
        const entry = side > 0 ? hi * 1.0001 : lo * 0.9999;
        const target = entry * (1 + (side * p.driftBps) / 1e4);
        const steps = length - ORB.orMinutes;
        for (let j = 0; j < steps; j++) {
          const o = entry + ((target - entry) * j) / steps;
          const c = entry + ((target - entry) * (j + 1)) / steps;
          list.push({ t: ORB.orMinutes + j, o, h: Math.max(o, c), l: Math.min(o, c), c, v: 5000 });
        }
        price = target;
      } else {
        for (let t = ORB.orMinutes; t < length; t++) {
          const o = price;
          const c = o * (1 + (normal(rand) * p.minuteSdBps) / 1e4);
          const wick = (Math.abs(normal(rand)) * p.minuteSdBps) / 2e4;
          list.push({
            t,
            o,
            h: Math.max(o, c) * (1 + wick),
            l: Math.min(o, c) * (1 - wick),
            c,
            v: 5000,
          });
          price = c;
        }
      }
      minutes.set(date, list);
      daily.push([
        date,
        (list[0] as Minute).o,
        Math.max(...list.map((m) => m.h)),
        Math.min(...list.map((m) => m.l)),
        (list.at(-1) as Minute).c,
        list.reduce((a, m) => a + m.v, 0),
      ]);
    }
    const kept = all.slice(20);
    for (const r of nameDays(symbol, daily, minutes, kept).records) {
      const list = byDay.get(r.date) ?? [];
      list.push(r);
      byDay.set(r.date, list);
    }
  }
  return { days: byDay, tradingDays: all.slice(20) };
}

export interface PlantLine {
  copy: 'planted' | 'nothing planted';
  /** Mean return before costs a picked trade, in basis points. */
  grossBps: number;
  /** Its t against 0; the nothing-planted copy is "about 0" when |t| < 3. */
  t: number;
  trades: number;
  pickedHot: number;
  found: boolean;
}

function lineOf(
  copy: PlantLine['copy'],
  days: Map<string, Record[]>,
  ds: string[],
  planted: number,
): PlantLine {
  const chosen = ds.flatMap((d) => picks(days.get(d) ?? []));
  const hot = (r: Record) => Number(r.symbol.slice(1)) < planted;
  // The hot names' picked trades: planted ones close exactly driftBps in their favour.
  const trades = chosen.filter((r) => r.trade && hot(r));
  const xs = trades.map((r) => (r.trade as NonNullable<Record['trade']>).gross.cautious * 1e4);
  const grossBps = mean(xs);
  const t = tStat(xs);
  const pickedHot = chosen.filter(hot).length;
  const found =
    copy === 'planted'
      ? Math.abs(grossBps - ORB.plant.driftBps) <= ORB.plant.toleranceBps
      : Math.abs(t) < 3;
  return { copy, grossBps, t, trades: trades.length, pickedHot, found };
}

export interface Calibration {
  copies: number;
  above: number;
  passes: boolean;
}

export function runPlant(
  size: PlantSize = ORB.plant,
  copies: number = ORB.plant.calibration.copies,
) {
  const a = syntheticDays(ORB.plant.seed, true, size);
  const b = syntheticDays(ORB.plant.seed, false, size);
  const lines = [
    lineOf('planted', a.days, a.tradingDays, size.planted),
    lineOf('nothing planted', b.days, b.tradingDays, size.planted),
  ];
  let above = 0;
  for (let k = 0; k < copies; k++) {
    const c = syntheticDays(ORB.plant.seed + 100 + k, false, size);
    const mean = outcome(c.days, c.tradingDays, 'cautious').pooled.costs.verdict.meanBps;
    const flip = flipControl(c.days, c.tradingDays, 'cautious', 200, 1000 + k);
    if (mean > flip.p95Bps) above++;
  }
  const calibration: Calibration = {
    copies,
    above,
    passes: above <= ORB.plant.calibration.maxAbove,
  };
  return { lines, calibration, passes: lines.every((l) => l.found) && calibration.passes };
}
