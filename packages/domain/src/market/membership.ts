import {
  NDX_HISTORY_FROM,
  NDX_HISTORY_PERIODS,
  NDX_HISTORY_SHA256,
  NDX_HISTORY_SOURCE as NDX_HISTORY_SOURCE_NAME,
  NDX_HISTORY_THROUGH,
} from './groups/ndx-history';
import {
  SP500_HISTORY_FROM,
  SP500_HISTORY_PERIODS,
  SP500_HISTORY_SHA256,
  SP500_HISTORY_SOURCE as SP500_HISTORY_SOURCE_NAME,
  SP500_HISTORY_THROUGH,
} from './groups/sp500-history';
import { stockGroup, type StockGroupId } from './stock-groups';

/**
 * Point-in-time index membership (data inputs part 2, item C, N324, ADR 0112).
 * A member's period runs from `from` until the day before `to`; `to` is null
 * while it is still a member. Back tests of the S&P 500 group and the pattern
 * factor store's universe read members as of each day; the screener, paper and
 * live runs and the ML trainer keep today's list (v1).
 */

export interface MembershipSpan {
  /** `YYYY-MM-DD`, the first day as a member. */
  from: string;
  /** `YYYY-MM-DD`, the first day no longer a member; null while still one. */
  to: string | null;
}

export interface MembershipPeriod extends MembershipSpan {
  symbol: string;
}

/**
 * The groups whose back tests read members as of each day; others read today's
 * list. The Nasdaq-100 joined on 2026-12-18 (N765): its history was stored for
 * Pattern Lab from 2026-12-17 (N756). Paper and live runs keep today's list.
 */
export const POINT_IN_TIME_GROUPS = ['sp500', 'ndx'] as const;
export type PointInTimeGroupId = (typeof POINT_IN_TIME_GROUPS)[number];

export const isPointInTimeGroup = (id: string): id is PointInTimeGroupId =>
  (POINT_IN_TIME_GROUPS as readonly string[]).includes(id);

/** One index change: who joins and who leaves, effective before the open on `on`. */
export interface IndexChange {
  on: string;
  add?: string;
  remove?: string;
}

/**
 * S&P 500 changes after the imported file's last day (N761), kept by hand from
 * S&P Dow Jones Indices' announcements until the next import covers them; a
 * change on or before the import's last day is ignored. Announced changes with
 * a later date may be listed ahead: the period simply ends or starts that day.
 */
export const SP500_CHANGES_AFTER_IMPORT: readonly IndexChange[] = [
  { on: '2026-09-21', add: 'BE', remove: 'TAP' },
  { on: '2026-09-21', add: 'P', remove: 'TTD' },
  { on: '2026-09-21', add: 'ILMN', remove: 'BLDR' },
  { on: '2026-10-01', add: 'VYLR' },
  { on: '2026-10-06', add: 'TWLO', remove: 'WBD' },
  { on: '2026-10-06', remove: 'CTVA' },
  { on: '2026-10-06', add: 'SKYD', remove: 'PSKY' }, // a rename: Paramount Skydance became Skydance
  { on: '2026-11-04', add: 'OKTA', remove: 'KVUE' },
  { on: '2026-12-02', add: 'SN', remove: 'AES' },
  { on: '2026-12-04', add: 'RKT', remove: 'TECH' },
  { on: '2026-12-21', add: 'LNG', remove: 'ARE' },
  { on: '2026-12-21', add: 'ROIV', remove: 'MOS' },
];
/** The last day the hand-kept changes were checked against the announcements. */
export const SP500_CHANGES_CHECKED = '2026-12-17';

/**
 * Nasdaq-100 changes after the imported file's last day, kept by hand from
 * Nasdaq's announcements like the S&P 500's above. The annual reconstitution
 * of December 2026 (Nasdaq's release of 2026-12-11): effective before the open
 * on Monday 2026-12-21. The pairs only keep the list readable: Nasdaq names
 * five that join and five that leave, not who replaces whom.
 */
export const NDX_CHANGES_AFTER_IMPORT: readonly IndexChange[] = [
  { on: '2026-12-21', add: 'ANT', remove: 'ALNY' },
  { on: '2026-12-21', add: 'GM', remove: 'CRWV' },
  { on: '2026-12-21', add: 'HLT', remove: 'DXCM' },
  { on: '2026-12-21', add: 'KMB', remove: 'MCHP' },
  { on: '2026-12-21', add: 'MDLN', remove: 'ODFL' },
];
/** The last day the hand-kept Nasdaq-100 changes were checked against the announcements. */
export const NDX_CHANGES_CHECKED = '2026-12-18';

/**
 * The first quarterly S&P rebalance taking effect after `day`: before the open
 * on the Monday after the third Friday of March, June, September and December.
 */
export function quarterlyRebalanceAfter(day: string): string {
  let y = Number(day.slice(0, 4));
  for (let k = 0; k < 8; k++) {
    for (const m of [3, 6, 9, 12]) {
      const first = new Date(Date.UTC(y, m - 1, 1));
      const friday = 1 + ((5 - first.getUTCDay() + 7) % 7) + 14;
      const effective = new Date(Date.UTC(y, m - 1, friday + 3)).toISOString().slice(0, 10);
      if (effective > day) return effective;
    }
    y++;
  }
  throw new Error(`no rebalance after ${day}`);
}

/**
 * Whether the hand-kept changes are overdue (2026-12-18): the next quarterly
 * rebalance after the last check and the last listed change has taken effect
 * (`today` on or after it) and nobody has checked the announcements since.
 */
export function sp500ChangesDue(today: string): { due: boolean; next: string; checked: string } {
  const lastListed = SP500_CHANGES_AFTER_IMPORT.reduce((m, c) => (c.on > m ? c.on : m), '');
  const after = SP500_CHANGES_CHECKED > lastListed ? SP500_CHANGES_CHECKED : lastListed;
  const next = quarterlyRebalanceAfter(after);
  return { due: today >= next, next, checked: SP500_CHANGES_CHECKED };
}

/**
 * Periods with later changes applied: a removal ends the symbol's open period,
 * an addition opens one. Throws when a change does not fit the periods, so a
 * typo never passes silently.
 */
export function applyIndexChanges(
  periods: readonly MembershipPeriod[],
  changes: readonly IndexChange[],
  after: string,
): MembershipPeriod[] {
  const out = periods.map((p) => ({ ...p }));
  for (const c of [...changes]
    .filter((x) => x.on > after)
    .sort((a, b) => a.on.localeCompare(b.on))) {
    if (c.remove) {
      const open = out.find((p) => p.symbol === c.remove && p.to === null);
      if (!open || open.from >= c.on) throw new Error(`${c.remove} is not a member before ${c.on}`);
      open.to = c.on;
    }
    if (c.add) {
      if (out.some((p) => p.symbol === c.add && p.to === null))
        throw new Error(`${c.add} is already a member on ${c.on}`);
      out.push({ symbol: c.add, from: c.on, to: null });
    }
  }
  return out;
}

/**
 * Periods of the imported file that are two companies under one ticker
 * (2026-12-18): the period is cut on `on`, so the part before can follow a
 * rename (SYMBOL_RENAMES) to the company's ticker now and the part after
 * stays with today's holder of the ticker.
 */
export const SP500_HISTORY_SPLITS: readonly { symbol: string; on: string; note: string }[] = [
  {
    symbol: 'IR',
    on: '2020-03-03',
    note: 'Ingersoll-Rand plc became Trane Technologies (TT, already in the file from 2020-03-03); Gardner Denver took the name and ticker IR and joined the index the same day',
  },
];

/** Cuts each period that covers a split's day in two. Throws when a split matches nothing. */
export function splitPeriods(
  periods: readonly MembershipPeriod[],
  splits: readonly { symbol: string; on: string }[],
): MembershipPeriod[] {
  let out = periods.map((p) => ({ ...p }));
  for (const s of splits) {
    const i = out.findIndex(
      (p) => p.symbol === s.symbol && p.from < s.on && (p.to === null || p.to > s.on),
    );
    const p = out[i];
    if (!p) throw new Error(`no ${s.symbol} period covers ${s.on}`);
    out = [...out.slice(0, i), { ...p, to: s.on }, { ...p, from: s.on }, ...out.slice(i + 1)];
  }
  return out;
}

/**
 * Periods of the imported file that count a company twice (N880), under the ticker it had then and
 * under one it got later. Such a period starts on `now`, or is left out when `now` is null.
 */
export const SP500_HISTORY_DOUBLES: readonly {
  symbol: string;
  from: string;
  now: string | null;
  note: string;
}[] = [
  {
    symbol: 'CCEP',
    from: '2016-01-04',
    now: null,
    note: 'Coca-Cola Enterprises, a member as CCE to 2016-05-30; Coca-Cola European Partners was never one',
  },
  {
    symbol: 'CPRI',
    from: '2016-01-04',
    now: '2018-09-19',
    note: 'Michael Kors, in the file as KORS to 2018-09-18; Capri Holdings from then on',
  },
];

/**
 * Members the imported file leaves out (N880). It has ACE under CB, the ticker ACE took on buying the
 * Chubb Corporation, and so no Chubb Corporation. Named by its own symbol (`PRICE_SOURCES`), because
 * the file's CB period covers the same days.
 */
export const SP500_HISTORY_MISSING: readonly (MembershipPeriod & { note: string })[] = [
  {
    symbol: 'CB.2016',
    from: '2016-01-04',
    to: '2016-01-15',
    note: 'The Chubb Corporation, a member until ACE bought it on 2016-01-14',
  },
];

/** Applies the doubles above. Throws when one matches nothing. */
export function withoutDoubles(
  periods: readonly MembershipPeriod[],
  doubles: readonly { symbol: string; from: string; now: string | null }[],
): MembershipPeriod[] {
  const out = periods.map((p) => ({ ...p }));
  for (const d of doubles) {
    const i = out.findIndex((p) => p.symbol === d.symbol && p.from === d.from);
    const p = out[i];
    if (!p) throw new Error(`no ${d.symbol} period starts on ${d.from}`);
    if (d.now === null) out.splice(i, 1);
    else p.from = d.now;
  }
  return out;
}

export const SP500_PERIODS: readonly MembershipPeriod[] = applyIndexChanges(
  splitPeriods(
    [
      ...withoutDoubles(
        SP500_HISTORY_PERIODS.map(([symbol, from, to]) => ({ symbol, from, to })),
        SP500_HISTORY_DOUBLES,
      ),
      ...SP500_HISTORY_MISSING.map(({ symbol, from, to }) => ({ symbol, from, to })),
    ],
    SP500_HISTORY_SPLITS,
  ),
  SP500_CHANGES_AFTER_IMPORT,
  SP500_HISTORY_THROUGH,
);

/** The last day the periods describe: the import's, or the hand-kept changes' check when later. */
export const SP500_PERIODS_THROUGH =
  SP500_CHANGES_CHECKED > SP500_HISTORY_THROUGH ? SP500_CHANGES_CHECKED : SP500_HISTORY_THROUGH;

/**
 * Point-in-time Nasdaq-100 membership (N756, imported from jmccarrell/n100tickers):
 * Pattern Lab's second universe and, since N765, the app's Nasdaq-100 back tests.
 */
export const NDX_PERIODS: readonly MembershipPeriod[] = applyIndexChanges(
  NDX_HISTORY_PERIODS.map(([symbol, from, to]) => ({ symbol, from, to })),
  NDX_CHANGES_AFTER_IMPORT,
  NDX_HISTORY_THROUGH,
);
/** The last day the periods describe: the import's, or the hand-kept changes' check when later. */
export const NDX_PERIODS_THROUGH =
  NDX_CHANGES_CHECKED > NDX_HISTORY_THROUGH ? NDX_CHANGES_CHECKED : NDX_HISTORY_THROUGH;

/**
 * How current a group's member data is, as a back test or pattern scan reads
 * it (O207): the imported history's last day for a point-in-time group, else
 * the day today's list was last refreshed ('' before its first refresh).
 */
export function groupMembersAsOf(id: StockGroupId): { asOf: string; pointInTime: boolean } {
  return isPointInTimeGroup(id)
    ? { asOf: POINT_IN_TIME_THROUGH[id], pointInTime: true }
    : { asOf: stockGroup(id).asOf, pointInTime: false };
}

/** The last day each point-in-time group's periods describe. */
export const POINT_IN_TIME_THROUGH: Record<PointInTimeGroupId, string> = {
  sp500: SP500_PERIODS_THROUGH,
  ndx: NDX_PERIODS_THROUGH,
};

/** Whether a span covers `date`. */
export const spanCovers = (s: MembershipSpan, date: string) =>
  s.from <= date && (s.to === null || date < s.to);

/** Whether any span overlaps the days `from`..`to` (both included). */
export const spanOverlaps = (s: MembershipSpan, from: string, to: string) =>
  s.from <= to && (s.to === null || s.to > from);

/** The symbols that were members on `date`, sorted. */
export function membersOn(periods: readonly MembershipPeriod[], date: string): string[] {
  return [...new Set(periods.filter((p) => spanCovers(p, date)).map((p) => p.symbol))].sort();
}

/**
 * Ticker changes of one company inside the files, each a same-day swap there
 * (FB out, META in on 2022-06-09). A period under the old symbol resolves to
 * the instrument under the newest one, so one company is one instrument.
 * Mergers that made a new company (MYL to VTRS, WRK to SW, PARA to PSKY) are
 * not renames and stay apart.
 */
export const SYMBOL_RENAMES: readonly { from: string; to: string; on: string }[] = [
  { from: 'QVCA', to: 'QRTEA', on: '2018-04-09' }, // Nasdaq-100
  { from: 'KORS', to: 'CPRI', on: '2018-09-19' },
  { from: 'HRS', to: 'LHX', on: '2019-06-01' },
  { from: 'DWDP', to: 'DD', on: '2019-06-03' },
  { from: 'TMK', to: 'GL', on: '2019-08-08' },
  { from: 'BHGE', to: 'BKR', on: '2019-10-18' },
  { from: 'SYMC', to: 'NLOK', on: '2019-11-05' },
  { from: 'HCP', to: 'PEAK', on: '2019-11-05' },
  { from: 'CBS', to: 'VIAC', on: '2019-12-05' },
  { from: 'BBT', to: 'TFC', on: '2019-12-09' },
  { from: 'JEC', to: 'J', on: '2019-12-10' },
  // Ingersoll-Rand plc's IR period before the split day above is today's TT.
  { from: 'IR', to: 'TT', on: '2020-03-03' },
  { from: 'UTX', to: 'RTX', on: '2020-04-03' },
  // Arconic Inc. became Howmet on 2020-04-01; the file changes the ticker three sessions later.
  { from: 'ARNC', to: 'HWM', on: '2020-04-06' },
  { from: 'CTL', to: 'LUMN', on: '2020-09-18' },
  { from: 'LB', to: 'BBWI', on: '2021-08-03' },
  { from: 'COG', to: 'CTRA', on: '2021-10-04' },
  { from: 'WLTW', to: 'WTW', on: '2022-01-10' },
  { from: 'VIAC', to: 'PARA', on: '2022-02-17' },
  { from: 'BLL', to: 'BALL', on: '2022-05-10' },
  { from: 'FB', to: 'META', on: '2022-06-09' },
  { from: 'ANTM', to: 'ELV', on: '2022-06-28' },
  { from: 'NLOK', to: 'GEN', on: '2022-11-08' },
  { from: 'PKI', to: 'RVTY', on: '2023-05-16' },
  { from: 'FISV', to: 'FI', on: '2023-06-07' },
  { from: 'RE', to: 'EG', on: '2023-07-10' },
  { from: 'ABC', to: 'COR', on: '2023-08-30' },
  { from: 'CDAY', to: 'DAY', on: '2024-02-01' },
  { from: 'PEAK', to: 'DOC', on: '2024-03-04' },
  { from: 'FLT', to: 'CPAY', on: '2024-03-25' },
  { from: 'FI', to: 'FISV', on: '2025-11-11' },
  { from: 'MMC', to: 'MRSH', on: '2026-01-14' },
  { from: 'BK', to: 'BNY', on: '2026-05-21' },
  { from: 'SATS', to: 'ECHO', on: '2026-06-24' },
  { from: 'PSKY', to: 'SKYD', on: '2026-10-06' },
];

/**
 * Tickers another company took over later: a period under the ticker that ended on or before `until`
 * is the former company's, which has a symbol of its own (N880, `PRICE_SOURCES`), so it never
 * resolves to today's instrument.
 */
export const REUSED_SYMBOLS: readonly { symbol: string; until: string; as: string }[] = [
  { symbol: 'DD', until: '2017-09-01', as: 'DD.2017' },
  { symbol: 'DOW', until: '2017-09-01', as: 'DOW.2017' },
  { symbol: 'PARA', until: '2025-08-08', as: 'PARA.2025' },
  { symbol: 'SNDK', until: '2016-05-12', as: 'SNDK.2016' },
  { symbol: 'STI', until: '2019-12-09', as: 'STI.2019' },
  { symbol: 'TE', until: '2016-07-01', as: 'TE.2016' },
];

/**
 * Tickers a member's period has although the company traded under another one, which is where the
 * price feed keeps its days (N880): the file gives Yahoo and Wyndham Worldwide tickers they got only
 * on leaving the index. Fortune Brands left it as FBHS two sessions after becoming FBIN.
 */
export const PRICED_UNDER: Readonly<Record<string, string>> = {
  AABA: 'YHOO',
  FBHS: 'FBIN',
  WYND: 'TNL',
};

/**
 * The symbol a period's company is priced under now, following renames from the period's own
 * symbol; a former company whose ticker is another's now has its own symbol.
 */
export function currentSymbolFor(period: MembershipPeriod): string {
  let symbol = period.symbol;
  let since = period.from;
  for (;;) {
    const reused = REUSED_SYMBOLS.find(
      (r) => r.symbol === symbol && period.to !== null && period.to <= r.until,
    );
    if (reused) return reused.as;
    // A period that starts on the rename day is the ticker's new holder (IR from 2020-03-03).
    const next = SYMBOL_RENAMES.find((r) => r.from === symbol && r.on > since);
    if (!next) return PRICED_UNDER[symbol] ?? symbol;
    symbol = next.to;
    since = next.on;
  }
}
export { SP500_HISTORY_SOURCE } from './groups/sp500-history';
export { NDX_HISTORY_SOURCE } from './groups/ndx-history';

/**
 * N1001 (ADR 0262): where a point-in-time group's members come from, for a run to record: the
 * imported file (its source, SHA-256 and days), the day the hand-kept changes after it were
 * last checked, and how many of those hand-kept changes fall in the run's days.
 */
export interface MembershipSource {
  source: string;
  sha256: string;
  historyFrom: string;
  historyThrough: string;
  changesChecked: string;
  /** Hand-kept changes (after the import) dated inside the run's days. */
  handKeptChanges: number;
}

export function membershipSource(
  group: PointInTimeGroupId,
  from: string,
  to: string,
): MembershipSource {
  const sp = group === 'sp500';
  const changes = sp ? SP500_CHANGES_AFTER_IMPORT : NDX_CHANGES_AFTER_IMPORT;
  const through = sp ? SP500_HISTORY_THROUGH : NDX_HISTORY_THROUGH;
  return {
    source: sp ? SP500_HISTORY_SOURCE_NAME : NDX_HISTORY_SOURCE_NAME,
    sha256: sp ? SP500_HISTORY_SHA256 : NDX_HISTORY_SHA256,
    historyFrom: sp ? SP500_HISTORY_FROM : NDX_HISTORY_FROM,
    historyThrough: through,
    changesChecked: sp ? SP500_CHANGES_CHECKED : NDX_CHANGES_CHECKED,
    handKeptChanges: changes.filter((c) => c.on > through && c.on >= from && c.on <= to).length,
  };
}

/**
 * N1001: with historical members only, a run's days must lie inside what the group's history
 * describes, warm-up included; otherwise it fails rather than falling back to today's list.
 */
export function historicalOnlyProblem(group: string, from: string, to: string): string | undefined {
  if (!isPointInTimeGroup(group))
    return `Historical members only: ${stockGroup(group as StockGroupId).label} has no member history in the app, only today's list`;
  const first = group === 'sp500' ? SP500_HISTORY_FROM : NDX_HISTORY_FROM;
  const last = POINT_IN_TIME_THROUGH[group];
  const label = stockGroup(group).label;
  if (from < first || to > last)
    return `Historical members only: the ${label} member history covers ${first} to ${last}, and this run reads ${from} to ${to}`;
  return undefined;
}

/**
 * N1001: the symbols that were members of a point-in-time group on some day of `from`..`to`,
 * under their own symbol and the one they are priced under now, upper case.
 */
export function membersDuring(group: PointInTimeGroupId, from: string, to: string): Set<string> {
  const periods = group === 'sp500' ? SP500_PERIODS : NDX_PERIODS;
  const out = new Set<string>();
  for (const p of periods) {
    if (!spanOverlaps(p, from, to)) continue;
    out.add(p.symbol.toUpperCase());
    out.add(currentSymbolFor(p).toUpperCase());
  }
  return out;
}
