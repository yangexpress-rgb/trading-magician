import type { LabSymbolBarsAnswer } from '@tm/db';
import { LAB_SYMBOL_BARS_MAX } from '@tm/db';
import type postgres from 'postgres';
import type { CloudData } from './cloud-data';
import { LAB_FROM, LAB_GROUP } from './lab';

/**
 * Pattern Lab's delisted-price probe (P1, N745): for former S&P 500 members
 * the app can't match to a listing, asks Alpaca (through the cloud, with the
 * admin's key) for daily bars by ticker, and compares the dates it has with
 * the member's time in the index. A reused ticker (the old company delisted,
 * a new one took the symbol) shows as bars that start after the membership
 * began. Nothing is stored: this only says what Alpaca still holds.
 */

export interface ProbeRow {
  symbol: string;
  memberFrom: string;
  memberTo: string | null;
  bars: number;
  first: string | null;
  last: string | null;
  /** covered, partial (bars miss part of the membership), none. */
  verdict: 'covered' | 'partial' | 'none';
}

const day = (t: string) => t.slice(0, 10);

/** The unmatched former members since the lab's first day, by symbol. */
export async function unmatchedMembers(sql: postgres.Sql): Promise<string[]> {
  const rows = await sql<{ symbol: string }[]>`
    select distinct symbol from companion.membership_period
     where group_id = ${LAB_GROUP} and instrument_id is null
       and (to_date is null or to_date > ${LAB_FROM}) order by symbol`;
  return rows.map((r) => r.symbol);
}

export async function probeSymbols(
  sql: postgres.Sql,
  cloud: Pick<CloudData, 'ask'>,
  symbols: readonly string[],
  end: string,
): Promise<ProbeRow[]> {
  const periods = await sql<{ symbol: string; from: string; to: string | null }[]>`
    select symbol, min(greatest(from_date, ${LAB_FROM}::date))::text as from,
      case when bool_or(to_date is null) then null else max(to_date)::text end as to
      from companion.membership_period
     where group_id = ${LAB_GROUP} and symbol = any(${symbols as string[]}::text[])
       and (to_date is null or to_date > ${LAB_FROM})
     group by symbol`;
  const span = new Map(periods.map((p) => [p.symbol, p]));
  const out: ProbeRow[] = [];
  for (let i = 0; i < symbols.length; i += LAB_SYMBOL_BARS_MAX) {
    const batch = symbols.slice(i, i + LAB_SYMBOL_BARS_MAX);
    const answer = await cloud.ask<LabSymbolBarsAnswer>('lab_symbol_bars', {
      symbols: batch,
      start: LAB_FROM,
      end,
      adjustment: 'raw',
    });
    for (const symbol of batch) {
      const rows = JSON.parse(answer.bars[symbol] ?? '[]') as { t: string }[];
      const first = rows[0] ? day(rows[0].t) : null;
      const last = rows.at(-1) ? day((rows.at(-1) as { t: string }).t) : null;
      const p = span.get(symbol);
      const memberFrom = p?.from ?? LAB_FROM;
      const memberTo = p?.to ?? null;
      let verdict: ProbeRow['verdict'] = 'none';
      if (first && last) {
        const startsOk = first <= addDaysIso(memberFrom, 7);
        const endsOk =
          memberTo === null ? last >= addDaysIso(end, -7) : last >= addDaysIso(memberTo, -12);
        verdict = startsOk && endsOk ? 'covered' : 'partial';
      }
      out.push({ symbol, memberFrom, memberTo, bars: rows.length, first, last, verdict });
    }
  }
  return out;
}

function addDaysIso(d: string, n: number): string {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}
