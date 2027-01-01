import { parseMachineDefinition, type MachineDefinition } from '@tm/domain';
import { DEFINITIONS } from './definitions';

/**
 * Try 2 of 8 (owner, Jan 1 2027), declared before it ran and not to be changed after:
 * S00123 with the TQQQ weight of each of its TQQQ states sized by QQQ's 20-day volatility
 * (the engine's `volatility` metric, window 20, annualised, read at the close), in bands,
 * written as extra states. The rest of each band's money stays in cash.
 */
export const VOL_BANDS = [
  { key: 'B1', below: '0.20', weightPct: '99', label: 'vol below 20%' },
  { key: 'B2', from: '0.20', below: '0.30', weightPct: '66', label: 'vol 20-30%' },
  { key: 'B3', from: '0.30', weightPct: '33', label: 'vol 30% and up' },
] as const;

/** Keep rule, fixed by the owner: better R/DD than S00123 in each period, in this order... */
export const TRY2_ORDER = ['history', 'A', 'B'] as const;
/**
 * ...and it moves less with a one-day delay: |R/DD at delay 1 / R/DD at delay 0 - 1| below
 * S00123's in each period. A period that fails stops the try; later periods are not run.
 */
export function try2Passes(
  banded: { k0: number | null; k1: number | null },
  base: { k0: number | null; k1: number | null },
): { better: boolean; steadier: boolean } {
  const move = (x: { k0: number | null; k1: number | null }) =>
    x.k0 && x.k1 !== null ? Math.abs(x.k1 / x.k0 - 1) : Infinity;
  return {
    better: (banded.k0 ?? -Infinity) > (base.k0 ?? -Infinity),
    steadier: move(banded) < move(base),
  };
}

type Node = Record<string, unknown>;

/**
 * S00123 banded: every state holding TQQQ becomes one state per band; every row that goes to
 * such a state gets one row per band in front of it (`row_ref` to the original row AND the
 * band), and the original row, still in place for its `row_ref`s, goes to the first band's
 * state, which is where it lands when volatility is unknown. Nothing else changes.
 */
export function volBanded(def: MachineDefinition): MachineDefinition {
  const tqqq = DEFINITIONS.ids.TQQQ;
  const qqq = DEFINITIONS.ids.QQQ;
  const m = def.machine;
  const sized = new Set(
    m.states
      .filter((s) => s.targets.some((t) => t.instrumentId === tqqq && Number(t.weightPct) > 0))
      .map((s) => s.id),
  );
  const bandId = (state: string, key: string) => `${state}_${key}`;
  let n = 0;
  const id = () => `v${++n}`;
  const vol = (operator: 'lt' | 'gte', value: string): Node => ({
    kind: 'comparison',
    id: id(),
    left: {
      kind: 'metric',
      id: id(),
      metric: 'volatility',
      params: { window: 20 },
      instrumentId: qqq,
    },
    operator,
    right: { kind: 'constant', id: id(), value },
  });
  const bandCondition = (b: (typeof VOL_BANDS)[number]): Node[] => [
    ...('from' in b ? [vol('gte', b.from)] : []),
    ...('below' in b ? [vol('lt', b.below)] : []),
  ];

  const states = m.states.flatMap((s) =>
    sized.has(s.id)
      ? VOL_BANDS.map((b) => ({
          ...s,
          id: bandId(s.id, b.key),
          name: `${s.name}, ${b.label}`.slice(0, 40),
          targets: s.targets.map((t) =>
            t.instrumentId === tqqq ? { ...t, weightPct: b.weightPct } : t,
          ),
        }))
      : [s],
  );
  // References to a sized state (state_is, days_in_states) now mean any of its bands.
  const widen = (ids: readonly string[]) =>
    ids.flatMap((x) => (sized.has(x) ? VOL_BANDS.map((b) => bandId(x, b.key)) : [x]));
  const rewrite = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(rewrite);
    if (!v || typeof v !== 'object') return v;
    const o = Object.fromEntries(Object.entries(v).map(([k, x]) => [k, rewrite(x)])) as Node;
    if (Array.isArray(o.stateIds)) o.stateIds = widen(o.stateIds as string[]);
    return o;
  };

  const rows = m.rows.flatMap((r): unknown[] => {
    const row = rewrite(r) as (typeof m.rows)[number];
    const out = row.outcome;
    if (out.kind !== 'go' || !sized.has(out.stateId)) return [row];
    const bands = VOL_BANDS.map((b) => ({
      id: `${row.id}_${b.key}`,
      condition: {
        kind: 'group',
        id: id(),
        op: 'and',
        negate: false,
        children: [{ kind: 'row_ref', id: id(), rowId: row.id }, ...bandCondition(b)],
      },
      outcome: { kind: 'go', stateId: bandId(out.stateId, b.key) },
    }));
    return [...bands, { ...row, outcome: { ...out, stateId: bandId(out.stateId, 'B1') } }];
  });
  return parseMachineDefinition({ ...def, machine: { ...m, states, rows } });
}

/**
 * Item 3 (no try): two runs' equity held half and half in one account, back to 50/50 on the
 * first session of each calendar year. Costs and whole-share rounding at the yearly
 * rebalance are left out.
 */
export function halfAndHalf(
  a: { days: readonly string[]; values: readonly number[] },
  b: { days: readonly string[]; values: readonly number[] },
  start: number,
): { days: string[]; values: number[]; rebalances: number } {
  const aOn = new Map(a.days.map((d, i) => [d, a.values[i] as number]));
  const bOn = new Map(b.days.map((d, i) => [d, b.values[i] as number]));
  const days = a.days.filter((d) => bOn.has(d));
  let sa = start / 2;
  let sb = start / 2;
  let pa = start;
  let pb = start;
  let rebalances = 0;
  const values: number[] = [];
  days.forEach((d, i) => {
    const va = aOn.get(d) as number;
    const vb = bOn.get(d) as number;
    if (i > 0 && d.slice(0, 4) !== (days[i - 1] as string).slice(0, 4)) {
      // Rebalance at the previous close, then this session's moves apply.
      const total = sa + sb;
      sa = total / 2;
      sb = total / 2;
      rebalances++;
    }
    sa *= va / pa;
    sb *= vb / pb;
    pa = va;
    pb = vb;
    values.push(sa + sb);
  });
  return { days, values, rebalances };
}
