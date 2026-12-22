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

  it('evening only: two segments then their total, benchmark and ML model beside, the real lock time', () => {
    const html = card({ snapshots: [EVENING] });
    const t = text(html);
    expect(t).toContain('No machine-learning model has passed its tests yet');
    expect(t).toContain('S&P 500 (SPX)');
    expect(t).toContain('Nasdaq-100 (NDX)');
    // Row-label spec v2: overnight, during the session, then the whole day; Monday names Friday.
    expect(t).toContain(
      'The chance each comparison comes out higher, worked out each trading day.',
    );
    const spx = t.slice(t.indexOf('S&P 500 (SPX)'), t.indexOf('Nasdaq-100 (NDX)'));
    expect(spx.indexOf("Open above Friday's close")).toBeLessThan(
      spx.indexOf('Close above the open'),
    );
    expect(spx.indexOf('Close above the open')).toBeLessThan(
      spx.indexOf("Close above Friday's close"),
    );
    expect(t).toContain(
      "Close above Friday's close the whole day 54% Benchmark: long-run average · ML model: none found in training (uses the long-run average)",
    );
    expect(t).toContain(
      "Open above Friday's close overnight 58% Benchmark: VIX level · ML model 57% (not yet proven)",
    );
    expect(t).toContain(
      'The first two are the two parts of the day: overnight, then the session. Together they make the third.',
    );
    // Once per card, not per index.
    expect(t.split('Together they make the third.').length).toBe(2);
    expect(html).toContain(
      'title="The 9:35 AM level compared with Friday&#x27;s close. 9:35 is used because opening prices take a few minutes to settle."',
    );
    expect(html).toContain(
      'title="The close compared with Friday&#x27;s close: the overnight move and the session together."',
    );
    expect(t).toContain('Typical one-day move: about ±1.10% (from the VIX at 17.39).');
    expect(t).toContain('As of the last evening run (locked Fri, Dec 18, 5:48 PM ET)');
    expect(t).not.toContain('evening,');
    expect(t).not.toContain('evening run Benchmark');
    expect(t).toContain('The ML model was fitted on data through 2024.');
  });

  it('evening + pre-open: the pre-market benchmark leads, evening-only rows are tagged', () => {
    const t = text(card({ snapshots: [EVENING, PREOPEN], calls: [CALL] }));
    expect(t).toContain(
      "Close above Friday's close the whole day 41% · leans down Benchmark: this morning's pre-market move · ML model 43% (not yet proven)",
    );
    expect(t).toContain('Updated with pre-market data (locked Mon, Dec 21, 9:10 AM ET)');
    expect(t).toContain("Open above Friday's close overnight 58% evening run Benchmark: VIX level");
    expect(t).toContain(
      'Pre-market by 9:05 AM: −0.21%; companies making up 93% of the index had traded.',
    );
    expect(t).toContain(
      'Your call: S&P 500 up, 70% sure. Saved 8:42 AM ET. You can change it until 9:30 AM. Why: Strong week, pre-market only a little lower',
    );
    // 58% and above: no lean words beside the number.
    expect(t).not.toContain('58% · leans down');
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
    expect(t).toContain(
      "Close above Friday's close the whole day 43% · leans down ML model (passed its tests) · Benchmark: this morning's pre-market move 41%",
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
        result: RESULT,
      }),
    );
    expect(t).toContain('Calls for today closed at 9:30 AM.');
    expect(t).toContain('3. How it went: Fri, Dec 18, 2026');
    // Friday's session: its prior close is Thursday's. Same names and order, result first.
    expect(t).toContain(
      "Close above Thursday's close: yes, +0.42%. Benchmark leaned down (41% up): wrong. ML model leaned down (43% up): wrong. You: up, 60% sure: right.",
    );
    expect(t).toContain(
      "Open above Thursday's close: yes, +0.11%. Benchmark leaned up (58%): right. ML model leaned up (57%): right.",
    );
    expect(t).not.toMatch(/Open above Thursday's close: yes, \+0\.11%[^C]*You:/);
    expect(t).toContain('Close above the open: no, −0.41%.');
    const r = t.slice(t.indexOf('3. How it went'));
    expect(r.indexOf("Open above Thursday's close")).toBeLessThan(
      r.indexOf('Close above the open'),
    );
    expect(r.indexOf('Close above the open')).toBeLessThan(
      r.indexOf("Close above Thursday's close"),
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
    expect(text(card({ result: at(0.5) }))).toContain(
      'Close above the open: yes, +0.31%. Benchmark no lean (50%).',
    );
    expect(text(card({ result: at(0.497) }))).toContain(
      'Close above the open: yes, +0.31%. Benchmark leaned down (49.70% up): wrong.',
    );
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
    expect(t).toContain("Open above Thursday's close overnight");
    expect(t).toContain("Close above Thursday's close the whole day");
    expect(t).toContain("Up means you expect the index to close above Thursday's close.");
    expect(t).not.toContain('Friday');
  });

  it('a flat result reads unchanged', () => {
    const flat = {
      ...RESULT,
      outcomes: RESULT.outcomes.map((o) => ({ ...o, cc: 0 })),
    };
    const t = text(card({ result: flat }));
    expect(t).toMatch(/Close above Thursday's close: unchanged\./);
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
    const t = text(card({ result: late }));
    expect(t).toContain(
      'Provisional: 2 members left out (0.31% of weight), until the official close is in.',
    );
    expect(text(card({ result: RESULT }))).not.toContain('Provisional');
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
    const t = text(card({ result: official }));
    expect(t).toContain(
      '1 member left out (6.50% of weight). No overnight or session result: members holding 6.50% of weight had no bar.',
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
    const l = text(card({ result: light }));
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
    const html = card({ result: RESULT, history: [RESULT, older] });
    expect(html).toContain('<details data-testid="outlook-history">');
    const matrix = html.slice(html.indexOf('data-testid="outlook-history"'));
    expect(text(matrix)).toContain('Results by date (2 sessions)');
    expect(text(matrix)).toContain(
      'S&P 500 Nasdaq-100 Overnight Session Whole day Overnight Session Whole day',
    );
    // Newest first; the same figures and marks as the lines above the matrix.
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
