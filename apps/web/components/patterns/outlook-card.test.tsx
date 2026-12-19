import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/app/(app)/(patterns)/pattern-lab/actions', () => ({
  recordOutlookCallAction: async () => ({}),
}));
import { OutlookCard } from './outlook-card';
import { CALL, EVENING, PREOPEN, PREOPEN_PASSED, RESULT, WINDOW } from './outlook-card.fixtures';

/** The index outlook card in two parts (owner's card wording spec v1, 2026-12-19). */
const card = (over: Partial<Parameters<typeof OutlookCard>[0]> = {}) =>
  renderToStaticMarkup(
    <OutlookCard
      day="2026-12-21"
      callWindow={WINDOW}
      calls={[]}
      snapshots={[]}
      result={undefined}
      admin
      prefs={{ timeZone: 'America/New_York', locale: 'en-US' }}
      {...over}
    />,
  ).replace(/<!-- -->/g, '');

const text = (html: string) =>
  html
    .replace(/<script[\s\S]*?<\/script>/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ');

describe('the index outlook card', () => {
  it('no snapshot yet: two numbered sections and when the numbers arrive', () => {
    const t = text(card());
    expect(t).toContain('Session of Mon, Dec 21, 2026');
    expect(t).toContain('Two views of today, side by side');
    expect(t).toContain('1. The system’s outlook');
    expect(t).toContain(
      'Today’s numbers appear after the evening run (about 9:30 PM on the previous trading day)',
    );
    expect(t).toContain('2. Your call (optional)');
    expect(t).not.toContain('outlook-numbers');
    expect(card()).not.toContain('data-testid="outlook-numbers"');
  });

  it('evening only: plain rows in order, benchmark and ML model beside, the real lock time', () => {
    const html = card({ snapshots: [EVENING] });
    const t = text(html);
    expect(t).toContain('No machine-learning model has passed its tests yet');
    expect(t).toContain('S&P 500 (SPX)');
    expect(t).toContain('Nasdaq-100 (NDX)');
    // For the day, at the open, after the open.
    const spx = t.slice(t.indexOf('S&P 500 (SPX)'), t.indexOf('Nasdaq-100 (NDX)'));
    expect(spx.indexOf('Up for the day')).toBeLessThan(spx.indexOf('Up at the open'));
    expect(spx.indexOf('Up at the open')).toBeLessThan(spx.indexOf('Up after the open'));
    expect(t).toContain(
      'Up for the day 54% Benchmark: long-run average · ML model: none found in training (uses the long-run average)',
    );
    expect(t).toContain('Up at the open 58% Benchmark: VIX level · ML model 57% (not yet proven)');
    expect(t).toContain('Typical one-day move: about ±1.10% (from the VIX at 17.39).');
    expect(t).toContain('As of the last evening run (locked Fri, Dec 18, 5:48 PM ET)');
    expect(t).not.toContain('evening,');
    expect(t).not.toContain('last night');
    expect(t).toContain('The ML model was fitted on data through 2024.');
  });

  it('evening + pre-open: the pre-market benchmark leads, evening-only rows are tagged', () => {
    const t = text(card({ snapshots: [EVENING, PREOPEN], calls: [CALL] }));
    expect(t).toContain(
      "Up for the day 41% Benchmark: this morning's pre-market move · ML model 43% (not yet proven)",
    );
    expect(t).toContain('Updated with pre-market data (locked Mon, Dec 21, 9:10 AM ET)');
    expect(t).toContain('Up at the open 58% last night Benchmark: VIX level');
    expect(t).toContain('Pre-market by 9:05 AM: −0.21%, 93.00% of the weight traded.');
    expect(t).toContain(
      'Your call: S&P 500 up, 70% sure. Saved 8:42 AM ET. You can change it until 9:30 AM.',
    );
  });

  it('a series whose model has passed: the model leads, the benchmark beside it', () => {
    const t = text(card({ snapshots: [EVENING, PREOPEN_PASSED] }));
    expect(t).toContain('The main number is the machine-learning model’s where it has passed');
    expect(t).toContain(
      "Up for the day 43% ML model (passed its tests) · Benchmark: this morning's pre-market move 41%",
    );
  });

  it('the form: plain labels, How sure? greyed on No call, Save my call', () => {
    const html = card({ snapshots: [EVENING] });
    expect(html).toContain('S&amp;P 500 today');
    expect(html).toContain('Nasdaq-100 today');
    expect(html).toMatch(/aria-label="How sure, S&amp;P 500\?"[^>]*disabled/);
    expect(html).toContain('Why? (optional)');
    expect(html).toContain('Save my call');
    expect(html).toContain('You can change it until 9:30 AM New York time.');
    expect(html).toContain('Up means you expect the index to finish today higher');
  });

  it('closed window and the last session scored, with no call at the open', () => {
    const t = text(
      card({
        callWindow: { ...WINDOW, day: '2026-12-22', open: false },
        snapshots: [EVENING, PREOPEN],
        result: RESULT,
      }),
    );
    expect(t).toContain('Calls for today closed at 9:30 AM.');
    expect(t).toContain('3. How it went: Fri, Dec 18, 2026');
    expect(t).toContain(
      'Up for the day: finished up 0.42%. Benchmark 41% up: wrong. ML model 43% up: wrong. You: up 60%: right.',
    );
    expect(t).toContain(
      'Up at the open: finished up 0.11%. Benchmark 58% up: right. ML model 57% up: right.',
    );
    expect(t).not.toMatch(/Up at the open: finished up 0\.11%[^U]*You:/);
    expect(t).toContain('Up after the open: finished down 0.41%.');
  });
});
