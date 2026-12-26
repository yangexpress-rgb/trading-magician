import { addDays, isLongGap, tradingDays } from '@tm/domain';
import type { Sql } from './db';
import type { VendorListing } from './vendor';

/**
 * Where a ticker may have changed hands, and what says so (N837). Writes nothing and asks nobody:
 * `tickers.ts` brings Alpaca's records and does the split.
 */

// ---------------------------------------------------------------------------
// Finding

export interface TickerGap {
  instrumentId: number;
  symbol: string;
  /** The app's name for the instrument. */
  name: string | null;
  /** The last day with a trade before the stretch, and the first after it. */
  last: string;
  first: string;
  /** Sessions between them, and how many of those carry a bar without a trade. */
  sessions: number;
  carried: number;
}

/**
 * Every stretch of more than 20 sessions in which an instrument did not trade, with trades on
 * both sides. Bars of no volume are not trades: Alpaca carries a stopped company's last price
 * for months, so a gap can be hidden under them (SE has 165 between Spectra Energy and Sea).
 */
export async function findGaps(sql: Sql): Promise<TickerGap[]> {
  const rows = await sql<
    {
      id: string;
      symbol: string;
      name: string | null;
      last: string;
      first: string;
      carried: string;
    }[]
  >`
    WITH traded AS (
      SELECT instrument_id, day, lag(day) OVER (PARTITION BY instrument_id ORDER BY day) AS last
        FROM store.bar_1d_raw WHERE v > 0
    )
    SELECT i.instrument_id AS id, i.symbol, i.name, t.last::text AS last, t.day::text AS first,
           (SELECT count(*) FROM store.bar_1d_raw b
             WHERE b.instrument_id = t.instrument_id AND b.day > t.last AND b.day < t.day) AS carried
      FROM traded t JOIN store.instrument i ON i.instrument_id = t.instrument_id
     WHERE t.day - t.last > 21
     ORDER BY i.symbol, t.day`;
  return rows
    .filter((r) => isLongGap(r.last, r.first))
    .map((r) => ({
      instrumentId: Number(r.id),
      symbol: r.symbol,
      name: r.name,
      last: r.last,
      first: r.first,
      sessions: tradingDays(addDays(r.last, 1), addDays(r.first, -1)).length,
      carried: Number(r.carried),
    }));
}

/** A corporate action after which a company no longer trades under its ticker. */
const ENDS: Readonly<Record<string, string>> = {
  cash_merger: 'cash merger',
  stock_merger: 'stock merger',
  stock_and_cash_merger: 'stock and cash merger',
  worthless_removal: 'removed as worthless',
  redemption: 'redeemed',
  name_change: 'renamed',
};

export interface TickerAction {
  kind: string;
  day: string;
  symbol: string;
  otherSymbol: string | null;
}

/** Alpaca's end-of-ticker actions and renames under this ticker, or into it, as stored. */
export async function tickerActions(sql: Sql, symbols: readonly string[]): Promise<TickerAction[]> {
  if (symbols.length === 0) return [];
  const rows = await sql<
    { kind: string; day: string; symbol: string; other_symbol: string | null }[]
  >`SELECT kind, ex_date::text AS day, symbol, other_symbol FROM store.corporate_action
     WHERE ex_date IS NOT NULL AND kind IN ${sql(Object.keys(ENDS))}
       AND (symbol IN ${sql(symbols as string[])}
            OR (kind = 'name_change' AND other_symbol IN ${sql(symbols as string[])}))
       AND symbol IS DISTINCT FROM other_symbol
     ORDER BY ex_date, kind`;
  return rows.map((r) => ({
    kind: r.kind,
    day: r.day,
    symbol: r.symbol,
    otherSymbol: r.other_symbol,
  }));
}

/** A company Alpaca says left its ticker, which then traded on without a long gap. */
export interface QuickChange {
  symbol: string;
  action: TickerAction;
  /** Sessions with trades under the ticker after that day. */
  tradedAfter: number;
}

/**
 * Tickers that changed hands without a gap long enough to see: Alpaca records the company's end
 * or its rename away, and more than five sessions still traded under the ticker afterwards. The
 * day the ticker changed hands is not certain from this alone, so these are listed, never split.
 */
export async function findQuickChanges(
  sql: Sql,
  gaps: readonly TickerGap[],
): Promise<QuickChange[]> {
  const rows = await sql<
    { kind: string; day: string; symbol: string; other_symbol: string | null; after: string }[]
  >`
    SELECT x.* FROM (
      SELECT a.kind, a.ex_date::text AS day, a.symbol, a.other_symbol,
             (SELECT count(*) FROM store.bar_1d_raw b
               WHERE b.instrument_id = i.instrument_id AND b.v > 0 AND b.day > a.ex_date) AS after
        FROM store.corporate_action a
        JOIN store.instrument i ON i.instrument_id = a.instrument_id AND i.symbol = a.symbol
       WHERE a.ex_date IS NOT NULL AND a.kind IN ${sql(Object.keys(ENDS))}
         AND a.symbol IS DISTINCT FROM a.other_symbol
    ) x WHERE x.after > 5 ORDER BY x.symbol, x.day`;
  return rows
    .filter(
      (r) =>
        !gaps.some(
          (g) => g.symbol === r.symbol && r.day >= addDays(g.last, -END_DAYS) && r.day <= g.first,
        ),
    )
    .map((r) => ({
      symbol: r.symbol,
      action: { kind: r.kind, day: r.day, symbol: r.symbol, otherSymbol: r.other_symbol },
      tradedAfter: Number(r.after),
    }));
}

// ---------------------------------------------------------------------------
// Judging

/** A company's last trades can come this many days before the day Alpaca dates its end. */
const END_DAYS = 10;

/**
 * What is known about a gap from outside the store, checked against Alpaca's records before it
 * counts. `was` is a word of the former company's name that the ticker's present one must not
 * carry; null where the two companies share a name (Beyond took Bed Bath & Beyond's with its
 * ticker). `from` is the month the ticker traded again. `settled` (N853): the company's end, or the
 * cancelling of its shares, is in public filings, so it counts although Alpaca has no record of the
 * ticker or gives both companies one name. A company whose shares were cancelled in bankruptcy and
 * that listed new ones is split too: a price of the old shares says nothing about the new.
 */
export interface KnownGap {
  symbol: string;
  from: string;
  verdict: 'reused' | 'same';
  was: string | null;
  note: string;
  settled?: true;
}

const reused = (symbol: string, from: string, was: string | null, note: string): KnownGap => ({
  symbol,
  from,
  verdict: 'reused',
  was,
  note,
});

const settled = (symbol: string, from: string, note: string): KnownGap => ({
  ...reused(symbol, from, null, note),
  settled: true,
});

const same = (symbol: string, from: string, note: string): KnownGap => ({
  symbol,
  from,
  verdict: 'same',
  was: null,
  note,
});

export const KNOWN_GAPS: readonly KnownGap[] = [
  reused('ANSS', '2026-11', 'ansys', 'Ansys, bought by Synopsys in July 2025'),
  reused('APC', '2026-02', 'anadarko', 'Anadarko Petroleum, bought by Occidental in August 2019'),
  reused('AT', '2026-09', 'atlantic power', 'Atlantic Power, taken private in May 2021'),
  reused('AV', '2026-05', 'aviva', 'Aviva’s American shares, delisted in December 2016'),
  settled('BBBY', '2025-08', 'Bed Bath & Beyond, delisted in May 2023; Beyond took its name'),
  reused(
    'CAM',
    '2025-10',
    'cameron',
    'Cameron International, bought by Schlumberger in April 2016',
  ),
  reused('CHA', '2025-04', 'china telecom', 'China Telecom, delisted in January 2021'),
  reused('CSRA', '2026-08', 'csra', 'CSRA, bought by General Dynamics in April 2018'),
  reused('FII', '2026-12', 'federated', 'Federated Investors, FHI since February 2020'),
  reused('GSX', '2025-09', 'techedu', 'GSX Techedu, renamed Gaotu in 2021'),
  reused('LIFE', '2026-01', 'atyr', 'aTyr Pharma, ATYR since June 2024'),
  reused('NFX', '2026-07', 'newfield', 'Newfield Exploration, bought by Encana in February 2019'),
  reused('PCL', '2025-08', 'plum creek', 'Plum Creek Timber, bought by Weyerhaeuser in 2016'),
  reused('PCLN', '2025-10', 'priceline', 'Priceline, BKNG since February 2018'),
  reused('POM', '2025-10', 'pepco', 'Pepco Holdings, bought by Exelon in March 2016'),
  reused('SE', '2017-10', 'spectra', 'Spectra Energy, bought by Enbridge in February 2017'),
  reused('SPLS', '2026-01', 'staples', 'Staples, taken private in September 2017'),
  reused('UN', '2026-07', 'unilever', 'Unilever N.V., merged into Unilever PLC in November 2020'),
  reused('XL', '2020-12', 'xl group', 'XL Group, bought by AXA in September 2018'),
  settled(
    'ADT',
    '2018-01',
    'ADT Corporation, taken private in May 2016; ADT Inc. listed in January 2018',
  ),
  settled(
    'AGC',
    '2020-12',
    'Advent Claymore Convertible Securities and Income Fund II, merged away in August 2018',
  ),
  settled('CA', '2023-12', 'CA, Inc., bought by Broadcom in November 2018'),
  settled(
    'CART',
    '2023-09',
    'Carolina Trust BancShares, bought by Carolina Financial in December 2019',
  ),
  settled('DI', '2026-12', 'a fund that began in December 2026 has the ticker now'),
  settled(
    'DNB',
    '2020-07',
    'Dun & Bradstreet, taken private in February 2019; new shares listed in July 2020',
  ),
  settled(
    'DOW',
    '2019-04',
    'Dow Chemical, merged into DowDuPont in August 2017; Dow Inc. listed in April 2019',
  ),
  settled('DV', '2021-04', 'DeVry Education, ATGE since May 2017'),
  settled('EMC', '2023-05', 'EMC Corporation, bought by Dell in September 2016'),
  settled(
    'GRN',
    '2019-09',
    'the first iPath carbon note, off the exchange in April 2018; Series B is a new note',
  ),
  settled('LLL', '2021-10', 'L3 Technologies, merged with Harris in June 2019'),
  settled('MON', '2021-03', 'Monsanto, bought by Bayer in June 2018'),
  settled('NATL', '2023-10', 'National Interstate, bought by Great American in November 2016'),
  settled('ONE', '2018-03', 'Higher One, bought by Blackboard in August 2016'),
  settled(
    'PARA',
    '2021-02',
    'Vicon Industries, whose ticker VII a company later named Banzai and Parabolic took in 2021',
  ),
  settled('PBY', '2018-06', 'Pep Boys, bought by Icahn Enterprises in February 2016'),
  settled('PX', '2021-10', 'Praxair, merged into Linde in October 2018'),
  settled('SHLD', '2020-11', 'Sears Holdings, off Nasdaq in October 2018'),
  settled('SHLD', '2023-09', 'a fund that began in September 2023 has the ticker now'),
  settled(
    'SMI',
    '2021-09',
    'Semiconductor Manufacturing International, left the NYSE in June 2019',
  ),
  settled('SN', '2023-07', 'Sanchez Energy, off the NYSE in February 2019'),
  settled('STR', '2022-06', 'Questar, bought by Dominion in September 2016'),
  settled('VAL', '2019-07', 'Valspar, bought by Sherwin-Williams in June 2017'),
  // The same company, but not the same shares.
  settled('BTU', '2017-04', 'Peabody Energy’s old shares, cancelled in bankruptcy on 2017-04-03'),
  settled(
    'CHK',
    '2021-02',
    'Chesapeake Energy’s old shares, cancelled in bankruptcy on 2021-02-09',
  ),
  settled(
    'CRC',
    '2020-10',
    'California Resources’ old shares, cancelled in bankruptcy on 2020-10-27',
  ),
  settled('DBD', '2023-08', 'Diebold Nixdorf’s old shares, cancelled in bankruptcy on 2023-08-11'),
  settled('DO', '2022-03', 'Diamond Offshore’s old shares, cancelled in bankruptcy on 2021-04-23'),
  settled(
    'EXE',
    '2021-02',
    'Chesapeake Energy’s old shares, cancelled in bankruptcy on 2021-02-09',
  ),
  settled('GPOR', '2021-05', 'Gulfport Energy’s old shares, cancelled in bankruptcy on 2021-05-17'),
  settled('MNK', '2022-10', 'Mallinckrodt’s old shares, cancelled in bankruptcy on 2022-06-16'),
  settled('VAL', '2021-05', 'the old Valaris’ shares, ended in its bankruptcy on 2021-04-30'),
  // One company or fund on both sides.
  same('EFU', '2017-10', 'one fund, hardly traded'),
  same('GRN', '2020-02', 'one note, hardly traded'),
  same('GRN', '2020-06', 'one note, hardly traded'),
  same('GRN', '2020-08', 'one note, hardly traded'),
  same('ONE', '2022-01', 'OneSmart International Education before and after'),
  same('SMCI', '2020-01', 'Super Micro Computer, off Nasdaq from August 2018 to January 2020'),
  same('STI', '2022-09', 'Nubia Brand International, STI since February 2024, hardly traded'),
  same('NBIS', '2024-10', 'Yandex N.V., halted from February 2022, renamed Nebius'),
];

const knownGap = (gap: Pick<TickerGap, 'symbol' | 'first'>) =>
  KNOWN_GAPS.find((k) => k.symbol === gap.symbol && k.from === gap.first.slice(0, 7));

/** Gaps nobody has settled: neither split nor known to be the same company. */
export async function unsettledGaps(sql: Sql): Promise<TickerGap[]> {
  return (await findGaps(sql)).filter((g) => knownGap(g)?.verdict !== 'same');
}

export interface Verdict {
  verdict: 'reused' | 'same' | 'undecided';
  why: string;
}

const actionText = (a: TickerAction) => {
  const other = a.otherSymbol
    ? a.kind === 'name_change'
      ? ` ${a.otherSymbol}`
      : ` (${a.otherSymbol})`
    : '';
  return `${ENDS[a.kind] ?? a.kind}${other} on ${a.day}`;
};

const firstWord = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .split(' ')
    .find((w) => w && w !== 'the') ?? '';

/** The record of the company that has the ticker now: the active one, else the only one. */
export const presentListing = (records: readonly VendorListing[]) =>
  records.find((r) => r.status === 'active') ?? (records.length === 1 ? records[0] : undefined);

/** Whether the company after the gap is another one, and what says so (pure). */
export function judge(
  gap: Pick<TickerGap, 'symbol' | 'last' | 'first'>,
  records: readonly VendorListing[],
  actions: readonly TickerAction[],
  known: KnownGap | undefined = knownGap(gap),
): Verdict {
  const now = presentListing(records);
  const listed = now?.name ? `Alpaca lists ${gap.symbol} as ${now.name}` : null;
  const ended = actions.find(
    (a) => a.symbol === gap.symbol && a.day >= addDays(gap.last, -END_DAYS) && a.day <= gap.first,
  );
  const arrived = actions.find(
    (a) =>
      a.kind === 'name_change' &&
      a.otherSymbol === gap.symbol &&
      a.day > gap.last &&
      a.day <= addDays(gap.first, END_DAYS),
  );
  const say = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join('; ');
  if (known?.verdict === 'same')
    return ended
      ? { verdict: 'undecided', why: say(`Alpaca: ${actionText(ended)}`, `but ${known.note}`) }
      : { verdict: 'same', why: say(known.note, listed) };
  if (ended)
    return {
      verdict: 'reused',
      why: say(`Alpaca: ${gap.symbol} ${actionText(ended)}`, listed, known?.note),
    };
  if (known?.settled) return { verdict: 'reused', why: say(known.note, listed) };
  if (records.length === 0)
    return { verdict: 'undecided', why: say('Alpaca gave no record of it', known?.note) };
  const names = [...new Set(records.flatMap((r) => (r.name ? [r.name] : [])))];
  if (new Set(names.map(firstWord)).size > 1)
    return {
      verdict: 'reused',
      why: say(`Alpaca lists ${gap.symbol} as ${names.join(' and as ')}`, known?.note),
    };
  if (known) {
    if (!now?.name)
      return { verdict: 'undecided', why: say('Alpaca gives no name for it now', known.note) };
    if (known.was && now.name.toLowerCase().includes(known.was))
      return { verdict: 'undecided', why: say(listed, `the former company: ${known.note}`) };
    return { verdict: 'reused', why: say(listed, known.note) };
  }
  return {
    verdict: 'undecided',
    why: say(
      arrived ? `Alpaca: ${arrived.symbol} ${actionText(arrived)}` : null,
      listed ?? 'Alpaca gives no name for it',
      'nothing says the company before was another',
    ),
  };
}
