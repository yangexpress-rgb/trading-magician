import {
  CONTEXT_INSTRUMENT_ID,
  createDefinition,
  DEFAULT_TRIGGER,
  nyDate,
  sequentialIds,
  type Bar,
  type StrategyDefinition,
} from '@tm/domain';
import { describe, expect, it } from 'vitest';
import { simulate } from './engine';
import { A, ACCOUNT, B, closes, inputs, loaded } from './test-utils';
import type { InstrumentRef } from './index';

/**
 * N1001 (ADR 0262): a point-in-time group is read on each signal date. A stock is a candidate
 * only on the days it is a member: not before it joins, not after it leaves, even when its
 * bars run through the whole test.
 */

const N = 120;
const DROP = 20;
const LAST = 22; // OLD's last bar before the gap
const INSTRUMENTS = new Map<string, InstrumentRef>([
  [A, { symbol: 'LEAVER', assetClass: 'stock', lotSize: '1' }],
  [B, { symbol: 'JOINER', assetClass: 'stock', lotSize: '1' }],
]);
const keep = closes(
  '2024-01-02',
  Array.from({ length: N }, () => 200),
);
/** 110 until day 20, then 90: bought on day 21. */
const old = closes(
  '2024-01-02',
  Array.from({ length: N }, (_, i) => (i < DROP ? 110 : i <= LAST ? 90 : 30)),
);
const day = (bar: Bar | undefined) => nyDate(bar!.start);

/** Buys 10 of each member closing below 100, and holds until Exit when. */
function dipBuyer(exitBelow?: number): StrategyDefinition {
  const def = createDefinition(sequentialIds('d'));
  delete def.risk.trailingStopPct;
  def.entry.trigger = { ...DEFAULT_TRIGGER };
  def.exit.trigger = { ...DEFAULT_TRIGGER };
  const close = (id: string) =>
    ({
      kind: 'market',
      id,
      instrumentId: CONTEXT_INSTRUMENT_ID,
      field: 'close',
      interval: '1d',
      adjustment: 'split_and_dividend',
      session: 'regular',
      offset: 0,
    }) as const;
  const below = (id: string, level: number) =>
    ({
      kind: 'group',
      id: `${id}-g`,
      op: 'and',
      negate: false,
      children: [
        {
          kind: 'comparison',
          id,
          left: close(`${id}-m`),
          operator: 'lt',
          right: { kind: 'constant', id: `${id}-c`, value: String(level) },
        },
      ],
    }) as const;
  def.trade = {
    kind: 'group',
    universe: { type: 'list', instrumentIds: [A, B] },
    filter: structuredClone(below('dip', 100)) as never,
  };
  const order = {
    accountId: ACCOUNT,
    instrumentId: CONTEXT_INSTRUMENT_ID,
    quantity: { type: 'units', value: '10', rounding: 'down' },
    orderType: 'market',
    timeInForce: 'day',
    timing: { mode: 'immediate' },
  } as const;
  def.entry.orders = [{ ...order, id: 'buy', legLabel: 'buy', side: 'buy' }];
  def.exit.orders = [{ ...order, id: 'sell', legLabel: 'sell', side: 'close' }];
  if (exitBelow !== undefined)
    def.exit.condition = structuredClone(below('out', exitBelow)) as never;
  return def;
}

/** Both stocks close at 90 from day 20: each qualifies every day from then on. */
const dip = closes(
  '2024-01-02',
  Array.from({ length: N }, (_, i) => (i < DROP ? 110 : 90)),
);
void keep;
void old;
void LAST;

describe('group membership on each signal date (N1001)', () => {
  const JOIN = 40;
  const spans = new Map([
    // Leaves on day 10, before either stock dips.
    [A, [{ from: '2024-01-02', to: day(dip[10]) }]],
    // Joins on day 40, twenty sessions after it first qualified.
    [B, [{ from: day(dip[JOIN]), to: null }]],
  ]);
  const runWith = (memberSpans?: typeof spans) =>
    simulate({
      definition: dipBuyer(),
      instruments: INSTRUMENTS,
      inputs: inputs('2024-01-02', day(dip[N - 1]), { slippageBps: '0' }),
      data: loaded({ [A]: dip, [B]: dip }),
      members: [A, B],
      ...(memberSpans ? { memberSpans } : {}),
    });

  it('without a member history, both stocks are bought as soon as they qualify', () => {
    const r = runWith();
    const firstBuy = (id: string) => r.fills.find((f) => f.instrumentId === id)?.time;
    expect(firstBuy(A)).toBeDefined();
    expect(firstBuy(B)).toBeDefined();
    expect(nyDate(firstBuy(B)!) < day(dip[JOIN])).toBe(true);
  });

  it('a stock that left the group is never bought after it left', () => {
    const r = runWith(spans);
    expect(r.fills.filter((f) => f.instrumentId === A)).toEqual([]);
  });

  it('a stock that joins during the test is bought only from the day it joined', () => {
    const r = runWith(spans);
    const buys = r.fills.filter((f) => f.instrumentId === B);
    expect(buys.length).toBeGreaterThan(0);
    expect(nyDate(buys[0]!.time) >= day(dip[JOIN])).toBe(true);
  });
});
