import { describe, expect, it } from 'vitest';
import { PassBar, StudyRegisterUpload, StudyResultsUpload } from './schema';
import { STUDY_ONE_BAR, STUDY_ONE_REGISTER, STUDY_ONE_RESULTS } from './study-one';
import { evaluateBar, formatStudyNumber, sameJson } from './verdict';

const results = STUDY_ONE_RESULTS as Extract<typeof STUDY_ONE_RESULTS, { outcome: 'completed' }>;

describe('study bar rules (brief v0.2 §6.2, N568)', () => {
  it('expresses STUDY-1’s registered bar and passes the upload schemas', () => {
    expect(PassBar.parse(STUDY_ONE_BAR)).toEqual(STUDY_ONE_BAR);
    expect(StudyRegisterUpload.parse(STUDY_ONE_REGISTER).bar).toEqual(STUDY_ONE_BAR);
    expect(StudyResultsUpload.parse(STUDY_ONE_RESULTS).key).toBe(STUDY_ONE_REGISTER.key);
  });

  it('computes Bar not met for STUDY-1, with each condition as the P2 report has it', () => {
    const r = evaluateBar(STUDY_ONE_BAR, results.actuals);
    expect(r.verdict).toBe('not_met');
    const states = Object.fromEntries(
      r.scopes.map((s) => [
        s.scope,
        Object.fromEntries(s.conditions.map((c) => [c.id, c.state === 'met'])),
      ]),
    );
    expect(states).toEqual(results.conditions);
    const survival10 = r.scopes[1]?.conditions.find((c) => c.id === 'survival');
    expect(survival10?.value).toBeCloseTo(0.7033, 4);
    expect(formatStudyNumber(survival10?.value ?? null, 'ratio')).toBe('0.70');
  });

  it('flips when an actual is edited: the verdict is computed, not typed', () => {
    const edited = structuredClone(results.actuals);
    (edited['10d'] as Record<string, number>).controlled_t = 2.4;
    expect(evaluateBar(STUDY_ONE_BAR, edited).verdict).toBe('met');
  });

  it('judges each post-registration line on its own against the locked rules', () => {
    for (const a of results.additions)
      expect(evaluateBar(STUDY_ONE_BAR, a.actuals).verdict).toBe(a.verdict);
  });

  it('never lets a missing actual or a non-positive denominator help', () => {
    const a = structuredClone(results.actuals);
    (a['10d'] as Record<string, number | null>).controlled_t = null;
    const r = evaluateBar({ ...STUDY_ONE_BAR, across: 'all' }, a);
    expect(r.scopes[1]?.conditions.find((c) => c.id === 'significance')?.state).toBe(
      'not_computed',
    );
    const neg = { '5d': { raw_gap: -0.002, controlled_gap: -0.0015, controlled_t: 3 } };
    const s = evaluateBar(STUDY_ONE_BAR, neg).scopes[0];
    expect(s?.conditions.find((c) => c.id === 'survival')?.state).toBe('not_computed');
    expect(s?.met).toBe(false);
  });

  it('treats inclusive bounds as inclusive, strict ones as strict', () => {
    const bar = PassBar.parse({
      ...STUDY_ONE_BAR,
      scopes: [{ id: 'all', label: 'All' }],
      within: 'all',
      across: 'all',
    });
    const at = { all: { raw_gap: 0.001, controlled_gap: 0.0005, controlled_t: 2 } };
    expect(evaluateBar(bar, at).verdict).toBe('met');
    const zero = { all: { raw_gap: 0, controlled_gap: 0, controlled_t: 2 } };
    expect(evaluateBar(bar, zero).verdict).toBe('not_met');
  });

  it('compares bars regardless of key order', () => {
    const reordered = JSON.parse(
      JSON.stringify(STUDY_ONE_BAR, Object.keys(STUDY_ONE_BAR).reverse()),
    );
    expect(sameJson(STUDY_ONE_BAR, { ...reordered, ...STUDY_ONE_BAR })).toBe(true);
    expect(sameJson(STUDY_ONE_BAR, { ...STUDY_ONE_BAR, across: 'all' })).toBe(false);
  });

  it('shows stored percentages as the report printed them', () => {
    expect(formatStudyNumber(0.00182, 'pct')).toBe('0.182%');
    expect(formatStudyNumber(0.00056, 'pct')).toBe('0.056%');
    expect(formatStudyNumber(0.001, 'pct')).toBe('0.10%');
    expect(formatStudyNumber(0.93, 't')).toBe('0.93');
  });
});
