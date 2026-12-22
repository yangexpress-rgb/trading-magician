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
 * A held stock whose bars stop (ADR 0217): closed at its last price at the end of its last bar,
 * never at the next price after a long gap, which may be another company's. The run gives its
 * result with those shares at zero too.
 */

const N = 120;
const DROP = 20;
const LAST = 22; // OLD's last bar before the gap
const INSTRUMENTS = new Map<string, InstrumentRef>([
  [A, { symbol: 'OLD', assetClass: 'stock', lotSize: '1' }],
  [B, { symbol: 'KEEP', assetClass: 'stock', lotSize: '1' }],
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

const run = (series: Bar[], def = dipBuyer(), patch: Parameters<typeof inputs>[2] = {}) =>
  simulate({
    definition: def,
    instruments: INSTRUMENTS,
    inputs: inputs('2024-01-02', '2024-06-20', { slippageBps: '0', ...patch }),
    data: loaded({ [A]: series, [B]: keep }),
    members: [A, B],
  });

describe('a held stock whose bars stop', () => {
  it('for good: closes at the last price, and gives the result at zero too', () => {
    const r = run(old.slice(0, LAST + 1));
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0]).toMatchObject({
      status: 'closed',
      exitReason: 'bars_stopped',
      exitTime: old[LAST]!.end,
      netPnl: '0',
    });
    expect(r.metrics.finalEquity).toBe('100000');
    expect(r.metrics.stoppedBars).toEqual({
      positions: [
        {
          symbol: 'OLD',
          lastDay: day(old[LAST]),
          nextDay: null,
          quantity: '10',
          price: '90',
          value: '900',
        },
      ],
      finalEquityAtZero: '99100',
      netReturnPctAtZero: '-0.9',
    });
    const w = r.warnings.find((x) => x.code === 'bars_stopped');
    expect(w?.message).toContain(`OLD (${day(old[LAST])})`);
    // No sell order that expires every day, and nothing open at the end.
    expect(r.warnings.map((x) => x.code)).not.toContain('day_expired');
    expect(r.warnings.map((x) => x.code)).not.toContain('open_at_end');
  });

  it('and start again after more than 20 sessions: never sold at the new price', () => {
    const back = LAST + 22; // 21 sessions missed
    const r = run([...old.slice(0, LAST + 1), ...old.slice(back)], dipBuyer(50));
    const [first] = r.trades;
    expect(first).toMatchObject({ exitReason: 'bars_stopped', netPnl: '0' });
    expect(r.fills.filter((f) => f.cycle === first!.cycle).map((f) => f.price)).toEqual([
      '90',
      '90',
    ]);
    expect(r.metrics.stoppedBars?.positions[0]).toMatchObject({
      lastDay: day(old[LAST]),
      nextDay: day(old[back]),
    });
  });

  it('for 20 sessions or fewer: held through, and sold at the first price after', () => {
    const back = LAST + 21; // 20 sessions missed
    const r = run([...old.slice(0, LAST + 1), ...old.slice(back)], dipBuyer(50));
    expect(r.metrics.stoppedBars).toBeUndefined();
    expect(r.trades[0]?.exitReason).not.toBe('bars_stopped');
    expect(r.trades[0]).toMatchObject({ status: 'closed', netPnl: '-600' });
  });

  it('within 20 sessions of the end of the run: still open, as before', () => {
    const last = N - 21; // 20 sessions of the run without a bar
    const flat = closes(
      '2024-01-02',
      Array.from({ length: N }, (_, i) => (i < DROP ? 110 : 90)),
    );
    const end = { to: day(keep.at(-1)) };
    const open = simulate({
      definition: dipBuyer(),
      instruments: INSTRUMENTS,
      inputs: inputs('2024-01-02', end.to, { slippageBps: '0' }),
      data: loaded({ [A]: flat.slice(0, last + 1), [B]: keep }),
      members: [A, B],
    });
    expect(open.trades[0]?.status).toBe('open');
    expect(open.metrics.stoppedBars).toBeUndefined();
  });

  it('on the day an order was decided: the order is canceled, not filled after the gap', () => {
    const r = run([...old.slice(0, DROP + 1), ...old.slice(DROP + 40)]);
    // Decided on OLD's last bar; the first price after the gap is another company's.
    expect(r.fills.filter((f) => f.time <= old[DROP + 39]!.end)).toEqual([]);
    expect(r.metrics.stoppedBars).toBeUndefined();
  });

  it('leaving the index is not a stop: the series runs on past the membership', () => {
    const flat = closes(
      '2024-01-02',
      Array.from({ length: N }, (_, i) => (i < DROP ? 110 : 90)),
    );
    const r = simulate({
      definition: dipBuyer(),
      instruments: INSTRUMENTS,
      inputs: inputs('2024-01-02', '2024-06-20', { slippageBps: '0' }),
      data: loaded({ [A]: flat, [B]: keep }),
      members: [A, B],
      memberSpans: new Map([
        [A, [{ from: '2024-01-02', to: day(flat[LAST + 1]) }]],
        [B, [{ from: '2024-01-02', to: null }]],
      ]),
    });
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0]?.status).toBe('open');
    expect(r.metrics.stoppedBars).toBeUndefined();
  });

  it('takes the slippage at the close, and a run without a stop reads as before', () => {
    const r = run(old.slice(0, LAST + 1), dipBuyer(), { slippageBps: '10' });
    expect(r.metrics.stoppedBars?.positions[0]?.price).toBe('89.91');
    const plain = run(
      closes(
        '2024-01-02',
        Array.from({ length: N }, (_, i) => (i < DROP ? 110 : 90)),
      ),
    );
    expect(plain.metrics).not.toHaveProperty('stoppedBars');
  });

  describe('when the feed carries the last price with no volume (N801)', () => {
    /** OLD with bars `from` to `to` (exclusive) carried at its last price, no volume. */
    const carried = (from: number, to: number, bars = old) =>
      bars.map((b, i) => {
        if (i < from || i >= to) return b;
        const last = bars[from - 1]!.close;
        return { ...b, open: last, high: last, low: last, close: last, volume: b.volume.times(0) };
      });
    const same = (a: ReturnType<typeof run>, b: ReturnType<typeof run>) => {
      expect(a.trades).toEqual(b.trades);
      expect(a.metrics).toEqual(b.metrics);
    };

    it('for more than 20 sessions: exactly as if there were no bars', () => {
      const back = LAST + 22;
      const r = run(carried(LAST + 1, back), dipBuyer(50));
      expect(r.metrics.stoppedBars?.positions[0]).toMatchObject({
        lastDay: day(old[LAST]),
        nextDay: day(old[back]),
        price: '90',
      });
      same(r, run([...old.slice(0, LAST + 1), ...old.slice(back)], dipBuyer(50)));
    });

    it('to the end of the run: closes on the last day it traded', () => {
      same(run(carried(LAST + 1, N)), run(old.slice(0, LAST + 1)));
    });

    it('never buys at a carried price', () => {
      // The dip is first seen on the last day it traded, so the order would fill on a carried bar.
      const r = run(carried(DROP + 1, N));
      expect(r.fills).toEqual([]);
    });

    it('for 20 sessions: held through, as a short halt is', () => {
      const r = run(carried(LAST + 1, LAST + 21), dipBuyer(50));
      expect(r.metrics.stoppedBars).toBeUndefined();
      expect(r.trades[0]).toMatchObject({ status: 'closed', netPnl: '-600' });
    });

    it('a stock tested alone keeps its days, so the stop is still seen', () => {
      const def = dipBuyer();
      if (def.trade?.kind !== 'group' || def.trade.universe.type !== 'list') throw new Error();
      def.trade.universe.instrumentIds = [A];
      const r = simulate({
        definition: def,
        instruments: INSTRUMENTS,
        inputs: inputs('2024-01-02', '2024-06-20', { slippageBps: '0' }),
        data: loaded({ [A]: carried(LAST + 1, N) }),
        members: [A],
      });
      expect(r.trades[0]).toMatchObject({ exitReason: 'bars_stopped', exitTime: old[LAST]!.end });
    });

    it('a feed that never reports volume is taken as it is', () => {
      const flat = Array.from({ length: N }, (_, i) => (i < DROP ? 110 : 90));
      const silent = closes('2024-01-02', flat).map((b) => ({ ...b, volume: b.volume.times(0) }));
      expect(run(silent).metrics.stoppedBars).toBeUndefined();
    });
  });
});
