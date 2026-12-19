import { AlpacaRequestError } from '@tm/alpaca';
import { describe, expect, it } from 'vitest';
import { nearMoneySteps, probeSteps, runAlpacaProbe } from '../src/alpaca-probe';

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

  it('the second check asks only near-money SPX and SPXW snapshots, no index data again', async () => {
    const steps = nearMoneySteps(now, 6850);
    expect(steps.map((s) => s.path)).toEqual([
      '/v1beta1/options/snapshots/SPX',
      '/v1beta1/options/snapshots/SPXW',
      '/v1beta1/options/snapshots/SPX',
      '/v1beta1/options/snapshots/SPXW',
    ]);
    for (const s of steps) {
      expect(s.query).toMatchObject({
        strike_price_gte: '6644',
        strike_price_lte: '7056',
        expiration_date_gte: '2026-12-19',
        expiration_date_lte: '2027-01-23',
        limit: '20',
      });
    }
    expect(steps.map((s) => s.query.feed)).toEqual(['opra', 'opra', 'indicative', 'indicative']);
    const asked: string[] = [];
    const client = {
      data: async <T>(path: string): Promise<T> => {
        asked.push(path);
        return { snapshots: {} } as T;
      },
    };
    const answer = await runAlpacaProbe(client, now, 6850);
    expect(answer.steps).toHaveLength(4);
    expect(asked.every((p) => p.includes('/options/'))).toBe(true);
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
