import { SCHEDULE_FREQUENCIES, scheduleFrom, scheduleLabel } from '@tm/domain';
import Decimal from 'decimal.js';
import { createHash } from 'node:crypto';
import { NO_LEVERAGE_ASSUMPTION, NO_LEVERAGE_ASSUMPTION_BEFORE_N728 } from './inputs';
import type { BacktestResult } from './results';

/**
 * JSON encoding for the regression corpus (corpus.test.ts): Decimals, Maps
 * and Sets survive a round trip, so a recorded back-test input replays
 * exactly. Test-only.
 */
export function encode(value: unknown): unknown {
  if (Decimal.isDecimal(value)) return { $d: (value as Decimal).toString() };
  if (value instanceof Map) return { $m: [...value].map(([k, v]) => [encode(k), encode(v)]) };
  if (value instanceof Set) return { $s: [...value].map(encode) };
  if (Array.isArray(value)) return value.map(encode);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, encode(v)]),
    );
  return value;
}

export function decode(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decode);
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    if ('$d' in o) return new Decimal(o.$d as string);
    if ('$m' in o)
      return new Map((o.$m as [unknown, unknown][]).map(([k, v]) => [decode(k), decode(v)]));
    if ('$s' in o) return new Set((o.$s as unknown[]).map(decode));
    return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, decode(v)]));
  }
  return value;
}

/**
 * A result's behaviour: everything a back test decided and produced, leaving
 * out the copies of the definition the condition reports carry (the condition
 * tree and trigger settings), whose representation the schema migrations change,
 * and the report-only links for the cycle card (N166): the cycle number on Entry
 * bars and the per-cycle detail, which explain decisions without changing them.
 */
function stripPerTrade(m: BacktestResult['metrics']): BacktestResult['metrics'] {
  const { perTrade: _perTrade, ...rest } = m;
  void _perTrade;
  return rest;
}

export function behaviour(r: BacktestResult): string {
  const strip = (p: { condition?: unknown; trigger?: unknown }) => {
    const { condition: _c, trigger: _t, ...rest } = p;
    void _c;
    void _t;
    return rest;
  };
  type Report = NonNullable<BacktestResult['conditions']>['entry'];
  // A calculation's inputs (N218) explain a check and change none.
  type Bar = Report['bars'][number];
  const stripInputs = (bar: Bar) => ({
    ...bar,
    checks: bar.checks.map(({ inputs: _inputs, ...check }) => {
      void _inputs;
      return check;
    }),
  });
  const stripEntry = (p: Report) => ({
    ...strip(p),
    bars: p.bars.map(({ cycle: _cycle, ...bar }) => {
      void _cycle;
      return stripInputs(bar);
    }),
  });
  const stripExit = (p: Report) => ({ ...strip(p), bars: p.bars.map(stripInputs) });
  // The position timeline (N452) and the end-of-test book (N460) record the
  // book and change no behaviour.
  // N788: the data-quality report describes the data and changes no decision.
  const {
    cycles: _cycles,
    plan: _plan,
    timeline: _timeline,
    endBook: _endBook,
    dataQuality: _dataQuality,
    ...rest
  } = r;
  void _dataQuality;
  void _cycles;
  void _plan;
  void _timeline;
  void _endBook;
  // Check Entry is logged in words since N227; recorded runs logged its code.
  const code = SCHEDULE_FREQUENCIES.find(
    (f) => scheduleLabel(scheduleFrom(f)) === r.selections?.schedule,
  );
  const picked = {
    ...rest,
    // N728 reworded the no-leverage assumption to the rule as enforced; the rule
    // for these runs is unchanged, so compare on the recorded wording.
    // Percentages read with two decimals since 2026-12-18 ("10.00%"); the rules are unchanged,
    // so compare on the recorded wording ("10%").
    assumptions: rest.assumptions.map((a) =>
      a === NO_LEVERAGE_ASSUMPTION ? NO_LEVERAGE_ASSUMPTION_BEFORE_N728 : a,
    ),
    ...(r.selections && {
      selections: { ...r.selections, schedule: code ?? r.selections.schedule },
    }),
    conditions: r.conditions && {
      entry: stripEntry(r.conditions.entry),
      exit: stripExit(r.conditions.exit),
    },
    groupConditions: r.groupConditions?.map((g) => ({
      ...g,
      entry: stripEntry(g.entry),
      exit: stripExit(g.exit),
    })),
    // N783: per-trade figures and each trade's entry value are read from the trades and
    // change no decision.
    metrics: stripPerTrade(rest.metrics),
    trades: rest.trades.map(({ entryValue: _entryValue, ...t }) => {
      void _entryValue;
      return t;
    }),
  };
  // Percentages read with two decimals since 2026-12-18 ("10.00%", "33.33% of bars"); the
  // decisions are unchanged, so compare on the recorded wording ("10%", "33% of bars").
  const text = JSON.stringify(picked)
    .replace(
      /evaluated on ([\d.]+)% of bars/g,
      (_m, v: string) => `evaluated on ${Math.round(Number(v))}% of bars`,
    )
    .replace(/(\d)\.00%/g, '$1%');
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}
