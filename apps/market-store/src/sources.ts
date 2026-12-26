import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { createAlpacaHistory, type AlpacaClient } from '@tm/alpaca';
import {
  addDays,
  currentSymbolFor,
  NDX_PERIODS,
  priceSourceOf,
  SP500_PERIODS,
  type Bar,
  type HistoricalDataProvider,
  type PriceSource,
} from '@tm/domain';
import type { Rounding, VendorBar } from './adjust';
import type { AlpacaVendor } from './alpaca';
import { currentStoreVersion, type Sql } from './db';
import { createStoreHistory } from './read';

/**
 * Looks at the companies that `PRICE_SOURCES` (@tm/domain) puts together, and copies the index
 * members' daily bars, as back tests read them, out of the store beside the corrected ones (N880).
 * Both only read: the store is not written to, and what Alpaca sends goes to the screen or the copy.
 */

const line = (b: VendorBar) =>
  `    ${b.t.slice(0, 10)}  open ${b.o}  high ${b.h}  low ${b.l}  close ${b.c}  volume ${b.v}`;

/** Raw daily bars of tickers, as of a day, one block a ticker. */
export async function tickerBars(
  vendor: Pick<AlpacaVendor, 'dailyBars'>,
  tickers: readonly string[],
  from: string,
  to: string,
  tickerOn?: string,
): Promise<string[]> {
  const out: string[] = [];
  for (const ticker of tickers) {
    const got = await vendor.dailyBars([ticker], from, to, 'raw', tickerOn);
    const bars = (got.data.get(ticker) ?? []).filter((b) => b.t.slice(0, 10) <= to);
    out.push(`${ticker}${tickerOn ? ` as of ${tickerOn}` : ''}: ${bars.length} bars`);
    out.push(...bars.map(line));
  }
  return out;
}

/** The bars around every join of a company's parts, raw and as they are served, and its ends. */
export async function sourceBars(
  vendor: Pick<AlpacaVendor, 'dailyBars'>,
  source: PriceSource,
  today: string,
): Promise<string[]> {
  const last = source.last ?? today;
  const out = [`${source.symbol} ${source.name}: ${source.note}`];
  const served = (await vendor.dailyBars([source.symbol], '2016-01-04', last, 'all')).data.get(
    source.symbol,
  );
  const raw = (await vendor.dailyBars([source.symbol], '2016-01-04', last, 'raw')).data.get(
    source.symbol,
  );
  const bars = (raw ?? []).filter((b) => b.t.slice(0, 10) <= last);
  const adjusted = new Map((served ?? []).map((b) => [b.t.slice(0, 10), b]));
  const first = bars[0];
  const end = bars.at(-1);
  if (!first || !end) return [...out, '  no bars'];
  out.push(`  ${bars.length} bars, ${first.t.slice(0, 10)} to ${end.t.slice(0, 10)}`);
  const joins = source.segments.flatMap((s) => (s.until ? [s.until] : []));
  for (const join of joins) {
    const at = bars.findIndex((b) => b.t.slice(0, 10) >= join);
    out.push(`  joined on ${join}:`);
    for (const b of bars.slice(Math.max(0, at - 2), at + 2)) {
      const a = adjusted.get(b.t.slice(0, 10));
      out.push(`${line(b)}  adjusted close ${a?.c ?? 'none'}`);
    }
  }
  return out;
}

export interface CopiedMember {
  group: string;
  /** The ticker in the index's list. */
  symbol: string;
  from: string;
  to: string | null;
  /** The instrument read for it, null when the app has none. */
  instrumentId: string | null;
  /** The symbol its bars were asked by. */
  priced: string | null;
}

export interface CopiedInstrument {
  id: string;
  symbol: string;
  assetClass: string;
}

export interface MembersCopy {
  storeVersion: number | null;
  from: string;
  to: string;
  instruments: CopiedInstrument[];
  /** The members as back tests read them now, and with every company under its own symbol. */
  before: CopiedMember[];
  after: CopiedMember[];
  /** Symbols whose bars are corrected: from Alpaca, or with `correctedFromStore` from the store. */
  fetched: string[];
  /** What the folder `5m/` holds, when 5-minute bars were asked for. */
  fiveMinute?: { symbols: string[]; from: string };
  /** Symbols without a bar, by file. */
  empty: { store: string[]; corrected: string[] };
}

/** One bar as the copy keeps it, prices and volume as text. */
export type CopiedBar = [string, string, string, string, string, string, string];

const packed = (bars: readonly Bar[]): CopiedBar[] =>
  bars.map((b) => [
    b.start,
    b.end,
    b.open.toString(),
    b.high.toString(),
    b.low.toString(),
    b.close.toString(),
    b.volume.toString(),
  ]);

/** Half a year of a run and the days before it that its rules look back on. */
const FIVE_MINUTE_DAYS = 210;

const fileOf = (symbol: string) => `${symbol}.json.gz`;

/** Copies both sides' daily bars into `dir`: `store/` and `corrected/`, one file a symbol. */
export async function copyMembers(
  sql: Sql,
  vendor: Pick<AlpacaVendor, 'appClient'>,
  input: {
    dir: string;
    from: string;
    to: string;
    rounding: Rounding;
    now: () => Date;
    /** Symbols besides the members that the strategies read. */
    also: readonly string[];
    /** Symbols whose 5-minute bars of the last `FIVE_MINUTE_DAYS` go along, read as back tests do. */
    fiveMinute?: { symbols: readonly string[]; source: 'aggregate' | 'stored' };
    /** Takes the corrected bars from the store too, to measure a store that holds them. */
    correctedFromStore?: boolean;
  },
  log: (line: string) => void,
): Promise<MembersCopy> {
  const instruments = await sql<CopiedInstrument[]>`
    SELECT app_instrument_id AS id, symbol, asset_class AS "assetClass" FROM store.instrument
     WHERE app_instrument_id IS NOT NULL`;
  const byId = new Map(instruments.map((i) => [i.id, i]));
  const bySymbol = new Map(instruments.map((i) => [i.symbol, i]));
  const rows = await sql<
    { group: string; symbol: string; id: string | null; from: string; to: string | null }[]
  >`
    SELECT group_id AS "group", symbol, app_instrument_id AS id, from_date::text AS "from",
           to_date::text AS "to"
      FROM store.membership_period
     WHERE group_id IN ('sp500', 'ndx') AND from_date <= ${input.to}
       AND (to_date IS NULL OR to_date > ${input.from})
     ORDER BY 1, 2, 4`;
  const before = rows.map((r): CopiedMember => {
    const i = r.id ? byId.get(r.id) : undefined;
    return {
      group: r.group,
      symbol: r.symbol,
      from: r.from,
      to: r.to,
      instrumentId: i?.id ?? null,
      priced: i?.symbol ?? null,
    };
  });
  const after = (
    [
      ['sp500', SP500_PERIODS],
      ['ndx', NDX_PERIODS],
    ] as const
  ).flatMap(([group, periods]) =>
    periods
      .filter((p) => p.from <= input.to && (p.to === null || p.to > input.from))
      .map((p): CopiedMember => {
        const priced = currentSymbolFor(p);
        // A company new to the app gets an id of its own here, as it will there.
        return { ...p, group, priced, instrumentId: bySymbol.get(priced)?.id ?? `new:${priced}` };
      }),
  );
  const five = input.fiveMinute;
  const fiveFrom = addDays(input.to, -FIVE_MINUTE_DAYS);
  const asked = (symbol: string, interval: '1d' | '5m') => ({
    instrumentId: symbol,
    symbol,
    assetClass: bySymbol.get(symbol)?.assetClass ?? 'stock',
    interval,
    from: interval === '1d' ? input.from : fiveFrom,
    to: input.to,
    adjustment: 'split_and_dividend' as const,
    session: 'regular' as const,
  });
  const version = (await currentStoreVersion(sql))?.version ?? null;
  const store = createStoreHistory(sql, {
    rounding: input.rounding,
    now: input.now,
    openingAuctions: true,
    ...(five ? { fiveMinute: five.source } : {}),
    asOfVersion: () => version,
  });
  const alpaca = createAlpacaHistory(vendor.appClient as unknown as AlpacaClient, {
    now: input.now,
    openingAuctions: true,
  });
  const write = async (
    history: HistoricalDataProvider,
    folder: string,
    symbols: readonly string[],
    interval: '1d' | '5m' = '1d',
  ): Promise<string[]> => {
    await mkdir(join(input.dir, folder), { recursive: true, mode: 0o700 });
    const empty: string[] = [];
    let done = 0;
    const queue = [...symbols];
    const work = async () => {
      for (let symbol = queue.shift(); symbol !== undefined; symbol = queue.shift()) {
        const { bars } = await history.getBars(asked(symbol, interval));
        if (!bars.length) empty.push(symbol);
        await writeFile(
          join(input.dir, folder, fileOf(symbol)),
          gzipSync(JSON.stringify(packed(bars))),
          { mode: 0o600 },
        );
        done += 1;
        if (done % 100 === 0) log(`${folder}: ${done} of ${symbols.length} symbols`);
      }
    };
    await Promise.all(Array.from({ length: 8 }, work));
    return empty.sort();
  };
  const symbolsOf = (members: readonly CopiedMember[]) =>
    new Set(members.flatMap((m) => m.priced ?? []));
  const held = [...new Set([...symbolsOf(before), ...input.also])].sort();
  // Everything else is the same instrument with the same bars on both sides.
  const fetched = [...symbolsOf(after)]
    .filter((s) => priceSourceOf(s) !== undefined || !bySymbol.has(s))
    .sort();
  const emptyStore = await write(
    store,
    'store',
    [...new Set([...held, ...[...symbolsOf(after)].filter((s) => bySymbol.has(s))])].sort(),
  );
  const emptyCorrected = await write(
    input.correctedFromStore ? store : alpaca,
    'corrected',
    fetched,
  );
  if (five?.symbols.length) {
    const none = await write(store, '5m', five.symbols, '5m');
    if (none.length) throw new Error(`No 5-minute bars of ${none.join(', ')}`);
  }
  const copy: MembersCopy = {
    storeVersion: version,
    from: input.from,
    to: input.to,
    instruments,
    before,
    after,
    fetched,
    ...(five?.symbols.length ? { fiveMinute: { symbols: [...five.symbols], from: fiveFrom } } : {}),
    empty: { store: emptyStore, corrected: emptyCorrected },
  };
  await writeFile(join(input.dir, 'members.json'), `${JSON.stringify(copy)}\n`, { mode: 0o600 });
  return copy;
}
