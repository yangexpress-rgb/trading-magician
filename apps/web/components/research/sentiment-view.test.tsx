import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }) }));
import { PlatformFeeds } from '../integrations/platform-feeds';
import { SentimentView, type SentimentData } from './sentiment-view';

/** Fear & Greed read from CNN again (N936): Behind and Too old only when the stored day lags. */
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

describe('Fear & Greed freshness (N936)', () => {
  it('shows the value with its date, and Behind when a day is missing', () => {
    const t = page();
    expect(t).toMatch(/As of Dec 22, 2026.* Behind/);
    expect(t).toMatch(/F&G is behind: last reading [^.]*Dec 22, 2026/);
    expect(t).not.toContain('Not updating');
    expect(t).not.toContain('It is more than 3 trading days old');
  });

  it('says nothing about freshness when the latest day is stored', () => {
    const t = page({ freshness: 'current' });
    expect(t).not.toContain('Behind');
    expect(t).not.toContain('F&G is behind');
  });

  it('adds that strategies read it as unknown once it is too old', () => {
    const t = page({ freshness: 'too_old' });
    expect(t).toContain('Too old');
    expect(t).toContain('It is more than 3 trading days old: strategies read it as unknown.');
  });

  it('says when the first value comes when none is stored', () => {
    const t = page({ reading: null, history: [], freshness: 'none' });
    expect(t).toContain('No values are stored yet');
  });

  const feeds = (lastError: string | null) =>
    text(
      renderToStaticMarkup(
        <PlatformFeeds
          fng={{
            lastOkAt: '2026-12-22T23:00:00.000Z',
            lastError,
            first: '2021-12-22',
            last: '2026-12-22',
            days: 1250,
          }}
          prefs={prefs}
        />,
      ),
    );

  it('is listed as working under Data feeds, or with its last error', () => {
    expect(feeds(null)).toContain('Working');
    expect(feeds(null)).toContain('2021-12-22 to 2026-12-22');
    const failed = feeds('CNN refused the request as a bot (418)');
    expect(failed).toContain('Last read failed');
    expect(failed).toContain('(418)');
  });
});
