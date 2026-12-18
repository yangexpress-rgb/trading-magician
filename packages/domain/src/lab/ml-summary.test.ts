import { describe, expect, it } from 'vitest';
import {
  fundableSignals,
  LabMlSummary,
  missedText,
  mlSummaryStale,
  pctText,
  regimeGates,
  regimeTiles,
  type MlSummaryRegime,
  type MlSummaryRow,
} from './ml-summary';

// 2026-12-17 as the ML host computed it (spec acceptance values).
const regime: MlSummaryRegime = {
  days: ['2026-12-16', '2026-12-17'],
  spyVsSma200: [-0.025, -0.0199],
  spyRet20: [-0.06, -0.0495],
  spyRet1: [-0.01, 0.0329],
  vix: [25.1, 23.77],
  vixVsMa20: [1.03, 0.9858],
  breadth200: [0.49, 0.504],
};

describe('Pattern Lab daily summary (N791)', () => {
  it('reads the regime tiles and their change', () => {
    const t = regimeTiles(regime);
    expect(t.map((x) => x.id)).toEqual(['spy200', 'vix', 'breadth', 'spy20']);
    expect(t[0]?.value).toBe(-0.0199);
    expect(t[1]?.change).toBeCloseTo(-1.33, 9);
    expect(t[0]?.note).toBe('−3.91% vs 1.02 × 200-day average');
    expect(t[1]?.note).toBe('0.99 × its 20-day average');
  });

  it('turns all three gates red on 2026-12-17', () => {
    expect(regimeGates(regime).map((g) => g.on)).toEqual([false, false, false]);
  });

  it('lights the gates when their conditions hold', () => {
    const up = { ...regime, spyVsSma200: [0.06], vix: [18], spyRet20: [-0.04], spyRet1: [-0.01] };
    expect(regimeGates(up).map((g) => g.on)).toEqual([true, true, true]);
    expect(regimeGates({ ...regime, vix: [] })[0]?.on).toBeNull();
  });

  it('shows percentages with two decimals and a sign', () => {
    expect(pctText(0.0329)).toBe('+3.29%');
    expect(pctText(-0.0495)).toBe('−4.95%');
    expect(pctText(0.5)).toBe('+50.00%');
    expect(pctText(null)).toBe('—');
  });

  it('marks data older than two trading days stale', () => {
    expect(mlSummaryStale('2026-12-17', '2026-12-18')).toBe(false);
    expect(mlSummaryStale('2026-12-15', '2026-12-17')).toBe(false);
    expect(mlSummaryStale('2026-12-14', '2026-12-17')).toBe(true);
  });

  it('counts the signals the strategy could fund', () => {
    expect(fundableSignals(3, 0)).toBe(3);
    expect(fundableSignals(6, 0)).toBe(5);
    expect(fundableSignals(4, 7_500)).toBe(1);
    expect(fundableSignals(4, 12_000)).toBe(0);
  });

  it('accepts a summary without signals and refuses an unknown rule', () => {
    const ok = LabMlSummary.safeParse({
      version: 1,
      asOf: '2026-12-17',
      regime,
      rules: [{ rule: 'cap_strict', signals: 0, members: 503, rows: [] }],
    });
    expect(ok.success).toBe(true);
    const bad = LabMlSummary.safeParse({
      version: 1,
      asOf: '2026-12-17',
      regime,
      rules: [{ rule: 'cap_loose', signals: 0, members: 503, rows: [] }],
    });
    expect(bad.success).toBe(false);
  });

  it('says which condition failed, with its value', () => {
    const row: MlSummaryRow = {
      symbol: 'LEN',
      sector: null,
      signal: false,
      met: 4,
      of: 5,
      missed: ['mkt_spy_ret_1'],
      ret1: -0.061,
      ret5: -0.05,
      ret60: -0.2,
      maDist200: 0.25,
      rsi2: 12.5,
      relVolume: 1.5,
      rankValue: -0.1,
    };
    // No missedValues (an older summary): market conditions read the regime, stock ones the row.
    expect(missedText('mkt_spy_ret_1', row, regime)).toBe('SPY not down on the day (+3.29%)');
    expect(missedText('rev_rsi_2', row, regime)).toBe('RSI(2) not below 10 (12.50)');
    expect(missedText('mom_ma_dist_200', row, regime)).toBe(
      'close below 1.20 × its 200-day average (1.25 ×)',
    );
    // Sent values win, and the pullback's 5-day distance and top-20% only come that way.
    const sent = { ...row, missedValues: { rev_ma_dist_5: -0.02, top_20pct: 0.18 } };
    expect(missedText('rev_ma_dist_5', sent, regime)).toBe(
      'close above 0.97 × its 5-day average (0.98 ×)',
    );
    expect(missedText('top_20pct', sent, regime)).toBe(
      'not in the top 20% by 12-month return (+18.00%)',
    );
    expect(missedText('rev_ma_dist_5', row, regime)).toBe('close above 0.97 × its 5-day average');
  });
});
