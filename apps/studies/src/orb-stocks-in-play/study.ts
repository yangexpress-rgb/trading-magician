import { tradingDays } from '@tm/domain';
import { ORB } from './definitions';
import type { StudyData } from './data';
import {
  dropsByYear,
  flipControl,
  outcome,
  randomControl,
  verdictOf,
  type Control,
  type Drops,
  type Outcome,
  type Verdict,
} from './portfolio';

export interface Coverage {
  year: string;
  memberDays: number;
  missing: number;
  share: number;
  byWhy: { [why: string]: number };
  over: boolean;
}

export function coverageOf(d: StudyData): Coverage[] {
  const by = new Map<string, Coverage>();
  const row = (year: string) => {
    let r = by.get(year);
    if (!r) {
      r = { year, memberDays: 0, missing: 0, share: 0, byWhy: {}, over: false };
      by.set(year, r);
    }
    return r;
  };
  for (const [date, recs] of d.days) row(date.slice(0, 4)).memberDays += recs.length;
  for (const m of d.missing) {
    const r = row(m.date.slice(0, 4));
    r.memberDays++;
    r.missing++;
    r.byWhy[m.why] = (r.byWhy[m.why] ?? 0) + 1;
  }
  return [...by.values()]
    .map((r) => ({
      ...r,
      share: r.missing / r.memberDays,
      over: r.missing / r.memberDays > ORB.coverageMaxMissing,
    }))
    .sort((a, b) => (a.year < b.year ? -1 : 1));
}

export interface Results {
  coverage: Coverage[];
  drops: Drops[];
  cautious: Outcome;
  other: Outcome;
  flip: Control;
  random: Control;
  verdict: Verdict;
}

/** The one try: both readings, both controls, the verdict. */
export function runAll(d: StudyData): Results {
  const days = tradingDays(ORB.windows.W1.from, ORB.windows.W2.to);
  const cautious = outcome(d.days, days, 'cautious');
  const other = outcome(d.days, days, 'other');
  const flip = flipControl(d.days, days, 'cautious');
  const random = randomControl(d.days, days, 'cautious');
  return {
    coverage: coverageOf(d),
    drops: dropsByYear(d.days, d.missing),
    cautious,
    other,
    flip,
    random,
    verdict: verdictOf(cautious, other, flip, random),
  };
}
