import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }) }));
import { PlatformFeeds } from '../integrations/platform-feeds';
import { SentimentView, type SentimentData } from './sentiment-view';

/** Fear & Greed is no longer read from CNN: the last stored value shows with its date (N806). */
const prefs = { timeZone: 'America/New_York', locale: 'en-US' };

const data = (over: Partial<SentimentData> = {}): SentimentData => ({
  reading: {
    components: {},
    score: 41.2,
    rating: 'fear',
    at: '2026-12-22T22:59:00.000Z',
    previousClose: 44,
    previous1Week: 50,
    previous1Month: 60,
    previous1Year: 30,
    fetchedAt: '2026-12-22T23:00:00.000Z',
  },
  history: [
    ['2026-12-21', 44],
    ['2026-12-22', 41.2],
  ],
  latestDay: null,
  componentsSince: null,
  freshness: 'behind',
  health: {
    pollStatus: 'done',
    lastPollAt: '2026-12-22T23:00:00.000Z',
    lastOkAt: '2026-12-22T23:00:00.000Z',
    lastError: null,
    backfillNote: null,
    backfillStatus: null,
  },
  attribution: 'Source: CNN Fear & Greed Index',
  chart: { fngId: null, spyId: null, qqqId: null, vixId: null },
  ...over,
});

const text = (html: string) =>
  html
    .replace(/<!-- -->/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ');
const page = (over: Partial<SentimentData> = {}) =>
  text(renderToStaticMarkup(<SentimentView data={data(over)} prefs={prefs} />));

describe('Fear & Greed is not updating (N806)', () => {
  it('shows the last value with its date and says so', () => {
    const t = page();
    expect(t).toMatch(/As of Dec 22, 2026.* Not updating/);
    expect(t).toMatch(/F&G is not updating: last reading [^.]*Dec 22, 2026/);
    expect(t).not.toContain('Behind');
    expect(t).not.toContain('It is more than 3 trading days old');
  });

  it('adds that strategies read it as unknown once it is too old', () => {
    expect(page({ freshness: 'too_old' })).toContain(
      'It is more than 3 trading days old: strategies read it as unknown.',
    );
  });

  it('promises no later value when none is stored', () => {
    const t = page({ reading: null, history: [], freshness: 'none' });
    expect(t).toContain('Not updating: the app no longer reads CNN');
  });

  it('is listed as not updating under Data feeds', () => {
    const t = text(
      renderToStaticMarkup(
        <PlatformFeeds
          fng={{
            lastOkAt: '2026-12-22T23:00:00.000Z',
            first: '2021-12-22',
            last: '2026-12-22',
            days: 1250,
          }}
          prefs={prefs}
        />,
      ),
    );
    expect(t).toContain('Not updating');
    expect(t).toContain('2021-12-22 to 2026-12-22');
  });
});
