import { labLabels, labObjectivePeriod, type LabObjective } from '@tm/domain';
import type postgres from 'postgres';
import type { LabRunReporter } from './lab-runs';

/**
 * A run's labels on the ML host (P1b, N746): for every stock in the lake and
 * every session of the search period, how a long entry decided on that close
 * would have ended under the run's objective, traded as the app's back test
 * trades it (`labLabelAt` in @tm/domain, reconciled with the engine).
 *
 * Only bars up to the end of the search period are read, so a label whose exit
 * would fill after it is unknown and left out: no label ever reads a lockbox
 * price (purge at the boundary). A trade that would exit after a gap of more
 * than 20 sessions in the stock's bars has no label either: a reused ticker's
 * later bars are another company's (owner, 2026-12-21).
 */

export const LAB_LABEL_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS lab.label (
     run_id text NOT NULL,
     instrument_id uuid NOT NULL,
     day date NOT NULL,
     exit_day date NOT NULL,
     ret double precision NOT NULL,
     win boolean NOT NULL,
     reason text NOT NULL,
     PRIMARY KEY (run_id, instrument_id, day)
   )`,
  // Hourly (N914), 5-minute (N915) and 1-minute (N916) runs: a label per stock and bar, the
  // holding counted in bars of the period.
  ...(['1h', '5m', '1m'] as const).map(
    (p) => `CREATE TABLE IF NOT EXISTS lab.label_${p} (
     run_id text NOT NULL,
     instrument_id uuid NOT NULL,
     ts timestamptz NOT NULL,
     exit_ts timestamptz NOT NULL,
     ret double precision NOT NULL,
     win boolean NOT NULL,
     reason text NOT NULL,
     PRIMARY KEY (run_id, instrument_id, ts)
   )`,
  ),
];

const CHUNK = 5_000;

export interface LabLabelSummary {
  instruments: number;
  labels: number;
  wins: number;
  /** A spike run's winners (N900): the median gap before the entry fill, and its share of the move. */
  gap?: { winners: number; medianGapPct: number; medianShare: number };
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const v = [...xs].sort((a, b) => a - b);
  const m = v.length >> 1;
  const hi = v[m] ?? 0;
  return v.length % 2 ? hi : ((v[m - 1] ?? hi) + hi) / 2;
}

export async function labelRun(
  sql: postgres.Sql,
  spec: {
    id: string;
    objective: Pick<LabObjective, 'win' | 'costs' | 'searchFrom' | 'searchTo' | 'period'>;
  },
  report: Pick<LabRunReporter, 'progress' | 'signal'>,
): Promise<LabLabelSummary> {
  for (const ddl of LAB_LABEL_SCHEMA) await sql.unsafe(ddl);
  const period = labObjectivePeriod(spec.objective);
  if (period !== 'day') return labelIntraday(sql, spec, period, report);
  const { win, costs, searchFrom, searchTo } = spec.objective;
  await sql`delete from lab.label where run_id = ${spec.id}`;
  const ids = await sql<{ instrument_id: string }[]>`
    select distinct instrument_id from lab.bar
    where bar_size = '1d' and day between ${searchFrom}::date and ${searchTo}::date
    order by instrument_id`;
  const summary: LabLabelSummary = { instruments: 0, labels: 0, wins: 0 };
  const gaps: number[] = [];
  const shares: number[] = [];
  for (const [n, { instrument_id: id }] of ids.entries()) {
    if (report.signal.aborted) throw report.signal.reason ?? new Error('cancelled');
    const bars = await sql<{ day: string; open: number; close: number }[]>`
      select to_char(day, 'YYYY-MM-DD') as day, open, close from lab.bar
      where instrument_id = ${id} and bar_size = '1d'
        and day between ${searchFrom}::date and ${searchTo}::date
      order by day`;
    const labels = labLabels(
      {
        days: bars.map((b) => b.day),
        open: bars.map((b) => b.open),
        close: bars.map((b) => b.close),
      },
      win,
      costs.slippageBps,
    );
    const rows: { day: string; exit: string; ret: number; win: boolean; reason: string }[] = [];
    for (const [t, l] of labels.entries()) {
      const day = bars[t]?.day;
      const exit = l ? bars[l.exitIndex]?.day : undefined;
      if (!l || !day || !exit) continue;
      if (win.kind === 'spike' && l.win && Number.isFinite(l.gapPct) && l.movePct > 0) {
        gaps.push(l.gapPct);
        shares.push(l.gapPct / l.movePct);
      }
      rows.push({
        day,
        exit,
        ret: l.ret,
        win: l.win,
        reason: l.reason,
      });
    }
    for (let i = 0; i < rows.length; i += CHUNK) {
      const part = rows.slice(i, i + CHUNK);
      await sql`
        insert into lab.label (run_id, instrument_id, day, exit_day, ret, win, reason)
        select ${spec.id}, ${id}::uuid, day, exit_day, ret, win, reason from unnest(
          ${part.map((r) => r.day)}::text[]::date[],
          ${part.map((r) => r.exit)}::text[]::date[],
          ${part.map((r) => String(r.ret))}::text[]::double precision[],
          ${part.map((r) => String(r.win))}::text[]::boolean[],
          ${part.map((r) => r.reason)}::text[]
        ) as t(day, exit_day, ret, win, reason)`;
    }
    summary.instruments++;
    summary.labels += rows.length;
    summary.wins += rows.filter((r) => r.win).length;
    await report.progress(n + 1, ids.length, `Labelled ${n + 1} of ${ids.length} stocks`);
  }
  if (win.kind === 'spike' && gaps.length > 0)
    summary.gap = { winners: gaps.length, medianGapPct: median(gaps), medianShare: median(shares) };
  return summary;
}

/**
 * An hourly (N914) or 5-minute (N915) run's labels: the same `labLabels` over each stock's bars
 * of regular hours (entry at the next bar's open), a label's long-gap test on the bars' New York
 * days. Only bars of the search period's days are read, so no label reads a lockbox price.
 */
async function labelIntraday(
  sql: postgres.Sql,
  spec: { id: string; objective: Pick<LabObjective, 'win' | 'costs' | 'searchFrom' | 'searchTo'> },
  period: '1h' | '5m' | '1m',
  report: Pick<LabRunReporter, 'progress' | 'signal'>,
): Promise<LabLabelSummary> {
  const { win, costs, searchFrom, searchTo } = spec.objective;
  const T = (name: string) => sql.unsafe(`lab.${name}_${period}`);
  const words = { '1h': 'hourly', '5m': '5-minute', '1m': '1-minute' }[period];
  await sql`delete from ${T('label')} where run_id = ${spec.id}`;
  const ids = await sql<{ instrument_id: string }[]>`
    select distinct instrument_id::text from ${T('bar_state')} where bars > 0
       and year between ${Number(searchFrom.slice(0, 4))} and ${Number(searchTo.slice(0, 4))}
     order by 1`;
  const summary: LabLabelSummary = { instruments: 0, labels: 0, wins: 0 };
  const gaps: number[] = [];
  const shares: number[] = [];
  for (const [n, { instrument_id: id }] of ids.entries()) {
    if (report.signal.aborted) throw report.signal.reason ?? new Error('cancelled');
    const bars = await sql<{ ts: string; day: string; open: number; close: number }[]>`
      select to_char(ts at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as ts,
             to_char(day, 'YYYY-MM-DD') as day, open, close
        from ${T('bar')}
       where instrument_id = ${id}::uuid and day between ${searchFrom}::date and ${searchTo}::date
       order by ts`;
    const labels = labLabels(
      {
        days: bars.map((b) => b.day),
        open: bars.map((b) => b.open),
        close: bars.map((b) => b.close),
      },
      win,
      costs.slippageBps,
    );
    const rows: { ts: string; exit: string; ret: number; win: boolean; reason: string }[] = [];
    for (const [t, l] of labels.entries()) {
      const ts = bars[t]?.ts;
      const exit = l ? bars[l.exitIndex]?.ts : undefined;
      if (!l || !ts || !exit) continue;
      if (win.kind === 'spike' && l.win && Number.isFinite(l.gapPct) && l.movePct > 0) {
        gaps.push(l.gapPct);
        shares.push(l.gapPct / l.movePct);
      }
      rows.push({ ts, exit, ret: l.ret, win: l.win, reason: l.reason });
    }
    for (let i = 0; i < rows.length; i += CHUNK) {
      const part = rows.slice(i, i + CHUNK);
      await sql`
        insert into ${T('label')} (run_id, instrument_id, ts, exit_ts, ret, win, reason)
        select ${spec.id}, ${id}::uuid, ts, exit_ts, ret, win, reason from unnest(
          ${part.map((r) => r.ts)}::text[]::timestamptz[],
          ${part.map((r) => r.exit)}::text[]::timestamptz[],
          ${part.map((r) => String(r.ret))}::text[]::double precision[],
          ${part.map((r) => String(r.win))}::text[]::boolean[],
          ${part.map((r) => r.reason)}::text[]
        ) as t(ts, exit_ts, ret, win, reason)`;
    }
    summary.instruments++;
    summary.labels += rows.length;
    summary.wins += rows.filter((r) => r.win).length;
    await report.progress(n + 1, ids.length, `Labelled ${n + 1} of ${ids.length} stocks, ${words}`);
  }
  if (win.kind === 'spike' && gaps.length > 0)
    summary.gap = { winners: gaps.length, medianGapPct: median(gaps), medianShare: median(shares) };
  return summary;
}
