import { QUOTE_FIELDS, type MarketField } from './catalog';
import {
  isStateDays,
  MACHINE_FORM,
  walkMachineConditions,
  type MachineDefinition,
} from './machine-schema';
import { getMetric, type MetricSpec } from './metrics';
import type { Expr, StrategyDefinition } from './schema';
import { definitionExpressions, definitionMetrics } from './selection';
import { walkExpr } from './tree';

/**
 * Live eligibility (N637, ADR 0170 A4). A strategy version may run live only
 * if every input it reads is available in production, which has the broker's
 * bars and quotes and nothing else (Core only, A2). Any research-only input
 * (an ML score, a company filing, an options signal, a recorded event, an
 * index's recorded bars) makes the version ineligible. Paper and back tests
 * are unaffected.
 */

export type InputAvailability = 'production' | 'research';

/** Where a kind of input comes from, and whether production has it. */
export interface InputSource {
  availability: InputAvailability;
  /** Plain words: where its data comes from. */
  source: string;
}

/**
 * The catalog marking, one row per metric category. Every metric in the
 * registry has a category, so every metric is marked (the test checks it).
 */
export const METRIC_CATEGORY_SOURCES: Record<MetricSpec['category'], InputSource> = {
  price: { availability: 'production', source: 'broker daily bars' },
  session: { availability: 'production', source: 'broker intraday bars' },
  fundamental: { availability: 'research', source: 'SEC company filings (research recording)' },
  options: { availability: 'research', source: 'recorded options chains and signals' },
  earnings: { availability: 'research', source: 'recorded earnings data (EDGAR, calendar feeds)' },
  deals: { availability: 'research', source: 'recorded deal filings (EDGAR)' },
  rates: { availability: 'research', source: 'recorded rates (FRED)' },
  short: { availability: 'research', source: 'recorded FINRA short interest' },
  ml: { availability: 'research', source: 'ML model scores (trained on the local install)' },
};

/** Inputs that are not metrics: market fields, indicators, position values and the rest. */
export const OTHER_INPUT_SOURCES = {
  quote: { availability: 'production', source: 'broker quotes' },
  bar: { availability: 'production', source: 'broker bars' },
  indicator: { availability: 'production', source: 'computed from broker bars' },
  position: { availability: 'production', source: "the run's own fills" },
  constant: { availability: 'production', source: 'a number in the rules' },
  ivGate: { availability: 'research', source: 'recorded options signals (IV percentile)' },
  indexBars: { availability: 'research', source: 'index bars recorded from Cboe or CNN' },
} as const satisfies Record<string, InputSource>;

/** One input a version reads. */
export interface VersionInput extends InputSource {
  /** Stable key, e.g. `metric:ml.score`, `field:close`, `indicator:SMA`. */
  key: string;
  /** What it is, in words. */
  label: string;
}

/** An instrument a definition refers to, as far as eligibility needs it. */
export interface EligibilityInstrument {
  id: string;
  symbol: string;
  assetClass: string;
}

export interface LiveEligibility {
  eligible: boolean;
  /** Every distinct input, production-available first. */
  inputs: VersionInput[];
  /** The research-only ones: why it is ineligible. Empty when eligible. */
  blocking: VersionInput[];
  /** One plain sentence for the strategy page and the refusal. */
  summary: string;
}

type AnyDefinition = StrategyDefinition | MachineDefinition;

const isMachine = (def: AnyDefinition): def is MachineDefinition =>
  (def as { form?: string }).form === MACHINE_FORM;

function exprInput(e: Expr): VersionInput | undefined {
  switch (e.kind) {
    case 'constant':
    case 'calc':
    case 'stat':
      return undefined;
    case 'market': {
      const quote = (QUOTE_FIELDS as readonly MarketField[]).includes(e.field);
      const src = quote ? OTHER_INPUT_SOURCES.quote : OTHER_INPUT_SOURCES.bar;
      return { key: `field:${e.field}`, label: `Market field "${e.field}"`, ...src };
    }
    case 'indicator':
      return {
        key: `indicator:${e.name}`,
        label: `Indicator ${e.name}`,
        ...OTHER_INPUT_SOURCES.indicator,
      };
    case 'position':
      return {
        key: `position:${e.field}`,
        label: `Position value "${e.field}"`,
        ...OTHER_INPUT_SOURCES.position,
      };
    case 'metric':
      return metricInput(e.metric);
  }
}

/** A metric's marking; an unknown metric is research-only, never assumed available. */
export function metricInput(id: string): VersionInput {
  const spec = getMetric(id);
  if (!spec)
    return {
      key: `metric:${id}`,
      label: `Metric "${id}" (unknown)`,
      availability: 'research',
      source: 'not in the metric catalog',
    };
  return { key: `metric:${id}`, label: spec.label, ...METRIC_CATEGORY_SOURCES[spec.category] };
}

/** Every expression a version reads, either form. */
function versionExpressions(def: AnyDefinition): Expr[] {
  if (!isMachine(def)) return definitionExpressions(def).flatMap((e) => [...walkExpr(e)]);
  const out: Expr[] = [];
  for (const row of def.machine.rows)
    if (row.condition)
      for (const n of walkMachineConditions(row.condition))
        if (n.kind === 'comparison')
          for (const side of [n.left, n.right, n.upper])
            if (side && !isStateDays(side)) out.push(...walkExpr(side as Expr));
  return out;
}

/** Instruments a version reads or trades. */
function versionInstrumentIds(def: AnyDefinition): string[] {
  const ids = new Set<string>();
  if (isMachine(def)) {
    for (const id of def.trade.instrumentIds) ids.add(id);
    for (const s of def.machine.states) for (const t of s.targets) ids.add(t.instrumentId);
  } else {
    for (const o of def.entry.orders) ids.add(o.instrumentId);
    if (def.trade.kind === 'group' && def.trade.universe.type === 'list')
      for (const id of def.trade.universe.instrumentIds) ids.add(id);
  }
  for (const e of versionExpressions(def))
    if ('instrumentId' in e && typeof e.instrumentId === 'string') ids.add(e.instrumentId);
  return [...ids];
}

/**
 * The input set of a version and whether it may run live. `instruments`
 * names the instruments the definition refers to; one of asset class
 * `index` reads bars recorded from Cboe or CNN, never from the broker.
 */
export function liveEligibility(
  def: AnyDefinition,
  instruments: readonly EligibilityInstrument[] = [],
): LiveEligibility {
  const byKey = new Map<string, VersionInput>();
  const add = (i: VersionInput | undefined) => {
    if (i && !byKey.has(i.key)) byKey.set(i.key, i);
  };
  for (const e of versionExpressions(def)) add(exprInput(e));
  if (!isMachine(def)) {
    for (const ref of definitionMetrics(def)) add(metricInput(ref.metric));
    for (const b of def.process?.blocks ?? [])
      if (b.ivGate)
        add({ key: 'ivGate', label: 'Options IV-percentile gate', ...OTHER_INPUT_SOURCES.ivGate });
  }
  const byId = new Map(instruments.map((i) => [i.id, i]));
  for (const id of versionInstrumentIds(def)) {
    const inst = byId.get(id);
    if (inst?.assetClass === 'index')
      add({
        key: `index:${inst.symbol}`,
        label: `${inst.symbol} index`,
        ...OTHER_INPUT_SOURCES.indexBars,
      });
  }
  const inputs = [...byKey.values()].sort(
    (a, b) =>
      Number(a.availability === 'research') - Number(b.availability === 'research') ||
      a.label.localeCompare(b.label),
  );
  const blocking = inputs.filter((i) => i.availability === 'research');
  return {
    eligible: blocking.length === 0,
    inputs,
    blocking,
    summary: eligibilitySummary(blocking),
  };
}

function eligibilitySummary(blocking: readonly VersionInput[]): string {
  if (blocking.length === 0)
    return 'Eligible for live: every input it reads is available in production (broker bars and quotes).';
  const names = blocking.map((b) => `${b.label} (${b.source})`);
  const list =
    names.length === 1
      ? names[0]
      : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return `Not eligible for live: it reads ${list}, which ${blocking.length === 1 ? 'is' : 'are'} research-only and not available in production. It can still run on paper and in back tests.`;
}
