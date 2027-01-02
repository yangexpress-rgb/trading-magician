import type { Day, SleeveResult } from './combine';

/**
 * Rule 2 (design v0.2, section 4), APPROXIMATE: S00402 and S00553 share one
 * cash pool; S00548 keeps its own slice. Replayed day by day from each run's
 * daily exposure and its return on the money invested, not from its trades.
 *
 * - Each part-time strategy wants `exposure × base` dollars: S00553's base is
 *   the whole pool (95% of equity reads as 95% of the pool), S00402's is its
 *   share of the pool (w402 / (w402 + w553)), as its fixed-dollar trades scale.
 * - First come keeps it: money in a position stays until the strategy's own
 *   exposure falls. A new order (exposure up on the day) gets at most the free
 *   cash; S00553 goes first on the same day, then S00402.
 * - No margin: what the pool cannot pay for is refused and counted.
 * - The pool and S00548's slice are put back to the split on the first trading
 *   day of each year, at the rebalance cost on the invested part.
 */
export interface Refusal {
  year: string;
  strategy: 'S00402' | 'S00553';
  orders: number;
  /** Dollars refused, as a share of the account on that day, summed. */
  share: number;
}

export interface Rule2Result extends SleeveResult {
  refusals: Refusal[];
  /** Orders that asked for money, by strategy (for the refusal rate). */
  orders: Record<'S00402' | 'S00553', number>;
}

const FLAT = 1e-4;

export function rule2(
  s402: Day[],
  s553: Day[],
  s548: Day[],
  w: { S00402: number; S00553: number; S00548: number },
  costBps: number,
): Rule2Result {
  const dates = s548.map((d) => d.date);
  const poolW = w.S00402 + w.S00553;
  const share402 = poolW > 0 ? w.S00402 / poolW : 0;
  let pool = poolW;
  let slice = w.S00548;
  const held = { S00402: 0, S00553: 0 };
  const prevE = { S00402: 0, S00553: 0 };
  let prev548 = { cashShare: 1, exposureShare: 0 };
  const out: Rule2Result = {
    dates,
    value: [],
    sleeves: [[], []],
    pnl: [[], []],
    invested: [],
    cash: [],
    refusals: [],
    orders: { S00402: 0, S00553: 0 },
  };
  const refusals = new Map<string, Refusal>();
  const series = { S00402: s402, S00553: s553 };

  for (let t = 0; t < dates.length; t++) {
    const date = dates[t] as string;
    if (t > 0 && date.slice(0, 4) !== (dates[t - 1] as string).slice(0, 4)) {
      const total = pool + slice;
      const poolExposure = pool > 0 ? (held.S00402 + held.S00553) / pool : 0;
      const cost =
        (Math.abs(total * poolW - pool) * poolExposure +
          Math.abs(total * w.S00548 - slice) * prev548.exposureShare) *
        (costBps / 1e4);
      const after = total - cost;
      const scale = pool > 0 ? (after * poolW) / pool : 0;
      held.S00402 *= scale;
      held.S00553 *= scale;
      pool = after * poolW;
      slice = after * w.S00548;
    }

    // S00548's slice, exact as in rule 1.
    const d548 = s548[t] as Day;
    const gain548 = slice * d548.ret;
    slice += gain548;
    prev548 = { cashShare: d548.cashShare, exposureShare: d548.exposureShare };

    // The pool: each position earns its strategy's return on invested money.
    let poolGain = 0;
    for (const k of ['S00402', 'S00553'] as const) {
      const d = series[k][t] as Day;
      if (prevE[k] > FLAT && held[k] > 0) {
        const g = held[k] * (d.ret / prevE[k]);
        held[k] += g;
        poolGain += g;
      }
    }
    pool += poolGain;

    // Orders at the close, S00553 first.
    for (const k of ['S00553', 'S00402'] as const) {
      const d = series[k][t] as Day;
      const base = k === 'S00553' ? pool : pool * share402;
      const want = d.exposureShare * base;
      if (d.exposureShare <= FLAT) {
        held[k] = 0;
      } else if (d.exposureShare > prevE[k] + 1e-3) {
        out.orders[k] += 1;
        const free = Math.max(0, pool - held.S00402 - held.S00553);
        const add = Math.min(Math.max(0, want - held[k]), free);
        const short = want - held[k] - add;
        // Entry-day move for an order placed during the day (5m strategy).
        if (prevE[k] <= FLAT && add > 0) {
          const g = add * (d.ret / d.exposureShare);
          pool += g;
          poolGain += g;
          const newBase = k === 'S00553' ? pool : pool * share402;
          // The day's move sits in the position's value, not on top of the exposure it ends with.
          held[k] = Math.min(add + g, d.exposureShare * newBase * (add / Math.max(want, 1e-12)));
        } else {
          held[k] += add;
        }
        if (short > want * 0.01) {
          const key = `${date.slice(0, 4)} ${k}`;
          const r = refusals.get(key) ?? {
            year: date.slice(0, 4),
            strategy: k,
            orders: 0,
            share: 0,
          };
          r.orders += 1;
          r.share += short / (pool + slice);
          refusals.set(key, r);
        }
      } else if (want < held[k]) {
        held[k] = want;
      }
      prevE[k] = d.exposureShare;
    }

    const total = pool + slice;
    out.value.push(total);
    out.sleeves[0]?.push(pool);
    out.sleeves[1]?.push(slice);
    out.pnl[0]?.push(poolGain);
    out.pnl[1]?.push(gain548);
    const inv = held.S00402 + held.S00553 + slice * d548.exposureShare;
    out.invested.push(total > 0 ? inv / total : 0);
    out.cash.push(total > 0 ? 1 - inv / total : 0);
  }
  out.refusals = [...refusals.values()].sort(
    (a, b) => a.year.localeCompare(b.year) || a.strategy.localeCompare(b.strategy),
  );
  return out;
}
