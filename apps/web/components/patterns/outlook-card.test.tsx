import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/app/(app)/(patterns)/pattern-lab/actions', () => ({
  recordOutlookCallAction: async () => ({}),
}));
import { OutlookCard } from './outlook-card';
import {
  CALL,
  EVENING,
  PRECLOSE,
  PREOPEN,
  PREOPEN_PASSED,
  RESULT,
  WINDOW,
} from './outlook-card.fixtures';

/** The index outlook card in two parts (owner's card wording spec v1, 2026-12-19). */
const card = (over: Partial<Parameters<typeof OutlookCard>[0]> = {}) =>
  renderToStaticMarkup(
    <OutlookCard
      day="2026-12-21"
      callWindow={WINDOW}
      calls={[]}
      snapshots={[]}
      admin
      now={new Date('2026-12-21T14:12:00Z')}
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
  it('no number yet: the table says when each one is due', () => {
    const html = card({ now: new Date('2026-12-18T20:56:00Z'), today: '2026-12-18' });
    const t = text(html);
    expect(t).toContain('Session of Mon, Dec 21, 2026 · prior close Fri, Dec 18');
    expect(t).toContain('1. The system’s outlook');
    expect(t).toContain('Each number comes out once, before the part of the day it describes');
    expect(t).toContain('2. Your call (optional)');
    expect(t).toContain(
      'Mon, Dec 21, 2026 due 3:55 PM, not in yet due 9:10 AM due 9:10 AM due 3:55 PM, not in yet',
    );
    expect(t).toContain('Overnight: due 3:55 PM, not in yet. Session and whole day: due 9:10 AM.');
    // The evening run is not announced any more.
    expect(t).not.toMatch(/evening run|9:30 PM/);
  });

  it('from 3:55 PM to 9:10 AM: the overnight number with its run and release time', () => {
    const html = card({
      snapshots: [PRECLOSE],
      now: new Date('2026-12-18T20:56:00Z'),
      today: '2026-12-18',
    });
    const t = text(html);
    expect(t).toContain('No machine-learning model has passed its tests yet');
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
      'Mon, Dec 21, 2026 Benchmark 59% 3:55 PM run due 9:10 AM due 9:10 AM Benchmark 57% 3:55 PM run due 9:10 AM due 9:10 AM',
    );
    // Friday's close is not known at 3:50 PM: the VIX is Thursday's.
    expect(html).toContain('title="Benchmark: VIX level at Thursday&#x27;s close"');
    expect(html).toContain('title="Benchmark: long-run average"');
    expect(t).toContain(
      'The overnight number is made before the close. It cannot see the close, after-hours trading or this evening’s company news.',
    );
    expect(t).toContain(
      'Overnight: released Fri, Dec 18, 3:51 PM ET. Session and whole day: due 9:10 AM.',
    );
    // The full label and its explainer stay in each cell's tooltip; Monday names Friday.
    expect(html).toContain(
      'title="Open above Friday&#x27;s close. The 9:35 AM level, built from the members&#x27; prices, compared with Friday&#x27;s close. 9:35 is used because opening prices take a few minutes to settle."',
    );
    expect(html).toContain(
      'title="Close above Friday&#x27;s close. The close compared with Friday&#x27;s close: the overnight move and the session together."',
    );
    expect(t.split('Together they make the third.').length).toBe(2);
  });

  it('nothing on the card comes from the evening run', () => {
    const with_ = card({ snapshots: [EVENING, PRECLOSE], history: [] });
    const without = card({ snapshots: [PRECLOSE], history: [] });
    expect(with_).toBe(without);
    const day = card({ snapshots: [EVENING, PRECLOSE, PREOPEN] });
    expect(day).toBe(card({ snapshots: [PRECLOSE, PREOPEN] }));
    expect(text(day)).not.toMatch(/evening run|9:30 PM/);
  });

  it('after 9:10 AM: every number names its run', () => {
    const html = card({ snapshots: [EVENING, PRECLOSE, PREOPEN], calls: [CALL] });
    const t = text(html);
    expect(t).toContain(
      'Mon, Dec 21, 2026 Benchmark 59% 3:55 PM run Benchmark 53% ML model none 9:10 AM run Benchmark 41% ML model 43% 9:10 AM run',
    );
    expect(html).toContain('title="ML model: not yet proven"');
    expect(html).toContain('title="ML model: none found in training (uses the long-run average)"');
    expect(t).toContain(
      'Overnight: released Fri, Dec 18, 3:51 PM ET. Session and whole day: released Mon, Dec 21, 9:10 AM ET.',
    );
    expect(t).toContain('Typical one-day move: about ±1.10% (from the VIX at 17.39).');
    expect(t).toContain('The ML model was fitted on data through 2024.');
    expect(t).toContain(
      'Pre-market by 9:05 AM: −0.21%; companies making up 93% of the index had traded.',
    );
    expect(t).toContain(
      'Your call: S&P 500 up, 70% sure. Saved 8:42 AM ET. You can change it until 9:30 AM. Why: Strong week, pre-market only a little lower',
    );
    expect(t).not.toContain('The next overnight number');
  });

  it('during the session: when the next overnight number is due, 12:55 PM on a half day', () => {
    const at = (now: string, day: string) =>
      text(card({ snapshots: [], day, now: new Date(now), today: day }));
    expect(at('2026-12-21T16:00:00Z', '2026-12-21')).toContain(
      'The next overnight number, into Tue, Dec 22, is due today at 3:55 PM ET.',
    );
    expect(at('2026-12-24T16:00:00Z', '2026-12-24')).toContain(
      'The next overnight number, into Mon, Dec 28, is due today at 12:55 PM ET.',
    );
  });

  it('from 3:55 PM the session just ending stays under the next one, awaiting its result', () => {
    const next = {
      ...PRECLOSE,
      day: '2026-12-22',
      receivedAt: '2026-12-21T20:51:00.000Z',
    };
    const html = card({
      day: '2026-12-22',
      today: '2026-12-21',
      now: new Date('2026-12-21T20:56:00Z'),
      snapshots: [next],
      awaiting: { day: '2026-12-21', snapshots: [EVENING, PRECLOSE, PREOPEN] },
      releasedOnceFrom: '2026-12-21',
      history: [],
    });
    const t = text(html);
    expect(t).toMatch(
      /Tue, Dec 22, 2026 Benchmark 59% 3:55 PM run due 9:10 AM.* Mon, Dec 21, 2026 awaiting result Benchmark 59% 3:55 PM run Benchmark 53% ML model none 9:10 AM run Benchmark 41%/,
    );
    // The row under it says what never came, not the evening's number.
    const missed = text(
      card({
        day: '2026-12-22',
        now: new Date('2026-12-21T20:56:00Z'),
        snapshots: [next],
        awaiting: { day: '2026-12-21', snapshots: [EVENING, PRECLOSE] },
        releasedOnceFrom: '2026-12-21',
        history: [],
      }),
    );
    expect(missed).toContain('awaiting result Benchmark 59% 3:55 PM run missed missed');
  });

  it('a missed run says so, never an older number; a late overnight number says so', () => {
    const missed = text(
      card({
        snapshots: [EVENING],
        now: new Date('2026-12-21T15:00:00Z'),
        releasedOnceFrom: '2026-12-21',
      }),
    );
    expect(missed).toContain('Mon, Dec 21, 2026 missed missed missed missed missed missed');
    expect(missed).toContain('Overnight: missed. Session and whole day: missed.');
    const late = { ...PRECLOSE, receivedAt: '2026-12-18T20:57:30.000Z' };
    expect(text(card({ snapshots: [late] }))).toContain(
      'Benchmark 59% 3:55 PM run late: in at 3:57 PM ET',
    );
    const after = { ...PRECLOSE, receivedAt: '2026-12-18T21:00:10.000Z' };
    const tooLate = text(card({ snapshots: [after], releasedOnceFrom: '2026-12-21' }));
    expect(tooLate).toContain('Mon, Dec 21, 2026 missed due 9:10 AM');
    expect(tooLate).toContain(
      'Overnight: missed (in at Fri, Dec 18, 4:00 PM ET, too late to count).',
    );
  });

  it('each note in the details names the run it comes from (N804)', () => {
    const rebuilt = {
      ...PREOPEN,
      indexes: PREOPEN.indexes.map((i) => (i.index === 'ndx' ? { ...i, rebuiltClose: true } : i)),
    };
    expect(text(card({ snapshots: [PRECLOSE, rebuilt] }))).toContain(
      'The prior close is the rebuilt one: the official close had not arrived (9:10 AM run).',
    );
    const both = text(card({ snapshots: [PRECLOSE, PREOPEN] }));
    expect(both).not.toContain('The prior close is the rebuilt one');
    expect(both).toContain(
      'Weights estimated: SPCX (4.12% of the index), until index fund holdings confirm them (9:10 AM run).',
    );

    const noVix = {
      ...PRECLOSE,
      indexes: PRECLOSE.indexes.map((i) => ({
        ...i,
        predictions: i.predictions.filter((x) => x.source !== 'vix'),
        fallbacks: [
          {
            label: 'co' as const,
            source: 'vix' as const,
            reason: 'VIX close for 2026-12-17 missing at the freeze',
          },
        ],
      })),
    };
    // Without its VIX the overnight number is the long-run average, and the note says why.
    const left =
      "Left out: VIX level (open above Friday's close), VIX close for 2026-12-17 missing at the freeze (3:55 PM run).";
    const alone = text(card({ snapshots: [noVix] }));
    expect(alone).toContain('Benchmark 56% 3:55 PM run');
    expect(alone).toContain(left);

    const more = text(
      card({
        snapshots: [
          noVix,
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
    expect(more).toContain('Setups that fired: strong pre-market (not yet proven; 9:10 AM run).');
    expect(more).toContain('Setups not checked: 2026-12-17 missing (9:10 AM run).');
    expect(more).toContain('no pre-market data (9:10 AM run).');
    expect(more).toContain(left);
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
    // Before rows were released once, the overnight number was the evening's: kept, and named.
    expect(text(newest)).toContain('+0.11% Benchmark 58% ✓ right evening run ML model 57% ✓ right');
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

  it('from the first pre-close session on, How it went shows each row’s own run only', () => {
    const at = (snapshots: (typeof RESULT)['snapshots'], from: string | null) => {
      const html = card({ history: [{ ...RESULT, snapshots, calls: [] }], releasedOnceFrom: from });
      return text(html.slice(html.indexOf('data-testid="outlook-history-2026-12-18"')));
    };
    const pre = {
      ...PRECLOSE,
      day: '2026-12-18',
      frozenAt: '2026-12-17T20:50:06.000Z',
      receivedAt: '2026-12-17T20:51:20.000Z',
    };
    const evening = RESULT.snapshots.filter((s) => s.snapshot === 'close');
    expect(at([pre, ...RESULT.snapshots], '2026-12-18')).toContain('+0.11% Benchmark 59% ✓ right');
    // Its pre-close run missed: the evening number does not stand in.
    expect(at(evening, '2026-12-17')).toContain('+0.11% Benchmark — ');
    expect(at(evening, null)).toContain('+0.11% Benchmark 58% ✓ right evening run');
  });

  it('no matrix without finished sessions', () => {
    expect(card()).not.toContain('outlook-history');
  });
});
