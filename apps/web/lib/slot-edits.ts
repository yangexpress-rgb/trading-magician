import {
  CONTEXT_INSTRUMENT_ID,
  IMMEDIATE_TRIGGER,
  getMetric,
  holdingCondition,
  offPeakCondition,
  orInto,
  randomId,
  refillExitOrders,
  resolveMetricParams,
  suggestedExitSchedule,
  type Schedule,
  type ConditionGroup,
  type ExitRule,
  type PlannedOrder,
  type StrategyDefinition,
  type Trade,
} from '@tm/domain';

/**
 * Builder edits for What to trade (ADR 0073): specific assets or a group, and
 * the defaults each needs. They only shape the definition; validation
 * explains anything left to fix.
 */

/**
 * The share of the initial capital each pick buys in a new group (the amount
 * is per pick, ADR 0073; N533): 30%, the old $3,000 on the default $10,000.
 */
export const DEFAULT_PICK_PCT_CAPITAL = '30';
/** The share of the initial capital a new asset's Entry leg buys (N533): 10%, the old $1,000. */
export const DEFAULT_ASSET_PCT_CAPITAL = '10';

type GroupTrade = Extract<Trade, { kind: 'group' }>;

export function defaultGroup(instrumentIds: readonly string[]): GroupTrade {
  return {
    kind: 'group',
    universe:
      instrumentIds.length > 0
        ? { type: 'list', instrumentIds: [...instrumentIds] }
        : { type: 'builtin', id: 'sp500' },
    ranking: defaultRanking(instrumentIds.length || 3),
  };
}

/** Rank by 1-month return, highest first, top 3 (fewer for a short list). */
export function defaultRanking(members = 3): NonNullable<GroupTrade['ranking']> {
  const spec = getMetric('return');
  return {
    metric: 'return',
    params: spec ? resolveMetricParams(spec, {}) : {},
    direction: 'desc',
    count: { type: 'fixed', value: Math.min(3, Math.max(1, members)) },
  };
}

/** The specific assets a strategy trades: its Entry legs' instruments, in order. */
export function tradedAssets(def: StrategyDefinition): string[] {
  const ids: string[] = [];
  for (const p of [def, ...(def.groups ?? [])])
    for (const o of p.entry.orders)
      if (
        o.instrumentId &&
        o.instrumentId !== CONTEXT_INSTRUMENT_ID &&
        !ids.includes(o.instrumentId)
      )
        ids.push(o.instrumentId);
  return ids;
}

/**
 * Swap one asset for another everywhere it is named: legs, conditions and
 * order prices, so changing the stock in What to trade changes the strategy.
 */
export function replaceAsset(
  def: StrategyDefinition,
  from: string,
  to: string,
): StrategyDefinition {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== 'object') return v;
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map(([k, x]) => [
        k,
        k === 'instrumentId' && x === from ? to : walk(x),
      ]),
    );
  };
  return walk(def) as StrategyDefinition;
}

/**
 * Add an asset: an Entry leg that buys it, like the first leg if there is one.
 * The first asset also takes over `startedOn` (N273): the instrument new
 * conditions started on before any asset was chosen, so they follow the asset.
 */
export function addAsset(
  input: StrategyDefinition,
  instrumentId: string,
  accountId = '',
  startedOn?: string,
): StrategyDefinition {
  const def =
    startedOn && startedOn !== instrumentId && tradedAssets(input).length === 0
      ? replaceAsset(input, startedOn, instrumentId)
      : input;
  const first = def.entry.orders[0];
  const taken = new Set(def.entry.orders.map((o) => o.legLabel.toLowerCase()));
  let n = def.entry.orders.length + 1;
  while (taken.has(`buy ${n}`)) n += 1;
  const leg: PlannedOrder = {
    id: randomId(),
    legLabel: first ? `Buy ${n}` : 'Buy',
    instrumentId,
    accountId: first?.accountId ?? accountId,
    side: first?.side ?? 'buy',
    quantity: first
      ? { ...first.quantity }
      : // Rounded down, so the leg never buys more than its share (§3.2).
        { type: 'pct_capital', value: DEFAULT_ASSET_PCT_CAPITAL, rounding: 'down' },
    orderType: 'market',
    timeInForce: 'day',
    timing: { mode: 'immediate' },
  };
  const next: StrategyDefinition = {
    ...def,
    entry: { ...def.entry, orders: [...def.entry.orders, leg] },
  };
  return next.exit.mirrorEntry ? refillExitOrders(next) : next;
}

/** Remove an asset: its Entry legs, and its Exit legs when they mirror Entry. */
export function removeAsset(def: StrategyDefinition, instrumentId: string): StrategyDefinition {
  const next: StrategyDefinition = {
    ...def,
    entry: {
      ...def.entry,
      orders: def.entry.orders.filter((o) => o.instrumentId !== instrumentId),
    },
  };
  return next.exit.mirrorEntry
    ? refillExitOrders(next)
    : {
        ...next,
        exit: {
          ...next.exit,
          orders: next.exit.orders.filter((o) => o.instrumentId !== instrumentId),
        },
      };
}

/** Enter every leg that qualifies: drop schema 2's ranked legs, keeping each leg's conditions. */
export function fromLegsSelection(def: StrategyDefinition): StrategyDefinition {
  const { rankedLegs: _r, ...entry } = def.entry;
  void _r;
  return {
    ...def,
    entry,
    exit: { ...def.exit, trigger: def.exit.trigger ?? { ...IMMEDIATE_TRIGGER } },
  };
}

/**
 * What to trade becomes a group: one leg trading "each pick" (an amount per
 * pick), Exit legs that close it, "Left the group" on, one cycle per pick,
 * concurrent submission, Check Entry at month end unless one was chosen and
 * Check Exit once a day (O145).
 */
export function toGroup(
  def: StrategyDefinition,
  instrumentIds: readonly string[],
  accountId = '',
): StrategyDefinition {
  const first = def.entry.orders[0];
  const quantity: PlannedOrder['quantity'] =
    first && first.quantity.type !== 'units'
      ? first.quantity
      : { type: 'pct_capital', value: DEFAULT_PICK_PCT_CAPITAL, rounding: 'down' };
  const template: PlannedOrder = {
    ...(first ?? {
      id: randomId(),
      accountId,
      side: 'buy',
      orderType: 'market',
      timeInForce: 'day',
    }),
    legLabel: 'Buy each pick',
    instrumentId: CONTEXT_INSTRUMENT_ID,
    quantity,
    timing: { mode: 'immediate' },
  } as PlannedOrder;
  const { legCondition: _lc, ...leg } = template;
  void _lc;
  const { trigger: _t, ...exit } = def.exit;
  void _t;
  const { rankedLegs: _r, ...entry } = def.entry;
  void _r;
  const schedule: Schedule = entry.schedule ?? { which: 'every', bar: '1d', days: 'monthEnd' };
  const rules = exit.rules ?? [];
  const next: StrategyDefinition = {
    ...def,
    trade: defaultGroup(instrumentIds),
    entry: { ...entry, schedule, orders: [leg] },
    // A group has no Exit trigger: its Exit condition exits directly (ADR 0049).
    exit: {
      ...exit,
      mirrorEntry: true,
      schedule: exit.schedule ?? suggestedExitSchedule(schedule),
      rules: rules.some((r) => r.kind === 'leftGroup') ? rules : [...rules, leftGroupRule()],
    },
    execution: {
      ...def.execution,
      multiLegPolicy: 'concurrent',
      reentry: { mode: 'single_cycle' },
      legOrder: undefined,
    },
  };
  return refillExitOrders(next);
}

/** Back to specific assets: the template leg trades `instrumentId` and Exit follows it. */
export function toAssets(def: StrategyDefinition, instrumentId: string): StrategyDefinition {
  const bind = (o: PlannedOrder): PlannedOrder =>
    o.instrumentId === CONTEXT_INSTRUMENT_ID ? { ...o, instrumentId, legLabel: 'Buy' } : o;
  const rules = (def.exit.rules ?? []).filter((r) => r.kind !== 'leftGroup');
  const { rules: _r, ...exit } = def.exit;
  void _r;
  return refillExitOrders({
    ...def,
    trade: { kind: 'assets' },
    entry: { ...def.entry, orders: def.entry.orders.map(bind) },
    exit: {
      ...exit,
      ...(rules.length > 0 ? { rules } : {}),
      trigger: def.exit.trigger ?? { ...IMMEDIATE_TRIGGER },
      mirrorEntry: true,
    },
  });
}

/** Sell a holding at an Entry check once it no longer passes the filter or ranking (ADR 0073). */
export function leftGroupRule(): ExitRule {
  return { kind: 'leftGroup', id: randomId() };
}

/** Turns "Sell a pick when it leaves the group" on or off: the Left the group rule (N222). */
export function withLeftGroup(def: StrategyDefinition, on: boolean): StrategyDefinition {
  const rest = (def.exit.rules ?? []).filter((r) => r.kind !== 'leftGroup');
  const rules = on ? [...rest, leftGroupRule()] : rest;
  const { rules: _r, ...exit } = def.exit;
  void _r;
  return { ...def, exit: rules.length > 0 ? { ...exit, rules } : exit };
}

/**
 * Adds a trailing stop to Exit when (N217, ADR 0074): "Off best close since
 * entry % > percent" on the first Entry leg's instrument, by OR, so it exits
 * whatever else Exit when says.
 */
export function withTrailingCondition(def: StrategyDefinition, percent = '5'): StrategyDefinition {
  const id = randomId();
  const c = offPeakCondition(
    id,
    def.entry.orders[0]?.instrumentId ?? CONTEXT_INSTRUMENT_ID,
    percent,
  );
  const condition = orInto(def.exit.condition, c) as unknown as ConditionGroup;
  return { ...def, exit: { ...def.exit, condition } };
}

export type ExitShortcut = 'holdingPeriod' | 'atrStop' | 'expectedMove';

/**
 * Adds a common exit to Exit when, by OR (N221, ADR 0076), on the first Entry
 * leg's instrument: "Trading days held ≥ 5"; "Below entry, in ATRs at entry >
 * 2" with the Entry's risk distance (2 × ATR(20) when it has none); or "Move
 * since entry, in 5-day expected moves" beyond 1 either way.
 */
export function withExitShortcut(def: StrategyDefinition, kind: ExitShortcut): StrategyDefinition {
  const id = randomId();
  const at = def.entry.orders[0]?.instrumentId ?? CONTEXT_INSTRUMENT_ID;
  const d = def.entry.risk ?? DEFAULT_RISK_DISTANCE;
  const conditions =
    kind === 'holdingPeriod'
      ? [holdingCondition(id, at, 'days_held', 'gte', '5')]
      : kind === 'atrStop'
        ? [holdingCondition(id, at, 'atrs_below_entry', 'gt', d.atrMultiple, d.atrPeriod)]
        : [
            holdingCondition(`${id}-gain`, at, 'expected_moves_5d', 'gt', '1'),
            holdingCondition(`${id}-loss`, at, 'expected_moves_5d', 'lt', '-1'),
          ];
  let condition: unknown = def.exit.condition;
  for (const c of conditions) condition = orInto(condition, c);
  return { ...def, exit: { ...def.exit, condition: condition as unknown as ConditionGroup } };
}

/** The risk distance a new Entry starts with: 2 × ATR(20) (v1.2 item 9). */
export const DEFAULT_RISK_DISTANCE = { atrPeriod: 20, atrMultiple: '2' } as const;
