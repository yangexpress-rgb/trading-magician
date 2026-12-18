import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import {
  BOOKS_OVER_ACCOUNT,
  conditionSetText,
  hardStillHolds,
  REARM_EVALUATIONS,
  ruleStep,
  type RuleReadings,
  type RuleState,
} from './alert-rules';
import { checkPreTradeRisk, UNCOUNTED_RISK_CODES } from './risk';
import { DEFAULT_RISK } from '../strategy/defaults';

const def = BOOKS_OVER_ACCOUNT.definition;
const blank: RuleState = { band: 'none', dismissed: false, noneStreak: 0 };
const r = (books: string, invested: string): RuleReadings => ({
  books_pct: books,
  invested_pct: invested,
});

describe('Books over the account, brief v0.2 §6 fixtures (N605)', () => {
  it.each([
    ['A, today: 127.00% books, 13.00% invested', '127.00', '13.00', 'none'],
    ['B: 210.00% books, 55.00% invested', '210.00', '55.00', 'notification'],
    ['C: 160.00% books, 85.00% invested', '160.00', '85.00', 'hard'],
    ['D: 210.00% books, 85.00% invested (hard wins)', '210.00', '85.00', 'hard'],
    ['E: 160.00% books, 55.00% invested (each band needs both)', '160.00', '55.00', 'none'],
  ])('%s', (_, books, invested, band) => {
    const step = ruleStep(def, blank, r(books, invested), 0);
    expect(step.kind).toBe('judged');
    if (step.kind !== 'judged') return;
    expect(step.band).toBe(band);
    expect(step.action).toEqual(band === 'none' ? { kind: 'none' } : { kind: 'open', band });
  });

  it('states its bands as sentences', () => {
    expect(conditionSetText(def.notify)).toBe('invested is over 50.00% and books are over 200.00%');
    expect(conditionSetText(def.hard)).toBe('invested is over 80.00% and books are over 150.00%');
  });
});

describe('rule state across evaluations (§5)', () => {
  it('an unknown reading changes nothing', () => {
    const step = ruleStep(def, blank, { books_pct: '300' }, 0);
    expect(step).toEqual({ kind: 'skip', missing: ['invested_pct'] });
  });

  it('a dismissed Notification stays quiet while it persists and through one dip to None', () => {
    let state: RuleState = {
      ...blank,
      band: 'notification',
      dismissed: true,
      lastIncidentId: 'n1',
    };
    const b = r('210', '55');
    let step = ruleStep(def, state, b, 1);
    expect(step.kind === 'judged' && step.action).toEqual({ kind: 'none' });
    state = step.kind === 'judged' ? step.state : state;
    // One evaluation at None does not re-arm it.
    step = ruleStep(def, state, r('100', '10'), 2);
    state = step.kind === 'judged' ? step.state : state;
    expect(state.dismissed).toBe(true);
    step = ruleStep(def, state, b, 3);
    expect(step.kind === 'judged' && step.action).toEqual({ kind: 'none' });
    state = step.kind === 'judged' ? step.state : state;
    // None twice in a row re-arms it.
    for (let i = 0; i < REARM_EVALUATIONS; i++) {
      step = ruleStep(def, state, r('100', '10'), 10 + i);
      state = step.kind === 'judged' ? step.state : state;
    }
    expect(state.dismissed).toBe(false);
    step = ruleStep(def, state, b, 20);
    expect(step.kind === 'judged' && step.action).toEqual({ kind: 'open', band: 'notification' });
  });

  it('escalation beats dismissal: a dismissed Notification re-opens as a Hard error', () => {
    const state: RuleState = {
      ...blank,
      band: 'notification',
      dismissed: true,
      lastIncidentId: 'n1',
    };
    const step = ruleStep(def, state, r('210', '85'), 1);
    expect(step.kind === 'judged' && step.action).toEqual({
      kind: 'reopen',
      incidentId: 'n1',
      band: 'hard',
    });
  });

  it('an open Notification escalates in place', () => {
    const state: RuleState = {
      ...blank,
      band: 'notification',
      open: { incidentId: 'n1', band: 'notification' },
    };
    const step = ruleStep(def, state, r('160', '85'), 1);
    expect(step.kind === 'judged' && step.action).toEqual({ kind: 'escalate', incidentId: 'n1' });
    expect(step.kind === 'judged' && step.state.open).toEqual({ incidentId: 'n1', band: 'hard' });
  });

  it('a Hard error does not close on its own, even below both lines (auto-close off)', () => {
    const state: RuleState = { ...blank, band: 'hard', open: { incidentId: 'h1', band: 'hard' } };
    const step = ruleStep(def, state, r('100', '10'), 1);
    expect(step.kind === 'judged' && step.action).toEqual({ kind: 'none' });
    expect(step.kind === 'judged' && step.state.open?.incidentId).toBe('h1');
  });

  it('auto-close closes when the band returns to None, where a rule enables it', () => {
    const state: RuleState = {
      ...blank,
      band: 'notification',
      open: { incidentId: 'n1', band: 'notification' },
    };
    const step = ruleStep({ ...def, autoClose: true }, state, r('100', '10'), 1);
    expect(step.kind === 'judged' && step.action).toEqual({ kind: 'auto_close', incidentId: 'n1' });
  });

  it('a duration holds the band back until the set has matched long enough', () => {
    const timed = { ...def, hard: { ...def.hard, durationSec: 60 } };
    let step = ruleStep(timed, blank, r('160', '85'), 0);
    expect(step.kind === 'judged' && step.band).toBe('none');
    const state = step.kind === 'judged' ? step.state : blank;
    step = ruleStep(timed, state, r('160', '85'), 60_000);
    expect(step.kind === 'judged' && step.band).toBe('hard');
  });

  it('a hard error still holds while its hard set matches (resolve refusal)', () => {
    expect(hardStillHolds(def, r('160', '85'))).toBe(true);
    expect(hardStillHolds(def, r('160', '70'))).toBe(false);
  });
});

describe('the entry hold in the pre-trade risk check (N606)', () => {
  const base = {
    risk: DEFAULT_RISK,
    closing: false,
    quantity: new Decimal(1),
    referencePrice: new Decimal(100),
    activeOrders: 0,
    grossExposure: new Decimal(0),
    equity: new Decimal(100_000),
    dailyLossHit: false,
    drawdownHit: false,
    openPositions: 0,
    instrumentHeld: false,
    account: { grossExposure: new Decimal(0), hold: { incidentId: 'h1', reason: 'Held' } },
  };

  it('refuses an opening order that adds exposure', () => {
    const result = checkPreTradeRisk(base);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('account_hold');
    expect(UNCOUNTED_RISK_CODES).toContain('account_hold');
  });

  it('lets through an opening order that adds none (a covered call), recording the check', () => {
    const result = checkPreTradeRisk({
      ...base,
      multiplier: 100,
      combo: { atRisk: new Decimal(0), buyingPower: new Decimal(0) },
    });
    expect(result.checks).toContainEqual(
      expect.objectContaining({ code: 'account_hold', passed: true }),
    );
    expect(result.code).not.toBe('account_hold');
  });

  it('never touches a closing order', () => {
    const result = checkPreTradeRisk({ ...base, closing: true });
    expect(result.checks.some((c) => c.code === 'account_hold')).toBe(false);
  });
});
