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
      admin
      today="2026-12-21"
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
    expect(t).toContain('Session of Mon, Dec 21, 2026 · prior close Fri, Dec 18');
    expect(t).toContain('Two views of today, side by side');
    expect(t).toContain('1. The system’s outlook');
    expect(t).toContain(
      'Today’s numbers appear after the evening run (about 9:30 PM on the previous trading day)',
    );
    expect(t).toContain('2. Your call (optional)');
    expect(t).not.toContain('outlook-numbers');
    expect(card()).not.toContain('data-testid="outlook-numbers"');
  });

  it('evening only: a table like How it went, benchmark and ML model in each cell, the real lock time', () => {
    const html = card({ snapshots: [EVENING] });
    const t = text(html);
    expect(t).toContain('No machine-learning model has passed its tests yet');
    expect(t).toContain(
      'The chance each comparison comes out higher, worked out each trading day.',
    );
    // Owner, 2026-12-23: the same layout as How it went, three columns per index.
    const numbers = html.slice(
      html.indexOf('data-testid="outlook-numbers"'),
      html.indexOf('</table>'),
    );
    expect(text(numbers)).toContain(
      'Date S&P 500 Nasdaq-100 Overnight Session Whole day Overnight Session Whole day Mon, Dec 21, 2026',
    );
    expect(numbers.match(/<td/g)).toHaveLength(6);
    expect(text(numbers)).toContain(
      'Mon, Dec 21, 2026 Benchmark 58% ML model 57% Benchmark 53% ML model none Benchmark 54% ML model none',
    );
    expect(html).toContain('title="Benchmark: VIX level"');
    expect(html).toContain('title="ML model: not yet proven"');
    expect(html).toContain('title="ML model: none found in training (uses the long-run average)"');
    // The full label and its explainer stay in each cell's tooltip; Monday names Friday.
    expect(html).toContain(
      'title="Open above Friday&#x27;s close. The 9:35 AM level compared with Friday&#x27;s close. 9:35 is used because opening prices take a few minutes to settle."',
    );
    expect(html).toContain(
      'title="Close above Friday&#x27;s close. The close compared with Friday&#x27;s close: the overnight move and the session together."',
    );
    expect(t).toContain(
      'The first two are the two parts of the day: overnight, then the session. Together they make the third.',
    );
    // Once per card, not per index.
    expect(t.split('Together they make the third.').length).toBe(2);
    expect(t).toContain('Typical one-day move: about ±1.10% (from the VIX at 17.39).');
    expect(t).toContain('As of the last evening run (locked Fri, Dec 18, 5:48 PM ET)');
    expect(t).not.toContain('evening run Benchmark');
    expect(t).toContain('The ML model was fitted on data through 2024.');
  });

  it('evening + pre-open: the pre-market benchmark leads, evening-only rows are tagged', () => {
    const t = text(card({ snapshots: [EVENING, PREOPEN], calls: [CALL] }));
    expect(t).toContain('Benchmark 41% ML model 43%');
    expect(t).toContain('Updated with pre-market data (locked Mon, Dec 21, 9:10 AM ET)');
    expect(t).toContain('Benchmark 58% ML model 57% evening run');
    expect(t).toContain(
      'Pre-market by 9:05 AM: −0.21%; companies making up 93% of the index had traded.',
    );
    expect(t).toContain(
      'Your call: S&P 500 up, 70% sure. Saved 8:42 AM ET. You can change it until 9:30 AM. Why: Strong week, pre-market only a little lower',
    );
  });

  it('each note in the details names the run it comes from (N804)', () => {
    const rebuiltIn = (snap: typeof EVENING) => ({
      ...snap,
      indexes: snap.indexes.map((i) => (i.index === 'ndx' ? { ...i, rebuiltClose: true } : i)),
    });
    const note = (snapshots: (typeof EVENING)[]) =>
      text(card({ snapshots })).match(
        /The prior close is the rebuilt one.*?\)\.( The [^.]*\.)?/,
      )?.[0];
    // The day the owner saw it: rebuilt in the evening, official by the pre-open run.
    expect(note([rebuiltIn(EVENING), PREOPEN])).toBe(
      'The prior close is the rebuilt one: the official close had not arrived (evening run). The pre-open run used the official close.',
    );
    expect(note([rebuiltIn(EVENING)])).toBe(
      'The prior close is the rebuilt one: the official close had not arrived (evening run).',
    );
    expect(note([rebuiltIn(EVENING), rebuiltIn(PREOPEN)])).toBe(
      'The prior close is the rebuilt one: the official close had not arrived (evening run and pre-open run).',
    );
    expect(note([EVENING, PREOPEN])).toBeUndefined();

    const evening = text(card({ snapshots: [EVENING] }));
    const both = text(card({ snapshots: [EVENING, PREOPEN] }));
    const weights =
      'Weights estimated: SPCX (4.12% of the index), until index fund holdings confirm them';
    expect(evening).toContain(`${weights} (evening run).`);
    expect(both).toContain(`${weights} (pre-open run).`);

    const more = text(
      card({
        snapshots: [
          EVENING,
          {
            ...PREOPEN,
            indexes: PREOPEN.indexes.map((i) => ({
              ...i,
              setups: [{ name: 'strong pre-market' }] as unknown as typeof i.setups,
              setupsNotChecked: 'not checked: 2026-12-17 missing',
              fallbacks: [
                { label: 'cc', source: 'premarket', reason: 'no pre-market data' },
              ] as unknown as typeof i.fallbacks,
            })),
          },
        ],
      }),
    );
    expect(more).toContain('Setups that fired: strong pre-market (not yet proven; pre-open run).');
    expect(more).toContain('Setups not checked: 2026-12-17 missing (pre-open run).');
    expect(more).toContain('no pre-market data (pre-open run).');
  });

  it('the form greys How sure? with the saved percentage beside Keep my call, a dash beside No call', () => {
    const html = card({ snapshots: [EVENING, PREOPEN], calls: [CALL] });
    // S&P 500 has a saved 70% call: the greyed box shows 70%, not the 60% default.
    expect(html).toMatch(
      /aria-label="How sure, S&amp;P 500\?"[^>]*disabled[^>]*>\s*<option value="" selected="">70%<\/option>/,
    );
    // Nasdaq-100 has none: a dash.
    expect(html).toMatch(
      /aria-label="How sure, Nasdaq-100\?"[^>]*disabled[^>]*>\s*<option value="" selected="">—<\/option>/,
    );
  });

  it('a series whose model has passed: the model leads, the benchmark beside it', () => {
    const t = text(card({ snapshots: [EVENING, PREOPEN_PASSED] }));
    expect(t).toContain('The main number is the machine-learning model’s where it has passed');
    expect(t).toContain('Benchmark 41% ML model 43% (passed)');
    const html = card({ snapshots: [EVENING, PREOPEN_PASSED] });
    // The leading number is the bold one.
    expect(html).toContain('<span class="block font-medium" title="ML model: passed its tests"');
    expect(html).toContain(
      '<span class="block text-ink-muted" title="Benchmark: this morning&#x27;s pre-market move">Benchmark 41%',
    );
  });

  it('the form: plain labels, How sure? greyed on No call, Save my call', () => {
    const html = card({ snapshots: [EVENING] });
    expect(html).toContain('S&amp;P 500 today');
    expect(html).toContain('Nasdaq-100 today');
    expect(html).toMatch(/aria-label="How sure, S&amp;P 500\?"[^>]*disabled/);
    expect(html).toContain('Why? (optional)');
    expect(html).toContain('Save my call');
    expect(html).toContain('You can change it until 9:30 AM ET.');
    expect(text(html)).toContain("Up means you expect the index to close above Friday's close.");
  });

  it('closed window and the last session scored, with no call at the open', () => {
    const t = text(
      card({
        callWindow: { ...WINDOW, day: '2026-12-22', open: false },
        snapshots: [EVENING, PREOPEN],
        history: [RESULT],
      }),
    );
    expect(t).toContain('Calls for today closed at 9:30 AM.');
    expect(t).toContain('3. How it went Results by date (1 session, latest Fri, Dec 18, 2026)');
    // Only the matrix holds the result: nothing of the session is spelled out beside it.
    const r = t.slice(t.indexOf('3. How it went'));
    expect(r).not.toContain("Close above Thursday's close: ");
    expect(r).toContain(
      '+0.42% Benchmark 41% ✗ wrong ML model 43% ✗ wrong You up, 60% sure ✓ right',
    );
  });

  it('before the session day the card names the session instead of "today"', () => {
    const html = card({ today: '2026-12-19' });
    const t = text(html);
    expect(t).toContain('Two views of this session, side by side');
    expect(t).toContain('This session’s numbers appear after the evening run');
    expect(t).not.toContain('Two views of today');
    expect(html).toContain('S&amp;P 500 on Mon, Dec 21');
    expect(html).toContain('Nasdaq-100 on Mon, Dec 21');
    expect(t).toContain("Up means you expect the index to close above Friday's close.");
    // On the day itself "today" stays.
    expect(card()).toContain('S&amp;P 500 today');
  });

  it('the lean comes from the raw number: 50% exactly is no lean, 49.70% leans down', () => {
    const at = (p: number) => ({
      ...RESULT,
      snapshots: RESULT.snapshots.map((s) => ({
        ...s,
        indexes: s.indexes.map((i) => ({
          ...i,
          predictions: i.predictions.map((x) =>
            x.label === 'oc' && x.source === 'base' ? { ...x, pUp: p } : x,
          ),
        })),
      })),
    });
    expect(text(card({ history: [at(0.5)] }))).toContain('+0.31% Benchmark 50% no side');
    expect(text(card({ history: [at(0.497)] }))).toContain('+0.31% Benchmark 49.70% ✗ wrong');
  });

  it('after a holiday the labels name the session before it, not the calendar day before', () => {
    // Monday Dec 28, 2026: Friday Dec 25 is a holiday, so the prior close is Thursday's.
    const t = text(
      card({
        day: '2026-12-28',
        today: '2026-12-28',
        callWindow: { ...WINDOW, day: '2026-12-28' },
        snapshots: [EVENING],
      }),
    );
    expect(t).toContain('Session of Mon, Dec 28, 2026 · prior close Thu, Dec 24');
    const html = card({
      day: '2026-12-28',
      today: '2026-12-28',
      callWindow: { ...WINDOW, day: '2026-12-28' },
      snapshots: [EVENING],
    });
    expect(html).toContain('title="Open above Thursday&#x27;s close"');
    expect(html).toContain('title="Close above Thursday&#x27;s close"');
    expect(t).toContain("Up means you expect the index to close above Thursday's close.");
    expect(t).not.toContain('Friday');
  });

  it('a flat result shows a zero return', () => {
    const flat = {
      ...RESULT,
      outcomes: RESULT.outcomes.map((o) => ({ ...o, cc: 0 })),
    };
    const t = text(card({ history: [flat] }));
    expect(t).toContain('0.00% Benchmark 41%');
  });

  it('a late outcome with members left out is marked provisional; a full one is not', () => {
    const late = {
      ...RESULT,
      outcomes: RESULT.outcomes.map((o) => ({
        ...o,
        rebuiltClose: true,
        leftOut: { members: 2, weight: 0.0031 },
      })),
    };
    const t = text(card({ history: [late] }));
    expect(t).toContain(
      'S&P 500: Provisional: 2 members left out (0.31% of weight), until the official close is in.',
    );
    expect(text(card({ history: [RESULT] }))).not.toContain('Provisional');
  });

  it('an official row with members left out is final, and says why overnight and session are empty', () => {
    const official = {
      ...RESULT,
      outcomes: RESULT.outcomes.map((o) => ({
        ...o,
        rebuiltClose: false,
        co: null,
        oc: null,
        leftOut: { members: 1, weight: 0.065 },
      })),
    };
    const t = text(card({ history: [official] }));
    expect(t).toContain(
      'S&P 500: 1 member left out (6.50% of weight). No overnight or session result: members holding 6.50% of weight had no bar.',
    );
    expect(t).not.toContain('Provisional');
    expect(t).not.toContain('until the official close is in');
    // With overnight and session results held, only the count and weight.
    const light = {
      ...RESULT,
      outcomes: RESULT.outcomes.map((o) => ({
        ...o,
        rebuiltClose: false,
        leftOut: { members: 2, weight: 0.0031 },
      })),
    };
    const l = text(card({ history: [light] }));
    expect(l).toContain('2 members left out (0.31% of weight).');
    expect(l).not.toContain('No overnight or session result');
    expect(l).not.toContain('Provisional');
  });

  it('the results matrix: closed by default, a row per date and a column per prediction', () => {
    const older = {
      ...RESULT,
      day: '2026-12-17',
      snapshots: [],
      calls: [],
      outcomes: RESULT.outcomes.map((o) => ({ ...o, day: '2026-12-17', co: null, oc: null })),
    };
    const html = card({ history: [RESULT, older] });
    expect(html).toContain('<details data-testid="outlook-history">');
    const matrix = html.slice(html.indexOf('data-testid="outlook-history"'));
    expect(text(matrix)).toContain('Results by date (2 sessions, latest Fri, Dec 18, 2026)');
    expect(text(matrix)).toContain(
      'S&P 500 Nasdaq-100 Overnight Session Whole day Overnight Session Whole day',
    );
    // Newest first.
    const newest = matrix.slice(
      matrix.indexOf('outlook-history-2026-12-18'),
      matrix.indexOf('outlook-history-2026-12-17'),
    );
    expect(text(newest)).toContain('+0.11% Benchmark 58% ✓ right ML model 57% ✓ right');
    expect(text(newest)).toContain(
      '+0.42% Benchmark 41% ✗ wrong ML model 43% ✗ wrong You up, 60% sure ✓ right',
    );
    expect(newest.match(/<td/g)).toHaveLength(6);
    // A session without a number in time or without a result still fills every column.
    const last = matrix.slice(matrix.indexOf('outlook-history-2026-12-17'));
    expect(last.match(/<td/g)).toHaveLength(6);
    expect(last.match(/No result/g)).toHaveLength(4);
    expect(text(last)).toContain('+0.42% Benchmark —');
  });

  it('no matrix without finished sessions', () => {
    expect(card()).not.toContain('outlook-history');
  });
});
