import { rule2 as rule2Replay, type Refusal } from './rule2';
import {
  alone,
  chain,
  compound,
  correlation,
  drawdownShares,
  mean,
  monthly,
  monthlyRate,
  onCalendar,
  sleeves,
  worstDrawdown,
  yearly,
  type Day,
  type Drawdown,
  type RunPiece,
  type SleeveResult,
} from './combine';
import {
  REFERENCE_FOR,
  RUNS,
  SPLITS,
  STUDY,
  type ReferenceKey,
  type StrategyKey,
} from './definitions';

/** A stored run as GET /api/v1/backtests/{id} returns it (only the fields read here). */
export interface StoredRun {
  id: string;
  status: string;
  inputs: { from: string; to: string; slippageBps: string; initialCapital: string };
  result: { equity: RunPiece['equity'] } | null;
}

export interface Line {
  label: string;
  side: boolean;
  yearly: [string, number][];
  total: number;
  compound: number;
  drawdown: Drawdown;
  /** Yearly compound return ÷ worst drawdown. */
  perDrawdown: number;
  invested: number;
  cash: number;
}

export interface StudyResult {
  lines: Line[];
  correlations: { pair: string; all: number; worstQqqMonths: number }[];
  worstQqqMonths: string[];
  drawdownShares: { split: string; shares: Record<StrategyKey, number> }[];
  firstInvested: Record<StrategyKey, string | null>;
  rule2: {
    runs: boolean;
    reason: string;
    lines: Line[];
    refusals: { split: string; orders: Record<'S00402' | 'S00553', number>; refusals: Refusal[] }[];
  };
  checks: string[];
}

const KEYS: StrategyKey[] = ['S00402', 'S00553', 'S00548'];

/** Refuses a run that is not complete, reads sealed days, or carries the wrong cost. */
export function checkRun(run: StoredRun, slippageBps: string): string | null {
  if (run.status !== 'completed' || !run.result) return `${run.id}: not completed`;
  if (run.inputs.to > STUDY.sealedFrom) return `${run.id}: ends after ${STUDY.sealedFrom}`;
  if (run.inputs.slippageBps !== slippageBps)
    return `${run.id}: slippage ${run.inputs.slippageBps} bps, expected ${slippageBps}`;
  const last = run.result.equity.at(-1);
  if (last && last.time.slice(0, 10) >= STUDY.sealedFrom)
    return `${run.id}: has points from ${STUDY.sealedFrom}`;
  return null;
}

const pieces = (ids: readonly string[], runs: ReadonlyMap<string, StoredRun>): RunPiece[] =>
  ids.map((id) => {
    const run = runs.get(id);
    if (!run?.result) throw new Error(`Run ${id} missing`);
    return { initialCapital: Number(run.inputs.initialCapital), equity: run.result.equity };
  });

function line(label: string, r: SleeveResult, side = false): Line {
  const dd = worstDrawdown(r.dates, r.value);
  const c = compound(STUDY.from, r.dates, r.value);
  return {
    label,
    side,
    yearly: [...yearly(r.dates, r.value)],
    total: (r.value.at(-1) ?? 1) - 1,
    compound: c,
    drawdown: dd,
    perDrawdown: dd.depth > 0 ? c / dd.depth : Number.POSITIVE_INFINITY,
    invested: mean(r.invested),
    cash: mean(r.cash),
  };
}

/**
 * The whole study from the stored runs and the monthly T-bill rates (yearly %, by YYYY-MM).
 * Checks every run first; throws if any fails.
 */
export function runStudy(
  runs: ReadonlyMap<string, StoredRun>,
  tbill: ReadonlyMap<string, number>,
): StudyResult {
  const problems: string[] = [];
  for (const k of KEYS)
    for (const id of RUNS.strategies[k]) {
      const run = runs.get(id);
      const p = run ? checkRun(run, '5') : `${id}: missing`;
      if (p) problems.push(p);
    }
  for (const id of RUNS.s00553OneBp) {
    const run = runs.get(id);
    const p = run ? checkRun(run, '1') : `${id}: missing`;
    if (p) problems.push(p);
  }
  for (const k of Object.keys(RUNS.references) as ReferenceKey[])
    for (const id of RUNS.references[k]) {
      const run = runs.get(id);
      const p = run ? checkRun(run, '5') : `${id}: missing`;
      if (p) problems.push(p);
    }
  if (problems.length) throw new Error(`Runs refused:\n${problems.join('\n')}`);

  const { from, to } = STUDY;
  const qqqDays = chain(pieces(RUNS.references.QQQ, runs), from, to);
  const calendar = qqqDays.map((d) => d.date);
  const on = (ids: readonly string[]) => onCalendar(chain(pieces(ids, runs), from, to), calendar);

  const strat: Record<StrategyKey, Day[]> = {
    S00402: on(RUNS.strategies.S00402),
    S00553: on(RUNS.strategies.S00553),
    S00548: on(RUNS.strategies.S00548),
  };
  const s00553OneBp = on(RUNS.s00553OneBp);
  const ref: Record<ReferenceKey, Day[]> = {
    QQQ: onCalendar(qqqDays, calendar),
    SPY: on(RUNS.references.SPY),
    TLT: on(RUNS.references.TLT),
  };
  const rate = monthlyRate(tbill);
  const cost = STUDY.rebalanceCostBps;
  const lines: Line[] = [];
  const splitResults: Record<string, SleeveResult> = {};

  for (const k of KEYS) lines.push(line(`${k} alone`, alone(strat[k])));
  lines.push(line('S00553 alone, existing 1 bp runs', alone(s00553OneBp), true));

  for (const [name, w] of Object.entries(SPLITS)) {
    const weights = KEYS.map((k) => w[k]);
    const r = sleeves(
      KEYS.map((k) => strat[k]),
      weights,
      { rebalanceYearly: true, costBps: cost },
    );
    splitResults[name] = r;
    lines.push(line(`Split ${name}`, r));
  }
  for (const [name, w] of Object.entries(SPLITS)) {
    const weights = KEYS.map((k) => w[k]);
    lines.push(
      line(
        `Split ${name}, cash at T-bill rate`,
        sleeves(
          KEYS.map((k) => strat[k]),
          weights,
          { rebalanceYearly: true, costBps: cost, cashRate: rate },
        ),
        true,
      ),
    );
  }
  lines.push(
    line(
      'Split A, no rebalancing (drift)',
      sleeves(
        KEYS.map((k) => strat[k]),
        KEYS.map((k) => SPLITS.A[k]),
        { rebalanceYearly: false, costBps: cost },
      ),
      true,
    ),
  );
  for (const [name, w] of Object.entries(SPLITS)) {
    const series = KEYS.map((k) => (k === 'S00553' ? s00553OneBp : strat[k]));
    lines.push(
      line(
        `Split ${name}, S00553 at 1 bp`,
        sleeves(
          series,
          KEYS.map((k) => w[k]),
          { rebalanceYearly: true, costBps: cost },
        ),
        true,
      ),
    );
  }
  for (const [name, w] of Object.entries(SPLITS)) {
    lines.push(
      line(
        `Plain SPY/TLT/QQQ in split ${name}`,
        sleeves(
          KEYS.map((k) => ref[REFERENCE_FOR[k]]),
          KEYS.map((k) => w[k]),
          {
            rebalanceYearly: true,
            costBps: cost,
          },
        ),
      ),
    );
  }
  lines.push(line('Hold QQQ', alone(ref.QQQ)));
  lines.push(line('Hold SPY', alone(ref.SPY), true));
  lines.push(line('Hold TLT', alone(ref.TLT), true));

  // Monthly correlations.
  const months = (d: Day[]) => {
    const r = alone(d);
    return monthly(r.dates, r.value);
  };
  const m: Record<string, Map<string, number>> = {
    S00402: months(strat.S00402),
    S00553: months(strat.S00553),
    S00548: months(strat.S00548),
    QQQ: months(ref.QQQ),
  };
  const monthKeys = [...(m.QQQ as Map<string, number>).keys()];
  const worst = [...monthKeys]
    .sort(
      (a, b) =>
        ((m.QQQ as Map<string, number>).get(a) as number) -
        ((m.QQQ as Map<string, number>).get(b) as number),
    )
    .slice(0, 12);
  const vals = (key: string, ks: string[]) =>
    ks.map((k) => (m[key] as Map<string, number>).get(k) ?? 0);
  const pairs: [string, string][] = [
    ['S00402', 'S00553'],
    ['S00402', 'S00548'],
    ['S00553', 'S00548'],
    ['S00402', 'QQQ'],
    ['S00553', 'QQQ'],
    ['S00548', 'QQQ'],
  ];
  const correlations = pairs.map(([a, b]) => ({
    pair: `${a} / ${b}`,
    all: correlation(vals(a, monthKeys), vals(b, monthKeys)),
    worstQqqMonths: correlation(vals(a, worst), vals(b, worst)),
  }));

  const drawdown = Object.entries(splitResults).map(([name, r]) => {
    const dd = worstDrawdown(r.dates, r.value);
    const s = drawdownShares(r, dd);
    return {
      split: name,
      shares: Object.fromEntries(KEYS.map((k, i) => [k, s.sleeves[i] as number])) as Record<
        StrategyKey,
        number
      >,
    };
  });

  const firstInvested = Object.fromEntries(
    KEYS.map((k) => [k, strat[k].find((d) => d.exposureShare > 0.001)?.date ?? null]),
  ) as Record<StrategyKey, string | null>;

  const s00548 = lines.find((l) => l.label === 'S00548 alone') as Line;
  const better = ['A', 'B', 'C'].filter(
    (n) => (lines.find((l) => l.label === `Split ${n}`) as Line).perDrawdown > s00548.perDrawdown,
  );
  const rule2: StudyResult['rule2'] = better.length
    ? {
        runs: true,
        reason: `Split ${better.join(', ')} beat S00548 alone on return ÷ worst drawdown, so rule 2 runs for all three splits (approximate).`,
        lines: [],
        refusals: [],
      }
    : {
        runs: false,
        reason: 'No split beat S00548 alone on return ÷ worst drawdown, so rule 2 is not run.',
        lines: [],
        refusals: [],
      };
  if (rule2.runs)
    for (const [name, w] of Object.entries(SPLITS)) {
      const r = rule2Replay(strat.S00402, strat.S00553, strat.S00548, w, cost);
      rule2.lines.push(line(`Split ${name}, rule 2 shared pool (approximate)`, r));
      rule2.refusals.push({ split: name, orders: r.orders, refusals: r.refusals });
    }

  const checks = [
    `Calendar: ${calendar.length} trading days, ${calendar[0]} to ${calendar.at(-1)} (hold-QQQ run's days).`,
    `Every run completed, ends by ${STUDY.sealedFrom}, and carries its declared cost.`,
  ];
  return {
    lines,
    correlations,
    worstQqqMonths: worst.sort(),
    drawdownShares: drawdown,
    firstInvested,
    rule2,
    checks,
  };
}
