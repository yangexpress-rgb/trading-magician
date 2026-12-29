import {
  describeCondition,
  describeLeg,
  describeMachineCondition,
  describeTrigger,
  type SymbolLookup,
} from '@tm/domain/strategy-text';
import {
  awaitsEntry,
  blockTitle,
  outcomesOf,
  outcomeWordsOf,
  targetWords,
  isAssetBlock,
  isUndefinedRiskSet,
  processBlocks,
  stockGroup,
  UNDEFINED_RISK_START_REFUSAL,
  ivGateWords,
  type MachineDefinition,
  type PlannedOrder,
  type StrategyDefinition,
  shownPct,
  pctNumber,
  scheduleLabel,
  scheduleOf,
  WINDOW_CARRY_NOTE,
} from '@tm/domain';

/** N786: a leg in words, with its option's right, strike rule and expiry rule. */
function legWords(o: PlannedOrder, symbol: SymbolLookup, currency: string): string {
  const base = describeLeg(o, symbol, currency);
  if (!o.option) return base;
  const r = o.option.strikeRule;
  const strike =
    r.type === 'atm'
      ? 'at the money'
      : r.type === 'delta'
        ? `strike nearest ${r.delta} delta`
        : r.pct >= 0
          ? `strike ${shownPct(r.pct)}% out of the money`
          : `strike ${shownPct(-Number(r.pct))}% in the money`;
  return `${base} · ${o.option.right} options, ${strike}, expiry nearest ${o.option.expiryRule.targetDte} days out (at least ${o.option.expiryRule.minDte}${o.option.expiryRule.skipNoOpenInterest ? ', skipping an expiry with no open interest yet' : ''})`;
}

/**
 * A strategy in plain words, for `get_strategy` (brief §4): the app's own
 * descriptions of its parts, line by line, so an agent reads the rules the
 * way the builder shows them rather than parsing the JSON alone.
 */
export function strategySummary(
  def: StrategyDefinition,
  symbol: SymbolLookup,
  currency = 'USD',
): string[] {
  const lines: string[] = [];
  const trade = def.trade;
  if (trade.kind === 'group') {
    const universe =
      trade.universe.type === 'builtin'
        ? stockGroup(trade.universe.id).label
        : `a list of ${trade.universe.instrumentIds.length} instruments (${trade.universe.instrumentIds
            .slice(0, 10)
            .map((id) => symbol(id) ?? '?')
            .join(', ')}${trade.universe.instrumentIds.length > 10 ? ', …' : ''})`;
    lines.push(`What to trade: each pick from ${universe}.`);
    if (trade.filter && trade.filter.children.length > 0)
      lines.push(`Each member must pass: ${describeCondition(trade.filter, symbol)}.`);
    if (trade.ranking) {
      const n =
        trade.ranking.count.type === 'fixed'
          ? `top ${trade.ranking.count.value}`
          : `top ${shownPct(trade.ranking.count.value)}%`;
      lines.push(
        `Ranked by ${trade.ranking.metric} (${trade.ranking.direction === 'desc' ? 'highest' : 'lowest'} first), keeping the ${n}.`,
      );
    }
  } else {
    const symbols = [
      ...new Set(def.entry.orders.map((o) => symbol(o.instrumentId) ?? o.instrumentId)),
    ];
    lines.push(
      symbols.length > 0
        ? `What to trade: ${symbols.join(', ')}.`
        : 'What to trade: no instruments chosen yet.',
    );
  }
  const phase = (
    name: 'Entry' | 'Exit',
    p: StrategyDefinition['entry'] | StrategyDefinition['exit'],
  ) => {
    // N719: an options process never reads its Entry and Exit condition
    // groups (its blocks decide), so their "when" lines would mislead; N734:
    // except the Entry conditions its units wait for.
    if (!def.process) {
      const cond =
        p.condition.children.length > 0
          ? describeCondition(p.condition, symbol)
          : `no ${name} conditions`;
      lines.push(`${name} when: ${cond}. Fires: ${describeTrigger(p.trigger).toLowerCase()}.`);
    } else if (name === 'Entry' && awaitsEntry(def))
      lines.push(
        `Entry when (checked while a unit waits, at the start and after an outcome set to wait): ${describeCondition(p.condition, symbol)}. Fires: ${describeTrigger(p.trigger).toLowerCase()}.`,
      );
    // N786 (spec Dec 18 P2-7): a process's Entry legs are its blocks, taken one at a time
    // as each outcome leads, never all at once; they read as blocks below.
    if (def.process && name === 'Entry') return;
    for (const o of p.orders)
      lines.push(`${name} leg "${o.legLabel}": ${legWords(o, symbol, currency)}.`);
  };
  if (def.process) {
    lines.push(
      `Options process, ${def.process.units} ${def.process.units === 1 ? 'unit' : 'units'}: each unit starts at Block 1 and moves block by block as each outcome leads; one block's position at a time, never its legs all at once.`,
    );
    for (const b of processBlocks(def)) {
      const legs = b.legs.map((l) => `"${l.legLabel}": ${legWords(l, symbol, currency)}`);
      const outcomes = outcomesOf(b)
        .filter((o) => b.block.on[o] !== undefined)
        .map((o) => `${outcomeWordsOf(b, o)}: ${targetWords(def, b.block.on[o])}`);
      lines.push(
        `Block ${b.index + 1} (${blockTitle(b)}): ${legs.join('; ')}.${outcomes.length > 0 ? ` ${outcomes.join('; ')}.` : ''}`,
      );
    }
  }
  phase('Entry', def.entry);
  phase('Exit', def.exit);
  // N943: when each part is checked, with any time window, in words.
  lines.push(`Check Entry: ${scheduleLabel(scheduleOf(def))}.`);
  if (!def.process)
    lines.push(
      `Check Exit: ${def.exit.schedule ? scheduleLabel(def.exit.schedule) : 'every bar the run steps on'}.`,
    );
  if (def.entry.schedule?.window || def.exit.schedule?.window) lines.push(`${WINDOW_CARRY_NOTE}.`);
  if (def.exit.orders.length === 0 && def.exit.mirrorEntry)
    lines.push('Exit legs close what the Entry legs opened.');
  for (const g of def.groups ?? []) {
    lines.push(
      `Entry group "${g.label}": enters when ${describeCondition(g.entry.condition, symbol)}; exits when ${describeCondition(g.exit.condition, symbol)}.`,
    );
  }
  if (def.execution.flattenAtSessionEnd)
    lines.push('Flattens whatever it holds at each session end.');
  const r = def.risk;
  const risk = [
    r.maxOrderNotional && `at most ${currency} ${r.maxOrderNotional} per order`,
    r.maxStrategyExposure && `${currency} ${r.maxStrategyExposure} exposure`,
    r.maxActiveOrders && `${r.maxActiveOrders} active orders`,
    r.dailyLossLimit && `${currency} ${r.dailyLossLimit} daily loss`,
    r.maxInstrumentsHeld && `${r.maxInstrumentsHeld} instruments held`,
    // The whole-strategy trailing stop closes everything (N291): an agent must see it (S00039 review).
    r.trailingStopPct &&
      `${shownPct(r.trailingStopPct)}% trailing stop on the whole strategy (closes every position)`,
    // N787 (spec Dec 18 P2-8): the flag with no percentage is an off chosen on purpose.
    !r.trailingStopPct &&
      r.trailingStopSet &&
      'no whole-strategy trailing stop (turned off on purpose)',
  ].filter(Boolean);
  if (risk.length > 0) lines.push(`Risk limits: ${risk.join(', ')}.`);
  // N560: an undefined-risk set is named wherever the strategy's risk is summarised.
  for (const b of processBlocks(def))
    if (!isAssetBlock(b) && isUndefinedRiskSet(b))
      lines.push(
        `Block ${b.index + 1} allows undefined risk: its loss is not capped; it counts at its stress loss, the worse of a 15% move either way, credit not counted. ${UNDEFINED_RISK_START_REFUSAL}`,
      );
  // N566, N716: a block's IV percentile range, an Entry condition.
  for (const b of processBlocks(def))
    if (b.block.ivGate)
      lines.push(`Entry condition, Block ${b.index + 1}: ${ivGateWords(b.block.ivGate)}.`);
  return lines;
}

/**
 * A state machine in plain words (N787, spec Dec 18 P2-8): its states with
 * their targets, then its rows in order, each with its rule and where it
 * leads, and its own limits, so `get_strategy` reads the rows, not only JSON.
 */
export function machineSummary(m: MachineDefinition, symbol: SymbolLookup): string[] {
  const { states, rows } = m.machine;
  const stateName = (id: string) => states.find((s) => s.id === id)?.name;
  const rowName = (id: string) => {
    const i = rows.findIndex((r) => r.id === id);
    return i < 0 ? 'a removed row' : `Row ${i + 1}${rows[i]?.label ? ` "${rows[i]?.label}"` : ''}`;
  };
  const lines: string[] = [
    `State machine reading ${m.trade.instrumentIds.map((id) => symbol(id) ?? id).join(', ') || 'no instruments'}: ${states.length} states and ${rows.length} rows. At each daily close the rows are tested from the top; the first true row decides the day.`,
  ];
  for (const st of states) {
    const held = st.targets.map(
      (t) => `${shownPct(t.weightPct)}% ${symbol(t.instrumentId) ?? t.instrumentId}`,
    );
    const cash = 100 - st.targets.reduce((n, t) => n + Number(t.weightPct), 0);
    lines.push(
      `State "${st.name}": ${held.length > 0 ? `${held.join(', ')}${cash > 0 ? `, ${pctNumber(cash)}% cash` : ''}` : '100% cash'}.`,
    );
  }
  rows.forEach((row, i) => {
    const when =
      row.condition && row.condition.children.length > 0
        ? `when ${describeMachineCondition(row.condition, symbol, stateName, rowName)}`
        : 'otherwise (always true)';
    const then =
      row.outcome.kind === 'go'
        ? `go to "${stateName(row.outcome.stateId) ?? 'a removed state'}"`
        : 'stay in the current state';
    lines.push(`Row ${i + 1}${row.label ? ` "${row.label}"` : ''}: ${when}, ${then}.`);
  });
  const r = m.risk;
  const risk = [
    r.maxOrderPctEquity && `at most ${shownPct(r.maxOrderPctEquity)}% of equity per order`,
    r.maxStrategyPctEquity && `${shownPct(r.maxStrategyPctEquity)}% of equity in the strategy`,
    r.maxActiveOrders && `${r.maxActiveOrders} active orders`,
    r.dailyLossLimit && `USD ${r.dailyLossLimit} daily loss`,
    r.maxDrawdownPct && `${shownPct(r.maxDrawdownPct)}% drawdown`,
  ].filter(Boolean);
  if (risk.length > 0) lines.push(`Risk limits: ${risk.join(', ')}.`);
  return lines;
}
