import { AlpacaRequestError } from '@tm/alpaca';
import { describe, expect, it } from 'vitest';
import {
  nextMonthly,
  nextWeekday,
  occParts,
  probeSteps,
  runAlpacaProbe,
  secondCheckSteps,
} from '../src/alpaca-probe';

/**
 * The owner's one-off Alpaca coverage check (outlook-model 4): fixed GET requests through the
 * admin's key, each reported with its status and a short summary; a refusal is reported, not
 * worked around.
 */

const now = new Date('2026-12-19T12:00:00Z');

describe('the Alpaca coverage check', () => {
  it('asks only fixed index and SPX option requests, the OPRA feed by name', () => {
    const steps = probeSteps(now);
    expect(new Set(steps.map((s) => s.path))).toEqual(
      new Set([
        '/v1beta1/indices/latest/values',
        '/v1beta1/indices/bars',
        '/v1beta1/indices/values',
        '/v1beta1/options/snapshots/SPX',
      ]),
    );
    expect(steps.filter((s) => s.path.includes('/indices/')).map((s) => s.query.symbols)).toEqual(
      expect.arrayContaining(['SPX', 'NDX', 'VIX']),
    );
    expect(steps.filter((s) => s.query.feed === 'opra')).toHaveLength(2);
    expect(steps.every((s) => !s.path.includes('QQQ') && !s.query.symbols?.includes('QQQ'))).toBe(
      true,
    );
  });

  it('the second check: fixed option requests on OPRA, dates from the New York day', () => {
    expect(nextMonthly('2026-12-19')).toBe('2027-01-15');
    expect(nextMonthly('2026-12-18')).toBe('2026-12-18');
    expect(nextWeekday('2026-12-19', 1)).toBe('2026-12-21');
    expect(nextWeekday('2026-12-21', 1)).toBe('2026-12-28');
    expect(nextWeekday('2026-12-21', 3)).toBe('2026-12-23');
    // Saturday 2026-12-19 07:30 New York.
    const steps = secondCheckSteps(now);
    expect(steps.map((s) => [s.path, s.query.expiration_date ?? null])).toEqual([
      ['/v1beta1/options/snapshots/SPX', '2027-01-15'],
      ['/v1beta1/options/snapshots/SPX', '2026-12-21'],
      ['/v1beta1/options/snapshots/SPX', '2026-12-23'],
      ['/v1beta1/options/snapshots/SPXW', null],
      ['/v1beta1/options/snapshots/SPX', '2026-12-19'],
    ]);
    expect(steps.every((s) => s.query.feed === 'opra' && !('root_symbol' in s.query))).toBe(true);
    expect(steps[0]!.query).toMatchObject({
      strike_price_gte: '7082',
      strike_price_lte: '7521',
      limit: '1000',
    });
    // Late evening UTC is still the same New York day.
    expect(secondCheckSteps(new Date('2026-12-22T03:00:00Z'))[4]!.query.expiration_date).toBe(
      '2026-12-21',
    );
    expect(occParts('SPXW261221C07300000')).toEqual({
      root: 'SPXW',
      expiry: '2026-12-21',
      type: 'C',
      strike: 7300,
    });
  });

  it('the second check counts roots, shows the contract nearest the level and stops at a 403', async () => {
    const asked: string[] = [];
    const client = {
      data: async <T>(path: string, query: Record<string, unknown> = {}): Promise<T> => {
        asked.push(`${path} ${String(query.expiration_date)}`);
        if (path.endsWith('/SPXW')) throw new AlpacaRequestError(404, undefined, 'not found');
        if (query.expiration_date === '2026-12-23')
          throw new AlpacaRequestError(403, undefined, 'insufficient grants');
        return {
          snapshots: {
            SPX270115C07100000: { latestQuote: { ap: 1, bp: 1 } },
            SPXW270115P07300000: {
              latestQuote: { ap: 2, bp: 1.9 },
              impliedVolatility: 0.12,
              greeks: { delta: -0.48 },
            },
            SPXW270115C07300000: { latestQuote: { ap: 3, bp: 2.9 }, impliedVolatility: 0.11 },
          },
        } as T;
      },
    };
    const answer = await runAlpacaProbe(client, now, 'second');
    // Monthly, Monday, then the Wednesday 403 ends the list: SPXW and same day not asked.
    expect(answer.steps.map((s) => s.status)).toEqual([200, 200, 403]);
    expect(asked).toHaveLength(3);
    const first = answer.steps[0]!.summary as Record<string, unknown>;
    expect(first.roots).toEqual({ SPX: 1, SPXW: 2 });
    expect(first.withImpliedVolatility).toBe(2);
    expect(first.withGreeks).toBe(1);
    expect((first.nearTheMoney as { symbol: string }).symbol).toBe('SPXW270115C07300000');
    // A 404 is recorded and the check goes on.
    const noWed = {
      data: async <T>(path: string): Promise<T> => {
        if (path.endsWith('/SPXW')) throw new AlpacaRequestError(404, undefined, 'not found');
        return { snapshots: {} } as T;
      },
    };
    const all = await runAlpacaProbe(noWed, now, 'second');
    expect(all.steps.map((s) => s.status)).toEqual([200, 200, 200, 404, 200]);
  });

  it('reports each status and a short summary, and a refusal as it came', async () => {
    const asked: string[] = [];
    const client = {
      data: async <T>(path: string, query: Record<string, unknown> = {}): Promise<T> => {
        asked.push(`${path} ${String(query.symbols ?? query.feed)}`);
        if (path.endsWith('/latest/values') && query.symbols === 'NDX')
          throw new AlpacaRequestError(403, 40310000, 'subscription does not permit querying NDX');
        if (path.includes('/options/') && query.feed === 'opra')
          throw new AlpacaRequestError(403, undefined, 'OPRA agreement is not signed');
        if (path.includes('/options/'))
          return {
            snapshots: {
              SPXW261219C06000000: {
                latestQuote: { ap: 12.3, bp: 12.1 },
                greeks: { delta: 0.5 },
                impliedVolatility: 0.14,
              },
              SPXW261219P06000000: { latestQuote: { ap: 1, bp: 0.9 } },
            },
            next_page_token: null,
          } as T;
        if (path.endsWith('/bars'))
          return {
            bars: {
              [String(query.symbols)]: [
                { t: '2016-01-04T05:00:00Z', o: 1, h: 2, l: 0.5, c: 1.5 },
                { t: '2016-01-05T05:00:00Z', o: 1.5, h: 2, l: 1, c: 1.8 },
              ],
            },
            next_page_token: 'x',
          } as T;
        return {
          values: { [String(query.symbols)]: { t: '2026-12-18T21:15:00Z', v: 6800.5 } },
        } as T;
      },
    };
    const r = await runAlpacaProbe(client, now);
    expect(r.ranAt).toBe(now.toISOString());
    expect(r.steps).toHaveLength(probeSteps(now).length);
    expect(asked).toHaveLength(r.steps.length);
    const by = (name: string) => r.steps.find((s) => s.name === name);
    expect(by('NDX latest value')).toMatchObject({
      status: 403,
      message: 'subscription does not permit querying NDX',
    });
    expect(by('SPX latest value')).toMatchObject({
      status: 200,
      summary: { SPX: { n: 1, first: { v: 6800.5 } } },
    });
    expect(by('SPX daily bars, oldest')?.summary).toMatchObject({
      nextPage: true,
      SPX: { n: 2, first: { t: '2016-01-04T05:00:00Z' }, last: { t: '2016-01-05T05:00:00Z' } },
    });
    expect(by('SPX option snapshots, opra')).toMatchObject({
      status: 403,
      message: 'OPRA agreement is not signed',
    });
    expect(by('SPXW option snapshots, indicative')?.summary).toMatchObject({
      contracts: 2,
      withQuote: 2,
      withGreeks: 1,
      withImpliedVolatility: 1,
      example: { symbol: 'SPXW261219C06000000', impliedVolatility: 0.14 },
    });
  });
});
