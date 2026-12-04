import { BrokerRejectedError, type BrokerAdapter, type ContractListEntry } from '@tm/domain';
import { describe, expect, it } from 'vitest';
import { pickProbeCall, probeDue, runUncoveredProbe, UNCOVERED_PROBE } from './uncovered-probe';

const c = (strike: number, expiry = '2027-01-08'): ContractListEntry => ({
  symbol: `SPY270108C00${strike}000`,
  expiry,
  right: 'call',
  strike: String(strike),
  multiplier: '100',
  standard: true,
});

const quiet = { info: () => undefined, warn: () => undefined };
// Friday 2026-12-04, 10:00 ET: 30 minutes into the session.
const AT = new Date('2026-12-04T15:00:00Z');

describe('uncovered probe (P0b, N561)', () => {
  it('goes only on its day, 15 minutes into the session and not near the close', () => {
    expect(probeDue(new Date('2026-12-04T14:40:00Z'), '2026-12-04')).toBe(false);
    expect(probeDue(new Date('2026-12-04T14:45:00Z'), '2026-12-04')).toBe(true);
    expect(probeDue(new Date('2026-12-04T20:45:00Z'), '2026-12-04')).toBe(false);
    expect(probeDue(AT, '2026-12-05')).toBe(false);
  });

  it('picks the call nearest a $2 mid with a bid of at least 0.50', () => {
    const quotes = new Map([
      [c(760).symbol, { bid: '3.10', ask: '3.30' }],
      [c(770).symbol, { bid: '1.90', ask: '2.05' }],
      [c(800).symbol, { bid: '0.20', ask: '0.30' }],
    ]);
    const pick = pickProbeCall([c(760), c(770), c(800)], quotes, '2026-12-04');
    expect(pick?.contract.strike).toBe('770');
    expect(pick?.bid.toString()).toBe('1.9');
  });

  const adapter = (over: Partial<BrokerAdapter>): BrokerAdapter =>
    ({
      optionContracts: () => Promise.resolve([c(770)]),
      optionQuotes: () => Promise.resolve(new Map([[c(770).symbol, { bid: '1.90', ask: '2.05' }]])),
      cancelOrder: () => Promise.resolve(),
      ...over,
    }) as unknown as BrokerAdapter;

  it('records the broker refusal verbatim and never tries again', async () => {
    const sent: string[] = [];
    const state = { done: false };
    const options = {
      db: undefined as never,
      brokers: undefined,
      privateKey: undefined,
      logger: quiet,
      accountId: '09744f79-2665-4456-b091-3f412b71a9b1',
      date: '2026-12-04',
      now: () => AT,
      adapter: adapter({
        submitOrder: (r) => {
          sent.push(`${r.clientOrderId} ${r.positionIntent} ${r.symbol} ${r.limitPrice}`);
          return Promise.reject(
            new BrokerRejectedError(
              'refused',
              'account not eligible to trade uncovered option contracts',
            ),
          );
        },
      }),
    };
    const out = await runUncoveredProbe(options, state);
    expect(out).toEqual({
      kind: 'refused',
      contract: c(770).symbol,
      limit: '1.90',
      message: 'account not eligible to trade uncovered option contracts',
    });
    expect(await runUncoveredProbe(options, state)).toEqual({ kind: 'waiting' });
    expect(sent).toEqual([`${UNCOVERED_PROBE.clientOrderId} sell_to_open ${c(770).symbol} 1.90`]);
  });

  it('buys a filled test call back at once at market', async () => {
    const sent: string[] = [];
    const out = await runUncoveredProbe(
      {
        db: undefined as never,
        brokers: undefined,
        privateKey: undefined,
        logger: quiet,
        accountId: 'a',
        date: '2026-12-04',
        now: () => AT,
        sleep: () => Promise.resolve(),
        adapter: adapter({
          submitOrder: (r) => {
            sent.push(`${r.positionIntent} ${r.orderType}`);
            return Promise.resolve({ brokerOrderId: r.clientOrderId });
          },
          orderUpdates: (_a, id) =>
            Promise.resolve([
              {
                brokerOrderId: id,
                clientOrderId: id,
                eventId: `${id}:f`,
                kind: 'fill',
                rawStatus: 'filled',
                at: AT.toISOString(),
                fill: { quantity: '1', price: id.endsWith('close') ? '2.00' : '1.90', fee: '0' },
              },
            ]),
        }),
      },
      { done: false },
    );
    expect(sent).toEqual(['sell_to_open limit', 'buy_to_close market']);
    expect(out).toMatchObject({
      kind: 'filled_and_closed',
      fillPrice: '1.90',
      closeUpdates: ['fill (filled) 1 @ 2.00'],
    });
  });
});
