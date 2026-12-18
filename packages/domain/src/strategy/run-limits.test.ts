import { describe, expect, it } from 'vitest';
import {
  defaultRunUntilDate,
  isTestStrategy,
  runLimitReached,
  runUntilDate,
  runUntilInstant,
  runUntilProblem,
} from './run-limits';

const now = new Date('2026-12-18T02:00:00Z'); // Dec 17, 9 PM in New York

describe('run limits (N772)', () => {
  it('knows a test strategy by its tag', () => {
    expect(isTestStrategy(['open-batch', 'Test'])).toBe(true);
    expect(isTestStrategy(['testing', 'retest'])).toBe(false);
  });

  it('gives a test strategy a run-until date 7 New York days out, others none', () => {
    expect(defaultRunUntilDate(['test'], now)).toBe('2026-12-24');
    expect(defaultRunUntilDate(['swing'], now)).toBeNull();
  });

  it('ends a run-until date at midnight New York time', () => {
    expect(runUntilInstant('2026-12-24').toISOString()).toBe('2026-12-25T05:00:00.000Z');
    expect(runUntilInstant('2026-07-01').toISOString()).toBe('2026-07-02T04:00:00.000Z');
    expect(runUntilDate(runUntilInstant('2026-12-24'))).toBe('2026-12-24');
  });

  it('refuses dates in the past or more than a year out', () => {
    expect(runUntilProblem('2026-12-17', now)).toBeNull();
    expect(runUntilProblem('2026-12-16', now)).toMatch(/from today/);
    expect(runUntilProblem('2028-01-01', now)).toMatch(/within a year/);
  });

  it('says when a run should stop', () => {
    const until = runUntilInstant('2026-12-24');
    const limits = { runUntil: until, stopAfterFirstCycle: false };
    expect(runLimitReached(limits, 3, now)).toBeNull();
    expect(runLimitReached(limits, 0, until)).toBe('It reached its run-until date, 2026-12-24');
    expect(runLimitReached({ runUntil: null, stopAfterFirstCycle: true }, 0, now)).toBeNull();
    expect(runLimitReached({ runUntil: null, stopAfterFirstCycle: true }, 1, now)).toMatch(
      /first cycle closed/,
    );
  });
});
