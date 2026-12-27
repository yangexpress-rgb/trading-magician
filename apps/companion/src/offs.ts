// Read-only: what a copy would change beyond T1, stock by stock, with the companion's own judgeCopy.
// cd ~/tm-n896/code/apps/companion && DATABASE_URL=<NEW> npx tsx <this file, copied to src/offs.ts of a scratch checkout>
import postgres from 'postgres';
import { samePrice } from '@tm/domain';
import { judgeCopy, type CopyPair } from './lab-copy';
const sql = postgres(process.env.DATABASE_URL as string, { max: 1, connection: { default_transaction_read_only: true } as never });
const names = new Map((await sql<{ id: string; s: string; last: string }[]>`
  select t.instrument_id::text as id, t.last_day::text as last,
         coalesce(f.symbol, x.symbol, i.symbol, m.symbol, t.instrument_id::text) as s
    from lab.bar_state t left join lab.former_member f using (instrument_id) left join lab.context_symbol x using (instrument_id)
    left join companion.instrument i on i.id = t.instrument_id left join lab.ml_instrument m using (instrument_id)
   where t.bar_size = '1d'`).map((r) => [r.id, r]));
const K = ['open', 'high', 'low', 'close', 'volume', 'close_raw', 'volume_raw'];
const byDay = new Map<string, number>(); const byKind = new Map<string, number>(); const lines: string[] = [];
let small = 0, stocks = 0, held = 0; const causes: Record<string, number> = {}; const samples: string[] = [];
for (const id of (await sql<{ id: string }[]>`select distinct instrument_id::text as id from lab.bar_copy_in`).map((r) => r.id)) {
  const rows = await sql<Record<string, never>[]>`
    select s.day::text as d, b.instrument_id is not null as held, s.open so, s.high sh, s.low sl, s.close sc, s.volume sv, s.close_raw sr, s.volume_raw svr,
           b.open bo, b.high bh, b.low bl, b.close bc, b.volume bv, b.close_raw br, b.volume_raw bvr
      from lab.bar_copy_in s left join lab.bar b on b.instrument_id = s.instrument_id and b.bar_size = '1d' and b.day = s.day
     where s.instrument_id = ${id}::uuid order by s.day`;
  const pairs = rows.map((r: Record<string, unknown>) => ({ day: r.d, lab: r.held ? [r.bo, r.bh, r.bl, r.bc, r.bv, r.br, r.bvr] : null, store: [r.so, r.sh, r.sl, r.sc, r.sv, r.sr, r.svr] })) as unknown as CopyPair[];
  const j = judgeCopy(pairs, names.get(id)?.last ?? null);
  for (const c of j.changes) causes[c.cause] = (causes[c.cause] ?? 0) + 1;
  if (!j.off) continue;
  const far = j.off > 5; if (far) held++; else { stocks++; small += j.off; }
  const kinds = new Map<string, number>(); const days: string[] = [];
  for (const { pair, cause } of j.changes) {
    const l = pair.lab; const last = names.get(id)?.last ?? '';
    let kind = '';
    if (!l) { if (cause === 'company') kind = 'added day'; }
    else if (cause === 'company') kind = 'raw close differs';
    else if (cause === 'other') { const off = [0, 1, 2, 3].filter((i) => !samePrice(l[i] as number, pair.store[i] as number)); if (off.length) kind = off.map((i) => K[i]).join('+'); }
    if (!kind) continue;
    kinds.set(kind, (kinds.get(kind) ?? 0) + 1); days.push(pair.day);
    if (!far) {
      byDay.set(pair.day, (byDay.get(pair.day) ?? 0) + 1); byKind.set(kind, (byKind.get(kind) ?? 0) + 1);
      if (l) { const m = Math.max(...[0, 1, 2, 3].map((i) => Math.abs((pair.store[i] as number) / (l[i] as number) - 1))); samples.push(`${m.toFixed(5)} ${names.get(id)?.s} ${pair.day} ${kind}`); }
    }
  }
  if (far) lines.push(`HELD ${names.get(id)?.s} off ${j.off}: ${[...kinds].map(([k, n]) => `${k} ${n}`).join(', ')}; ${days[0]} to ${days.at(-1)}`);
}
const top = (m: Map<string, number>, n: number) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${k}: ${v}`).join('\n  ');
console.log(`causes ${JSON.stringify(causes)}\nheld stocks ${held}; other stocks ${stocks} with ${small} bars off`);
console.log(`by kind:\n  ${top(byKind, 40)}\nby day (${byDay.size} days):\n  ${top(byDay, 40)}`);
console.log(lines.join('\n'));
const rel = samples.map((s) => Number(s.split(' ')[0])).sort((a, b) => a - b);
console.log(`size of the largest price difference: median ${rel[rel.length >> 1]}, 90% ${rel[Math.floor(rel.length * 0.9)]}, max ${rel.at(-1)}\nlargest 40:\n  ${samples.sort().reverse().slice(0, 40).join('\n  ')}`);
await sql.end();
