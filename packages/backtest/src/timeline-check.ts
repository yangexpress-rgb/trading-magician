import Decimal from 'decimal.js';
import { expect } from 'vitest';
import { nyDate } from '@tm/domain';
import type { BacktestResult } from './results';

/**
 * The position timeline's consistency rules for rules and state-machine runs
 * (ADR 0133 §7, N452), for tests: one row per fill in the same order; cash
 * continuous from the starting capital through each row's carry and cash
 * effect; free = cash − reserved; and, on daily runs, each date's last row
 * holds what that date's equity point values (equity − cash and the gross
 * exposure match, so only cash moved after it: borrow at the close).
 */
export function checkRunTimeline(r: BacktestResult, initial: string, daily: boolean) {
  const rows = r.timeline ?? [];
  expect(rows).toHaveLength(r.fills.length);
  let cash = new Decimal(initial);
  rows.forEach((row, i) => {
    const fill = r.fills[i] as (typeof r.fills)[number];
    expect(row.seq).toBe(i + 1);
    expect(row.change.symbol).toBe(fill.symbol);
    expect(Math.abs(row.change.qty)).toBe(Number(fill.quantity));
    cash = cash.plus(row.carry ?? 0).plus(row.change.cashEffect);
    expect(new Decimal(row.after.cash).minus(cash).abs().toNumber()).toBeLessThanOrEqual(0.03);
    cash = new Decimal(row.after.cash);
    expect(new Decimal(row.after.cash).minus(row.after.reserved).toString()).toBe(
      new Decimal(row.after.free).toString(),
    );
  });
  if (!daily) return;
  const last = new Map(rows.map((row) => [row.on, row] as const));
  const points = new Map(r.equity.map((e) => [nyDate(e.time), e] as const));
  for (const [on, row] of last) {
    const point = points.get(on);
    if (!point) continue;
    const held = new Decimal(row.after.equity).minus(row.after.cash);
    const pointHeld = new Decimal(point.equity).minus(point.cash);
    expect(held.minus(pointHeld).abs().toNumber()).toBeLessThanOrEqual(0.02);
    expect(row.after.exposure).toBe(point.grossExposure);
  }
}
