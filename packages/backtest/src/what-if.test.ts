import { describe, expect, it } from 'vitest';
import { scoreWhatIf, WHAT_IF_SCORED_FROM, type WhatIfRun } from './what-if';

/** Two trades a month from 2016 to 2024, each `edge(year, i)` points over a flat SPY. */
function run(edge: (year: number, i: number) => number, spread = 1): WhatIfRun {
  const trades = [];
  const equity = [];
  let value = 100_000;
  let i = 0;
  for (let y = 2016; y <= 2024; y++)
    for (let m = 1; m <= 12; m++) {
      const month = String(m).padStart(2, '0');
      for (const d of ['05', '19']) {
        // A fixed wobble that is the same for both versions, so months pair up.
        const wobble = ((i * 37) % 7) - 3;
        const r = edge(y, i) + wobble * spread;
        trades.push({ day: `${y}-${month}-${d}`, returnPct: r + 0.1, spyPct: 0.1 });
        value *= 1 + r / 10_000;
        equity.push({ day: `${y}-${month}-${d}`, equity: value });
        i += 1;
      }
    }
  return { trades, equity, initialCapital: 100_000 };
}

describe('scoreWhatIf (N1006)', () => {
  it('scores only 2019 on, and calls a clear, steady gain better', () => {
    const base = run(() => 1);
    const copy = run((y, i) => (y < WHAT_IF_SCORED_FROM ? 5 : 1.4 + ((i * 13) % 5) * 0.1));
    const s = scoreWhatIf(base, copy);
    expect(s.scoredFrom).toBe('2019-01-01');
    expect(s.years.filter((y) => y.scored).map((y) => y.year)).toEqual([
      '2019',
      '2020',
      '2021',
      '2022',
      '2023',
      '2024',
    ]);
    // The big 2016-2018 gain is shown but never scored.
    expect(s.years[0]?.candidate.vsSpyPct).toBeGreaterThan(4);
    expect(s.scored.difference.months).toBe(72);
    expect(s.scored.difference.differencePct).toBeCloseTo(0.6, 2);
    expect(s.without2020.difference.months).toBe(60);
    expect(s.verdict).toBe('better');
    expect(s.sentence).toMatch(/^The copy beats the current version on the scored years 2019-2024/);
  });

  it('does not call a gain made only in 2016-2018 better', () => {
    const base = run(() => 1, 3);
    const copy = run((y, i) => (y < WHAT_IF_SCORED_FROM ? 4 : 1 + (i % 3 === 0 ? 0.3 : -0.15)), 3);
    const s = scoreWhatIf(base, copy);
    expect(s.verdict).not.toBe('better');
    expect(s.reasons).toContain('not better by a clear margin (t below 2)');
  });

  it('says when the comparison cannot see a change of half the edge', () => {
    // A small edge and a noisy difference: the floor is not met.
    const base = run((_, i) => 0.05 + (i % 4) * 0.01);
    const copy = run((_, i) => 0.05 + (i % 5 === 0 ? 4 : -1));
    const s = scoreWhatIf(base, copy);
    expect(s.floorOk).toBe(false);
    expect(s.verdict).toBe('too_small_to_tell');
    expect(s.sentence).toMatch(/can only show an improvement of/);
  });

  it('gives no verdict on too few trades', () => {
    const base = run(() => 1);
    const thin: WhatIfRun = { ...base, trades: base.trades.filter((t) => t.day < '2019-03') };
    expect(scoreWhatIf(base, thin).verdict).toBe('too_few');
  });

  it('reads net return and drawdown from the equity of the scored years alone', () => {
    const flat: WhatIfRun = {
      trades: [],
      initialCapital: 100,
      equity: [
        { day: '2018-12-31', equity: 200 },
        { day: '2019-06-01', equity: 220 },
        { day: '2020-03-01', equity: 176 },
        { day: '2024-12-31', equity: 240 },
      ],
    };
    const s = scoreWhatIf(flat, flat);
    expect(s.scored.base.netReturnPct).toBe(20);
    expect(s.scored.base.maxDrawdownPct).toBe(20);
    // Without 2020 the years are chained and have no one drawdown.
    expect(s.without2020.base.maxDrawdownPct).toBeNull();
    expect(s.years.find((y) => y.year === '2016')?.base.netReturnPct).toBe(0);
  });
});
