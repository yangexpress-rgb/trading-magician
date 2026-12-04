import { tradingDays } from '@tm/domain';
import { describe, expect, it } from 'vitest';
import {
  clustered,
  compare,
  confirmed,
  controlledGap,
  DEFINITIONS,
  evaluate,
  extractEvents,
  passBar,
  rawGap,
  type DaySeries,
  type EvalEvent,
  type EvalInput,
} from './flow-eval';
import { reactionDate } from './flow-eval-run';

/** Flow signals P2 (brief v0.2 §7, N562): the evaluation's arithmetic and its point-in-time rules. */

const primary = DEFINITIONS[0]!;

describe('clustered standard errors', () => {
  it('one item per cluster: the robust two-sample variance with the G/(G−1) correction', () => {
    // yes: 1, 3 (mean 2); no: 0, 2, 4 (mean 2) → gap 0
    const rows = [
      { yes: true, r: 1, date: 'a' },
      { yes: true, r: 3, date: 'b' },
      { yes: false, r: 0, date: 'c' },
      { yes: false, r: 2, date: 'd' },
      { yes: false, r: 4, date: 'e' },
    ];
    const g = rawGap(rows);
    expect(g.gap).toBeCloseTo(0, 12);
    // Σ (a e)² = 2·(½·1)² + 2·(⅓·2)² = 0.5 + 8/9; × 5/4
    const v = (0.5 + 8 / 9) * (5 / 4);
    const c = clustered(
      rows.map((x) => ({
        cell: x.yes ? 'y' : 'n',
        weight: x.yes ? 0.5 : -1 / 3,
        value: x.r + (x.yes ? 1 : 0),
        cluster: x.date,
      })),
    );
    expect(c.estimate).toBeCloseTo(1, 12);
    expect(c.se).toBeCloseTo(Math.sqrt(v), 12);
  });

  it('items on the same date share one cluster, so correlated events don’t count as independent', () => {
    const many = Array.from({ length: 40 }, (_, i) => ({
      yes: i % 2 === 0,
      // Each date moves everything together; confirmed are a bit better.
      r: (Math.floor(i / 4) % 2 ? 0.02 : -0.02) + (i % 2 === 0 ? 0.001 : 0),
      date: `d${Math.floor(i / 4)}`,
    }));
    const byDate = rawGap(many);
    const byItem = rawGap(many.map((x, i) => ({ ...x, date: `x${i}` })));
    expect(byDate.gap).toBeCloseTo(byItem.gap as number, 12);
    expect(byDate.clusters).toBe(10);
    expect(byItem.clusters).toBe(40);
  });
});

describe('the same-day-return control (§7.2)', () => {
  it('a gap that is only day-T momentum mostly disappears within quintiles', () => {
    // Forward return = day return / 2; confirmed are exactly the biggest up days.
    const rows = Array.from({ length: 100 }, (_, i) => {
      const day = i / 1000;
      return {
        yes: i >= 80,
        r: day / 2,
        date: `d${i}`,
        dayReturn: day,
        key: String(i).padStart(3, '0'),
      };
    });
    const raw = rawGap(rows);
    const ctl = controlledGap(rows);
    expect(raw.gap as number).toBeGreaterThan(0.02);
    // All confirmed sit in the top quintile, which has no unconfirmed: nothing to compare.
    expect(ctl.dropped).toBe(5);
    expect(ctl.gap).toBeNull();
  });

  it('weights the within-quintile differences by events and recovers a real edge', () => {
    const rows = Array.from({ length: 200 }, (_, i) => {
      const day = (i % 50) / 1000;
      const yes = i % 4 === 0;
      return {
        yes,
        r: day + (yes ? 0.003 : 0),
        date: `d${i % 37}`,
        dayReturn: day,
        key: String(i).padStart(3, '0'),
      };
    });
    const ctl = controlledGap(rows);
    expect(ctl.dropped).toBe(0);
    expect(ctl.quintiles.reduce((a, q) => a + q.n, 0)).toBe(200);
    // Within a quintile the confirmed and unconfirmed day returns are spread alike only
    // roughly; the estimate stays close to the built-in 0.3%.
    expect(ctl.gap as number).toBeGreaterThan(0.002);
    expect(ctl.gap as number).toBeLessThan(0.004);
  });
});

describe('the pass bar (§7.3)', () => {
  const fake = (raw: number, ctl: number, t: number) =>
    ({
      raw: { gap: raw, t: 0, clusters: 0 },
      controlled: { gap: ctl, t, clusters: 0, quintiles: [], dropped: 0 },
      survival: raw > 0 ? ctl / raw : null,
    }) as unknown as Parameters<typeof passBar>[1];
  it('needs all four', () => {
    expect(passBar(5, fake(0.002, 0.0011, 2.1)).passes).toBe(true);
    expect(passBar(5, fake(0.00099, 0.0009, 5)).materiality).toBe(false);
    expect(passBar(5, fake(0.001, 0.0005, 2)).passes).toBe(true); // boundaries inclusive
    expect(passBar(5, fake(0.002, 0.00099, 3)).survival).toBe(false);
    expect(passBar(5, fake(0.002, 0.0015, 1.99)).significance).toBe(false);
    expect(passBar(5, fake(-0.002, -0.002, 3)).direction).toBe(false);
  });
});

describe('events (§7.1)', () => {
  const DAYS = tradingDays('2020-01-02', '2020-06-30');
  const ID = 'A';
  function build(closes: number[], opens?: number[]): DaySeries {
    return {
      dates: DAYS.slice(0, closes.length),
      close: closes,
      open: opens ?? closes.map((c) => c * 0.99),
    };
  }
  // Flat at 100 for 25 days, a breakout on day 25, again on 35 (within 10), 36 (after), then flat.
  const closes = DAYS.map((_, i) =>
    i < 25 ? 100 : i < 35 ? 101 : i === 35 ? 102 : i === 36 ? 103 : 103,
  );
  const base = (over: Partial<EvalInput> = {}): EvalInput => ({
    series: new Map([[ID, build(closes)]]),
    spy: { dates: DAYS, close: DAYS.map((_, i) => 300 + i), open: DAYS.map((_, i) => 300 + i) },
    members: [{ instrumentId: ID, from: '2020-01-01', to: null }],
    factors: new Map([
      [
        ID,
        new Map([
          [DAYS[25]!, { abnormal: 1.5, close: 0.75 }],
          [DAYS[36]!, { abnormal: 1.6, close: null }],
        ]),
      ],
    ]),
    earningsDays: new Map([[ID, new Set([DAYS[25]!])]]),
    reactionDays: new Map(),
    window: { from: '2020-01-01', to: '2020-12-31' },
    ...over,
  });

  it('breakouts are strict, the cooldown is 10 trading days, unknown is never confirmed', () => {
    const { events, counts } = extractEvents(base());
    expect(events.map((e) => e.date)).toEqual([DAYS[25], DAYS[36]]);
    expect(counts.breakoutDays).toBe(3);
    expect(counts.suppressedByCooldown).toBe(1);
    expect(confirmed(events[0]!, primary)).toBe(true); // inclusive at 1.5 and 0.75
    expect(confirmed(events[1]!, primary)).toBe(false); // close location unknown
    expect(events[0]!.earningsDay).toBe(true);
    const e = events[0]!;
    expect(e.dayReturn).toBeCloseTo(0.01, 12);
    expect(e.fwd[5]).toBeCloseTo(101 / 101 - 1, 12);
    expect(e.fwd[10]).toBeCloseTo(102 / 101 - 1, 12);
    expect(e.nextOpen[10]).toBeCloseTo(102 / (101 * 0.99) - 1, 12);
    expect(e.spyFwd[5]).toBeCloseTo(330 / 325 - 1, 12);
  });

  it('only member days count', () => {
    const { events } = extractEvents(
      base({ members: [{ instrumentId: ID, from: DAYS[30]!, to: null }] }),
    );
    expect(events.map((e) => e.date)).toEqual([DAYS[35]]);
  });

  it('an incomplete forward window is excluded and counted, with why', () => {
    const short = closes.slice(0, 32);
    const { events, counts } = extractEvents(
      base({
        series: new Map([
          [ID, build(short)],
          ['B', build(closes)],
        ]),
      }),
    );
    const a = events.find((e) => e.instrumentId === ID)!;
    expect(a.fwd[5]).not.toBeNull();
    expect(a.fwd[10]).toBeNull();
    expect(a.short[10]).toBe('instrument_end');
    expect(counts.excluded[10].instrumentEnd).toBe(1);
  });

  it('no lookahead: bars after T+10 and factors of other days never reach event T', () => {
    const before = extractEvents(base()).events[0]!;
    const poisoned = closes.map((c, i) => (i > 35 ? c * 7 : c));
    const opens = closes.map((c, i) => (i > 36 ? c * 3 : c * 0.99));
    const after = extractEvents(
      base({
        series: new Map([[ID, build(poisoned, opens)]]),
        factors: new Map([
          [
            ID,
            new Map([
              [DAYS[25]!, { abnormal: 1.5, close: 0.75 }],
              [DAYS[26]!, { abnormal: 0.1, close: 0.1 }],
              [DAYS[24]!, { abnormal: 9, close: 0 }],
            ]),
          ],
        ]),
      }),
    ).events[0]!;
    const pick = (e: EvalEvent) => [
      e.date,
      e.dayReturn,
      e.abnormal,
      e.close,
      e.fwd[5],
      e.fwd[10],
      e.nextOpen[10],
    ];
    expect(pick(after)).toEqual(pick(before));
  });

  it('evaluate runs every definition and both horizons', () => {
    const r = evaluate(base());
    expect(r.definitions.map((d) => d.definition.id)).toEqual(['primary', 'close85', 'abn2']);
    expect(r.definitions[0]!.qualified).toBe(1);
    expect(r.definitions[1]!.qualified).toBe(0);
  });

  it('net and benchmark-relative columns', () => {
    const { events } = extractEvents(base());
    const c = compare(
      events,
      (e) => confirmed(e, primary),
      (e) => e.fwd[10],
      (e) => e.spyFwd[10],
    );
    expect(c.net.yes.mean).toBeCloseTo((c.gross.yes.mean as number) - 0.001, 12);
    expect(c.bench.yes.mean).toBeCloseTo(102 / 101 - 1 - (335 / 325 - 1), 12);
  });
});

describe('earnings reaction day', () => {
  it('after the close moves to the next session; before the close stays', () => {
    expect(reactionDate('2024-05-01', '2024-05-01T20:05:00Z')).toBe('2024-05-02');
    expect(reactionDate('2024-05-01', '2024-05-01T11:00:00Z')).toBe('2024-05-01');
    expect(reactionDate('2024-05-03', '2024-05-03T20:30:00Z')).toBe('2024-05-06');
    expect(reactionDate('2024-05-04', '2024-05-04T15:00:00Z')).toBe('2024-05-06');
  });
});
