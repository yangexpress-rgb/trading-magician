import type postgres from 'postgres';

/**
 * What later reads changed in the daily bars (N860), read from `lab.bar_correction` (N857): per day,
 * how many instruments, which figures and by how much, apart for bars that had already been read
 * with the day's volume final. That last count is what says whether the 20:15 read is late enough.
 * Reads only. Prints relative changes, never a price.
 */

const BAR = '1d';
const FIGURES = ['open', 'high', 'low', 'close', 'volume'] as const;
type Figure = (typeof FIGURES)[number];

export interface CorrectionGroup {
  day: string;
  /** Whether the bar that changed had been read once its day was final (`barsFinalAt`). */
  wasFinal: boolean;
  corrections: number;
  instruments: number;
  /** How many corrections changed each figure, and the largest relative change of it. */
  figures: Record<Figure, { changed: number; largest: number; symbol: string | null }>;
}

export interface CorrectionReport {
  from: string;
  /** The newest session any instrument has been read for, and how many were read once it was final. */
  newest: { day: string; read: number; settled: number } | null;
  groups: CorrectionGroup[];
  /** Histories downloaded again in full since then: their bars are replaced, not corrected. */
  redownloaded: number;
}

/** Whether this store keeps corrections: a companion with N857 has run on it. */
export async function keepsCorrections(sql: postgres.Sql): Promise<boolean> {
  const [row] = await sql`select 1 where to_regclass('lab.bar_correction') is not null`;
  return !!row;
}

/** Corrections of bars dated `from` or later. */
export async function barCorrections(sql: postgres.Sql, from: string): Promise<CorrectionReport> {
  const rows = await sql<
    { id: string; symbol: string; day: string; final: boolean; before: number[]; after: number[] }[]
  >`
    select c.instrument_id::text as id,
           coalesce(i.symbol, f.symbol, x.symbol, c.instrument_id::text) as symbol,
           c.day::text, c.was_final as final, c.before, c.after
      from lab.bar_correction c
      left join companion.instrument i on i.id = c.instrument_id
      left join lateral (select min(symbol) as symbol from lab.former_member
                          where instrument_id = c.instrument_id) f on true
      left join lab.context_symbol x on x.instrument_id = c.instrument_id
     where c.bar_size = ${BAR} and c.day >= ${from}::date
     order by c.day, c.was_final, c.id`;
  const groups: (CorrectionGroup & { ids: Set<string> })[] = [];
  for (const r of rows) {
    let g = groups.at(-1);
    if (!g || g.day !== r.day || g.wasFinal !== r.final) {
      const none = () => ({ changed: 0, largest: 0, symbol: null });
      g = {
        day: r.day,
        wasFinal: r.final,
        corrections: 0,
        instruments: 0,
        figures: { open: none(), high: none(), low: none(), close: none(), volume: none() },
        ids: new Set(),
      };
      groups.push(g);
    }
    g.corrections++;
    g.ids.add(r.id);
    g.instruments = g.ids.size;
    for (const [k, name] of FIGURES.entries()) {
      const was = r.before[k] as number;
      const is = r.after[k] as number;
      if (was === is) continue;
      const figure = g.figures[name];
      const by = was === 0 ? Number.POSITIVE_INFINITY : is / was - 1;
      figure.changed++;
      if (figure.symbol === null || Math.abs(by) > Math.abs(figure.largest)) {
        figure.largest = by;
        figure.symbol = r.symbol;
      }
    }
  }
  const [newest] = await sql<{ day: string | null; read: number; settled: number }[]>`
    select n.day::text, count(*)::int as read,
           (count(*) filter (where s.settled_for = n.day))::int as settled
      from lab.bar_state s, (select max(tried_for) as day from lab.bar_state where bar_size = ${BAR}) n
     where s.bar_size = ${BAR} and s.tried_for = n.day
     group by n.day`;
  const [again] = await sql<{ n: number }[]>`
    select count(distinct (instrument_id, found_at))::int as n from lab.bar_rebase
     where bar_size = ${BAR} and found_at >= ${from}::date`;
  return {
    from,
    newest: newest?.day ? { day: newest.day, read: newest.read, settled: newest.settled } : null,
    groups: groups.map(({ ids: _ids, ...g }) => g),
    redownloaded: again?.n ?? 0,
  };
}

export function correctionLines(r: CorrectionReport): string[] {
  const n = (x: number) => x.toLocaleString('en-US');
  const pct = (x: number) => `${x > 0 ? '+' : ''}${(x * 100).toPrecision(3)}%`;
  return [
    r.newest
      ? `${r.newest.day}: ${n(r.newest.settled)} of ${n(r.newest.read)} instruments read once its volume was final.`
      : 'No bar has been read yet.',
    r.groups.length === 0
      ? `No bar from ${r.from} on was changed by a later read.`
      : `Bars from ${r.from} on that a later read changed:`,
    ...r.groups.map((g) => {
      const figures = FIGURES.filter((f) => g.figures[f].changed > 0).map((f) => {
        const { changed, largest, symbol } = g.figures[f];
        return `${f} ${n(changed)} (largest ${pct(largest)}, ${symbol})`;
      });
      return `  ${g.day}, ${g.wasFinal ? 'after its final read' : 'before its final read'}: ${n(g.instruments)} instruments; ${figures.join(', ')}`;
    }),
    `Histories downloaded again in full since ${r.from}, not counted above: ${n(r.redownloaded)}.`,
  ];
}
