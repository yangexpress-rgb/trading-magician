import type { BacktestInputs } from '@tm/backtest';
import {
  parseDefinition,
  regularSession,
  type Bar,
  type Comparison,
  type StrategyDefinition,
} from '@tm/domain';
import Decimal from 'decimal.js';
import { DEFINITIONS } from './definitions';
import { drawDistinct, mulberry32 } from './random';
import type { IndexCloses } from './regime';
import v3b from './s00402-v6.json' with { type: 'json' };

/**
 * The arms: S00402's own rules (version 6, its definition with the account id blanked) with only
 * the market gate changed. The HMM and VIX gates read a series of their own that holds, on each
 * session, the value after the session before, so the engine needs no change and cannot read ahead.
 */

export type Arm = keyof typeof DEFINITIONS.arms;
export const ARMS = Object.keys(DEFINITIONS.arms) as Arm[];

export const SPY_ID = '662d5866-4dea-4398-b706-a7b05ad6230e';
/** The gate's own series, a watched index to the engine: 1 in stress and 0 in calm, or the VIX. */
export const STRESS_ID = 'b3b00000-0000-4000-8000-0000000000f1';
export const VIX_ID = 'b3b00000-0000-4000-8000-0000000000f2';

export const GATE_INSTRUMENTS = [
  [STRESS_ID, { symbol: 'STRESS-1', assetClass: 'index', lotSize: '1' }],
  [VIX_ID, { symbol: 'VIX-1', assetClass: 'index', lotSize: '1' }],
] as const;

const id = (n: string) => `b3b00000-0000-4000-8000-0000000000${n}`;

const below = (n: string, instrumentId: string, value: string): Comparison => ({
  kind: 'comparison',
  id: id(`${n}0`),
  left: {
    kind: 'market',
    id: id(`${n}1`),
    field: 'close',
    offset: 0,
    instrumentId,
    interval: '1d',
    adjustment: 'split_and_dividend',
    session: 'regular',
  },
  operator: 'lt',
  right: { kind: 'constant', id: id(`${n}2`), value },
});

export function armDefinition(arm: Arm): StrategyDefinition {
  const def = parseDefinition(structuredClone(v3b));
  const [gate, ...stock] = def.entry.condition.children;
  if (
    gate?.kind !== 'comparison' ||
    gate.left.kind !== 'market' ||
    gate.left.instrumentId !== SPY_ID ||
    gate.right?.kind !== 'calc'
  )
    throw new Error("The strategy's first entry condition is not its SPY gate");
  const average = gate.right.args[0];
  if (average?.kind !== 'indicator') throw new Error('The SPY gate reads no average');
  const calm = below('d', STRESS_ID, '0.5');
  const gates: Record<Arm, Comparison[]> = {
    A: [],
    B: [{ ...gate, operator: 'gt', right: average }],
    C: [gate],
    D: [calm],
    E: [gate, calm],
    F: [gate, below('e', VIX_ID, String(DEFINITIONS.vixGate))],
  };
  def.entry.condition.children = [...gates[arm], ...stock];
  return def;
}

export function backtestInputs(
  over: Partial<Pick<BacktestInputs, 'from' | 'to' | 'initialCapital'>> = {},
): BacktestInputs {
  const b = DEFINITIONS.backtest;
  const inputs: BacktestInputs = {
    from: DEFINITIONS.sample.from,
    to: DEFINITIONS.sample.to,
    interval: '1d',
    initialCapital: b.initialCapital,
    adjustment: b.adjustment,
    slippageBps: b.slippageBps,
    commissionPerShare: b.commissionPerShare,
    commissionMin: b.commissionMin,
    maxVolumePct: b.maxVolumePct,
    borrowRatePct: b.borrowRatePct,
    ...over,
  };
  if (inputs.to > DEFINITIONS.sample.to) throw new Error(`${inputs.to} is sealed`);
  return inputs;
}

/** The value after the session before each of `days`; `days` are consecutive sessions of `all`. */
export function lagged<T>(all: readonly string[], values: readonly T[], days: readonly string[]) {
  const at = new Map(all.map((d, i) => [d, i]));
  return days.map((day) => {
    const i = at.get(day);
    if (i === undefined || i < DEFINITIONS.lagSessions)
      throw new Error(`No session before ${day} to read`);
    return values[i - DEFINITIONS.lagSessions] as T;
  });
}

/** The last close on or before each session, from an index's own days. */
export function closesOn(days: readonly string[], closes: IndexCloses): number[] {
  let i = 0;
  let last: number | undefined;
  return days.map((day) => {
    for (; i < closes.length && (closes[i]?.[0] ?? '') <= day; i++) last = closes[i]?.[1];
    if (last === undefined) throw new Error(`No close on or before ${day}`);
    return last;
  });
}

/** One flat bar a session, for the engine to read as a watched index. */
export function gateBars(days: readonly string[], values: readonly number[]): Bar[] {
  return days.map((day, i) => {
    const session = regularSession(day);
    if (!session) throw new Error(`${day} is no session`);
    const v = new Decimal(values[i] as number);
    return {
      start: session.open,
      end: session.close,
      open: v,
      high: v,
      low: v,
      close: v,
      volume: new Decimal(0),
    };
  });
}

/** `values` moved `by` sessions later, wrapping round. */
export const rotate = <T>(values: readonly T[], by: number): T[] =>
  values.map((_, i) => values[(((i - by) % values.length) + values.length) % values.length] as T);

/** The placebos' shifts, in the order drawn, so 200 are the first 200 of the 1,000. */
export function placeboShifts(sessions: number, runs: number): number[] {
  const { minShift, seed, runs: all } = DEFINITIONS.placebo;
  return drawDistinct(mulberry32(seed), minShift, sessions - minShift, all).slice(0, runs);
}
