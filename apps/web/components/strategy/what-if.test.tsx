import { scoreWhatIf, type WhatIfRun } from '@tm/backtest';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ScoreView } from './what-if';

/** Strategy Tune 2a (N1006): a scored "What if" as the strategy page shows it. */

function run(edge: number): WhatIfRun {
  const trades = [];
  const equity = [];
  let value = 100_000;
  for (let y = 2016; y <= 2024; y++)
    for (let m = 1; m <= 12; m++) {
      const day = `${y}-${String(m).padStart(2, '0')}-10`;
      const r = edge + ((m * 7 + y) % 5) - 2;
      trades.push({ day, returnPct: r, spyPct: 0 });
      value *= 1 + r / 1000;
      equity.push({ day, equity: value });
    }
  return { trades, equity, initialCapital: 100_000 };
}

describe('What if score view (N1006)', () => {
  it('shows the sentence, the scored and without-2020 tables, the floor and the years', () => {
    const html = renderToStaticMarkup(<ScoreView score={scoreWhatIf(run(1), run(1.2))} />);
    expect(html).toContain('Scored years, 2019 to 2024');
    expect(html).toContain('Scored years without 2020');
    expect(html).toContain('Copy less current');
    expect(html).toMatch(/can only show an improvement of/);
    expect(html).toContain('2016 (not scored)');
    expect(html).not.toContain('2019 (not scored)');
  });
});
