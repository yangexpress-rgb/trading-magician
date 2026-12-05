import { describe, expect, it } from 'vitest';
import { resolveCycleEnding, safetyCloseReason } from '../index';
import { blockExitReason } from '../strategy/process-run';

describe('resolveCycleEnding (cycle-records brief v0.2 §3.2)', () => {
  it('says Not recorded when nothing is stored', () => {
    expect(resolveCycleEnding({})).toEqual({
      code: 'not_recorded',
      label: 'Not recorded',
      detail: null,
    });
  });

  it('reads a manual close from the closing order (F1)', () => {
    expect(
      resolveCycleEnding({
        closingSource: 'user',
        closingPhase: 'flatten',
        wheelStatus: 'bought_back',
      }),
    ).toMatchObject({
      code: 'manual',
      label: 'Closed by you',
    });
  });

  it("names a combo close's leg-by-leg fallback in a few words, the sentence as detail", () => {
    const reason =
      'The combo close was refused or not filled in time, so each leg closes on its own, short legs first';
    expect(
      resolveCycleEnding({ closingSource: 'system', closingPhase: 'flatten', closeReason: reason }),
    ).toEqual({ code: 'safety_close', label: 'Closed leg by leg', detail: reason });
  });

  it('reads a safety close by its reason, with the reason as detail (F2)', () => {
    const reason = safetyCloseReason({ kind: 'strategy_trailing_stop' });
    expect(
      resolveCycleEnding({
        closingSource: 'system',
        closeReason: reason,
        exitReason: 'strategy_trailing_stop',
      }),
    ).toEqual({
      code: 'strategy_trailing_stop',
      label: 'Trailing stop (whole strategy)',
      detail: reason,
    });
  });

  it('tells a process block exit from a safety close though both are system orders', () => {
    const target = blockExitReason({ kind: 'optionTarget', pct: '50' }, 'Sell put');
    expect(resolveCycleEnding({ closingSource: 'system', closeReason: target })).toMatchObject({
      code: 'block_target',
      label: 'Profit target',
    });
    const dte = blockExitReason({ kind: 'optionDte', days: 7 }, 'Sell put');
    expect(resolveCycleEnding({ closingSource: 'system', closeReason: dte })).toMatchObject({
      code: 'block_dte',
      label: 'Closed 7 days before expiry',
    });
  });

  it('reads options lifecycle endings and settlement fills', () => {
    expect(
      resolveCycleEnding({
        closingSource: 'system',
        lifecycle: 'Closed before expiry',
        closeReason: 'x',
      }),
    ).toMatchObject({
      code: 'closed_before_expiry',
    });
    expect(resolveCycleEnding({ closingFillKind: 'expiry' })).toMatchObject({
      code: 'expired_worthless',
    });
    expect(resolveCycleEnding({ closingFillKind: 'assignment' })).toMatchObject({
      code: 'assigned',
    });
    // Exercised is not a live ending (§3.2).
    expect(resolveCycleEnding({ closingFillKind: 'exercise', exitTriggered: true }).code).toBe(
      'not_recorded',
    );
  });

  it("reads the rules strategy's own reason, then its Exit trigger", () => {
    expect(
      resolveCycleEnding({
        closingSource: 'strategy',
        exitReason: 'time_stop',
        exitTriggered: true,
      }),
    ).toMatchObject({
      code: 'time_stop',
      label: 'Time stop',
    });
    expect(resolveCycleEnding({ closingSource: 'strategy', exitTriggered: true })).toMatchObject({
      code: 'condition',
      label: 'Exit condition',
    });
  });

  it("names a state machine's switch and a Wheel sale's outcome", () => {
    expect(
      resolveCycleEnding({
        closingSource: 'strategy',
        transition: { toStateName: 'Cash', rowLabel: 'Row 2', decidedOn: '2026-12-03' },
      }),
    ).toEqual({
      code: 'state_switch',
      label: 'Switched to Cash',
      detail: 'Row 2 won on the close of 2026-12-03',
    });
    expect(
      resolveCycleEnding({ closingSource: 'strategy', wheelStatus: 'called_away' }),
    ).toMatchObject({
      code: 'called_away',
      label: 'Called away',
    });
  });
});
