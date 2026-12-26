import { DEFINITIONS } from './definitions';
import { spells, type RegimeSeries, type Spell } from './regime';
import type { Entry } from './runs';

/**
 * Stage 1: counts only. Nothing here reads what a trade made or lost, so the go or stop decision
 * is taken before any result by state is known.
 */

export interface Stage1 {
  sessions: number;
  sessionsInStress: number;
  entries: number;
  entriesInStress: number;
  /** Stress spells, as the decisions read them (the switch one session earlier). */
  spells: (Spell & { entries: number })[];
  spellsWithEntries: number;
  years: Record<
    string,
    {
      sessions: number;
      sessionsInStress: number;
      spellsStarted: number;
      entries: number;
      entriesInStress: number;
    }
  >;
  passed: boolean;
}

export function countStage1(
  sessions: readonly string[],
  stress: readonly boolean[],
  entries: readonly Pick<Entry, 'decided'>[],
): Stage1 {
  const at = new Map(sessions.map((d, i) => [d, i]));
  const inStress = entries.filter((e) => {
    const i = at.get(e.decided);
    if (i === undefined) throw new Error(`${e.decided} is no session of the sample`);
    return stress[i];
  });
  const list = spells(sessions, stress).map((s) => ({
    ...s,
    entries: inStress.filter((e) => e.decided >= s.from && e.decided <= s.to).length,
  }));
  const years: Stage1['years'] = {};
  for (const year of [...new Set(sessions.map((d) => d.slice(0, 4)))]) {
    const of = (d: string) => d.startsWith(year);
    years[year] = {
      sessions: sessions.filter(of).length,
      sessionsInStress: sessions.filter((d, i) => of(d) && stress[i]).length,
      spellsStarted: list.filter((s) => of(s.from)).length,
      entries: entries.filter((e) => of(e.decided)).length,
      entriesInStress: inStress.filter((e) => of(e.decided)).length,
    };
  }
  const spellsWithEntries = list.filter((s) => s.entries > 0).length;
  const need = DEFINITIONS.stage1;
  return {
    sessions: sessions.length,
    sessionsInStress: stress.filter(Boolean).length,
    entries: entries.length,
    entriesInStress: inStress.length,
    spells: list,
    spellsWithEntries,
    years,
    passed:
      inStress.length >= need.minEntriesInStress && spellsWithEntries >= need.minSpellsWithEntries,
  };
}

/** What the fits look like, in the inputs' own units, for the report. */
export function describeFits(regime: RegimeSeries) {
  return regime.fits.map((f) => {
    const p = f.fit.params;
    return {
      year: f.year,
      trainedThrough: f.trainedThrough,
      rows: f.rows,
      seed: f.fit.seed,
      iterations: f.fit.iterations,
      converged: f.fit.converged,
      logLikelihood: f.fit.logLikelihood,
      startsAtBest: f.fit.startLikelihoods.filter((l) => f.fit.logLikelihood - l < 0.01).length,
      states: p.means.map((m, s) => ({
        stress: s === f.stress,
        returnSd: Math.sqrt((p.covariances[s]?.[0]?.[0] as number) * (f.sd[0] as number) ** 2),
        vix: Math.exp((m[1] as number) * (f.sd[1] as number) + (f.mean[1] as number)),
        stay: p.transition[s]?.[s] as number,
      })),
    };
  });
}
