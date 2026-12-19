import type { FundamentalField, FundamentalObservation } from '@tm/domain';
import { isoToZonedWallTime, zonedWallTimeToIso } from '@tm/domain';
import { paddedCik, SecNotFoundError, type SecClient } from './client';
import type { SecCompanyFacts, SecFact, SecSubmissions } from './types';

/**
 * Point-in-time fundamentals from EDGAR company facts (Design v1.2 item 6,
 * ADR 0043). EDGAR's company facts list every value of every concept once
 * per filing that reported it, with that filing's accession number: the
 * value *as filed*. Replaying the filings in the order they were accepted,
 * and working out each metric input after each one, gives the values the
 * market could know at each moment. A restated figure arrives with the
 * filing that restated it, as a new observation; the original is kept.
 */

/** 10-K and 10-Q filings and their amendments; other forms carry no statements here. */
const STATEMENT_FORMS = new Set(['10-K', '10-K/A', '10-KT', '10-KT/A', '10-Q', '10-Q/A']);
const ANNUAL_FORMS = new Set(['10-K', '10-K/A', '10-KT', '10-KT/A']);

interface Concept {
  /** Tags in order of preference; within one filing the first tag with a value wins. */
  tags: readonly string[];
  unit: string;
  instant?: boolean;
  perShare?: boolean;
  taxonomy?: 'us-gaap' | 'dei';
}

const CONCEPTS = {
  revenue: {
    tags: [
      'Revenues',
      'RevenueFromContractWithCustomerExcludingAssessedTax',
      'RevenueFromContractWithCustomerIncludingAssessedTax',
      'SalesRevenueNet',
      'SalesRevenueGoodsNet',
      'RevenuesNetOfInterestExpense',
    ],
    unit: 'USD',
  },
  netIncome: { tags: ['NetIncomeLoss'], unit: 'USD' },
  /** Cash flow statement items, reported year to date: quarters come from the YTD chain. */
  operatingCashFlow: { tags: ['NetCashProvidedByUsedInOperatingActivities'], unit: 'USD' },
  capitalExpenditure: { tags: ['PaymentsToAcquirePropertyPlantAndEquipment'], unit: 'USD' },
  operatingIncome: { tags: ['OperatingIncomeLoss'], unit: 'USD' },
  depreciation: {
    tags: [
      'DepreciationDepletionAndAmortization',
      'DepreciationAndAmortization',
      'DepreciationAmortizationAndAccretionNet',
    ],
    unit: 'USD',
  },
  eps: {
    tags: ['EarningsPerShareDiluted', 'EarningsPerShareBasicAndDiluted'],
    unit: 'USD/shares',
    perShare: true,
  },
  dps: {
    tags: ['CommonStockDividendsPerShareDeclared', 'CommonStockDividendsPerShareCashPaid'],
    unit: 'USD/shares',
    perShare: true,
  },
  /** Cash dividends paid (cash flow statement): tells a non-payer from a payer that tags no DPS. */
  dividendsPaid: {
    tags: [
      'PaymentsOfDividendsCommonStock',
      'PaymentsOfDividends',
      'DividendsCommonStockCash',
      'DividendsCommonStock',
      'DividendsCash',
    ],
    unit: 'USD',
  },
  equity: { tags: ['StockholdersEquity'], unit: 'USD', instant: true },
  cash: {
    tags: [
      'CashAndCashEquivalentsAtCarryingValue',
      'CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents',
      'CashAndDueFromBanks',
    ],
    unit: 'USD',
    instant: true,
  },
  debtTotal: { tags: ['LongTermDebt'], unit: 'USD', instant: true },
  debtNoncurrent: {
    tags: ['LongTermDebtNoncurrent', 'LongTermDebtAndCapitalLeaseObligations'],
    unit: 'USD',
    instant: true,
  },
  debtCurrent: {
    tags: ['LongTermDebtCurrent', 'LongTermDebtAndCapitalLeaseObligationsCurrent', 'DebtCurrent'],
    unit: 'USD',
    instant: true,
  },
  shortBorrowings: { tags: ['ShortTermBorrowings'], unit: 'USD', instant: true },
  preferred: { tags: ['PreferredStockValue'], unit: 'USD', instant: true },
  minority: { tags: ['MinorityInterest'], unit: 'USD', instant: true },
  shares: {
    tags: ['EntityCommonStockSharesOutstanding'],
    unit: 'shares',
    instant: true,
    taxonomy: 'dei',
  },
  /** The balance sheet's share count, for filers whose cover page gives none (EL). */
  balanceSheetShares: { tags: ['CommonStockSharesOutstanding'], unit: 'shares', instant: true },
  /** The income statement's weighted-average share count for a period: diluted, else basic. */
  weightedShares: {
    tags: [
      'WeightedAverageNumberOfDilutedSharesOutstanding',
      'WeightedAverageNumberOfSharesOutstandingBasic',
    ],
    unit: 'shares',
  },
} as const satisfies Record<string, Concept>;
type ConceptName = keyof typeof CONCEPTS;

const DAY = 86_400_000;
const days = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / DAY;
const isQuarter = (d: number) => d >= 80 && d <= 100;
const isYear = (d: number) => d >= 350 && d <= 380;

// ---------------------------------------------------------------------------
// Acceptance times

/**
 * EDGAR accepts filings from 06:00 to 22:00 New York time (a filing accepted
 * after 17:30 takes the next business day's filing date).
 */
const EDGAR_OPENS = '06:00:00';
const EDGAR_CLOSES = '22:00:00';

/**
 * The instant EDGAR accepted a filing, from the submissions file's
 * `acceptanceDateTime` (ISO, UTC, e.g. "2026-07-30T20:30:28.000Z" for Apple's
 * 16:30 New York results 8-K). Undefined when it is missing or can't be
 * right: outside EDGAR's hours in New York, or on a New York day that
 * doesn't fit the filing date (the same day, or the day before when accepted
 * after 17:30). The caller then uses `filedDateAvailability`, which is never
 * earlier than the true time.
 */
export function parseAcceptance(raw: string | undefined, filingDate?: string): string | undefined {
  const m = raw && /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.\d+)?Z?$/.exec(raw);
  const [, date, time] = m || [];
  if (!date || !time) return undefined;
  const t = Date.parse(`${date}T${time}Z`);
  if (Number.isNaN(t)) return undefined;
  const wall = isoToZonedWallTime(new Date(t).toISOString(), 'America/New_York');
  if (!wall) return undefined;
  const day = wall.slice(0, 10);
  const clock = `${wall.slice(11, 16)}:${time.slice(6, 8)}`;
  if (clock < EDGAR_OPENS || clock > EDGAR_CLOSES) return undefined;
  if (filingDate && day !== filingDate && !(day < filingDate && clock >= '17:30:00'))
    return undefined;
  return new Date(t).toISOString();
}

/**
 * When each filing was accepted, by accession number, from the submissions
 * file (see `parseAcceptance`). Filings whose time is missing or can't be
 * right are left out, so they fall back to their filing date.
 */
export function acceptanceTimes(sub: SecSubmissions): Map<string, string> {
  const r = sub.filings.recent;
  const out = new Map<string, string>();
  const times = r.acceptanceDateTime ?? [];
  r.accessionNumber.forEach((accn, i) => {
    const at = parseAcceptance(times[i], r.filingDate?.[i]);
    if (at) out.set(accn, at);
  });
  return out;
}

/**
 * When a filing without a known acceptance time became visible: 17:30 New
 * York time on its filing date. EDGAR dates anything accepted after 17:30
 * to the next business day, so the true time is never later than this.
 */
export function filedDateAvailability(filed: string): string {
  const at = zonedWallTimeToIso(`${filed}T17:30:00`, 'America/New_York');
  return new Date(at ?? Date.parse(`${filed}T22:30:00Z`)).toISOString();
}

// ---------------------------------------------------------------------------
// Replaying filings

interface Known {
  start?: string | undefined;
  end: string;
  value: number;
  /** Index of the filing that last set it. */
  filing: number;
  /** The XBRL tag it was reported under, e.g. dividends declared or dividends paid. */
  tag?: string | undefined;
}

type TaggedFact = SecFact & { tag: string };

interface Filing {
  accn: string;
  form: string;
  availableFrom: string;
  facts: Map<ConceptName, TaggedFact[]>;
}

/** Facts per concept and filing; the first tag with a value in a filing wins for that filing. */
function collectFilings(facts: SecCompanyFacts, acceptance: ReadonlyMap<string, string>): Filing[] {
  const byAccn = new Map<string, Filing>();
  for (const [name, concept] of Object.entries(CONCEPTS) as [ConceptName, Concept][]) {
    const taxonomy = facts.facts[concept.taxonomy ?? 'us-gaap'] ?? {};
    const claimed = new Set<string>();
    for (const tag of concept.tags) {
      const list = taxonomy[tag]?.units[concept.unit] ?? [];
      const here = new Set<string>();
      for (const f of list) {
        // Only 10-K and 10-Q filings (and their cover pages) are replayed.
        if (!STATEMENT_FORMS.has(f.form)) continue;
        if (claimed.has(f.accn)) continue;
        here.add(f.accn);
        let filing = byAccn.get(f.accn);
        if (!filing) {
          filing = {
            accn: f.accn,
            form: f.form,
            availableFrom: acceptance.get(f.accn) ?? filedDateAvailability(f.filed),
            facts: new Map(),
          };
          byAccn.set(f.accn, filing);
        }
        const bucket = filing.facts.get(name) ?? [];
        bucket.push({ ...f, tag });
        filing.facts.set(name, bucket);
      }
      for (const a of here) claimed.add(a);
    }
  }
  return [...byAccn.values()].sort(
    (a, b) =>
      Date.parse(a.availableFrom) - Date.parse(b.availableFrom) || a.accn.localeCompare(b.accn),
  );
}

const key = (f: { start?: string | undefined; end: string }) => `${f.start ?? ''}|${f.end}`;

/** A ratio near a whole split (2, 3, 4, 1.5 …) or its inverse, if the change is one. */
function splitRatio(before: number, after: number): number | undefined {
  if (before === 0 || after === 0 || Math.sign(before) !== Math.sign(after)) return undefined;
  const r = before / after;
  const big = r >= 1 ? r : 1 / r;
  if (big < 1.4) return undefined;
  const candidates = [1.5, 2, 2.5, 3, 4, 5, 6, 7, 8, 10, 15, 20, 25, 30, 50, 100];
  const near = candidates.find((c) => Math.abs(big - c) / c < 0.04);
  if (!near) return undefined;
  return r >= 1 ? near : 1 / near;
}

/** Discrete quarters from 3-month facts and from year-to-date chains (6 − 3, 9 − 6, 12 − 9 months). */
function quartersOf(known: Iterable<Known>): Map<string, number> {
  const out = new Map<string, number>();
  const byStart = new Map<string, Known[]>();
  for (const k of known) {
    if (!k.start) continue;
    if (isQuarter(days(k.start, k.end))) out.set(k.end, k.value);
    const list = byStart.get(k.start) ?? [];
    list.push(k);
    byStart.set(k.start, list);
  }
  for (const list of byStart.values()) {
    list.sort((a, b) => a.end.localeCompare(b.end));
    for (let i = 1; i < list.length; i++) {
      const prev = list[i - 1] as Known;
      const cur = list[i] as Known;
      if (isQuarter(days(prev.end, cur.end)) && !out.has(cur.end)) {
        out.set(cur.end, cur.value - prev.value);
      }
    }
  }
  return out;
}

/**
 * Trailing twelve months at the latest period known: the fiscal year when
 * one just ended, else the sum of the last four quarters (each about three
 * months after the one before). Undefined when that can't be worked out.
 */
export function trailingTwelveMonths(
  known: Iterable<Known>,
  options: { fillOneQuarter?: boolean } = {},
): { value: number; periodEnd: string } | undefined {
  const all = [...known];
  const quarters = quartersOf(all);
  const years = all.filter((k) => k.start && isYear(days(k.start, k.end)));
  const ends = [...quarters.keys(), ...years.map((y) => y.end)].sort();
  const latest = ends.at(-1);
  if (!latest) return undefined;
  const year = years.find((y) => Math.abs(days(y.end, latest)) <= 3);
  if (year) return { value: year.value, periodEnd: latest };
  const qEnds = [...quarters.keys()].sort();
  let total = 0;
  let end = latest;
  const near = (target: string) => qEnds.find((e) => Math.abs(days(e, target)) <= 12);
  const back = (date: string) => new Date(Date.parse(date) - 91 * DAY).toISOString().slice(0, 10);
  let filled = false;
  for (let n = 0; n < 4; n++) {
    const target = end;
    const hit = near(target);
    if (hit !== undefined) {
      total += quarters.get(hit) as number;
      end = back(hit);
      continue;
    }
    // One missing quarter (usually a fiscal Q4 that only the untagged annual
    // report covers) takes the quarter before it: dividends hold steady
    // between raises. Only for dividends; earnings are never guessed.
    const before = options.fillOneQuarter && !filled && n > 0 ? near(back(target)) : undefined;
    if (before === undefined) return undefined;
    filled = true;
    total += quarters.get(before) as number;
    end = back(target);
  }
  return { value: total, periodEnd: latest };
}

/** Same dividend reported twice with slightly different dates (record vs payment date). */
const SAME_PAYMENT_DAYS = 25;
/** A year of payments: shorter than 365 so last year's payment on about the same date drops out. */
const PAYMENT_YEAR_DAYS = 350;

/**
 * Dividends per share over the last year from payments tagged by date only
 * (no period), as some semiannual payers file them: the payments in the
 * 350 days up to the latest one, under the latest one's tag, a repeat of the
 * same amount within 25 days counted once.
 */
export function paymentsTwelveMonths(
  known: Iterable<Known>,
): { value: number; periodEnd: string } | undefined {
  const dated = [...known].filter((k) => !k.start).sort((a, b) => a.end.localeCompare(b.end));
  const latest = dated.at(-1);
  if (!latest) return undefined;
  // One tag only: a declaration date and a payment date of the same dividend are not two dividends.
  const payments = dated.filter((k) => k.tag === latest.tag);
  const counted: Known[] = [];
  for (const p of payments) {
    if (days(p.end, latest.end) >= PAYMENT_YEAR_DAYS) continue;
    const prev = counted.at(-1);
    if (prev && prev.value === p.value && days(prev.end, p.end) <= SAME_PAYMENT_DAYS) {
      counted[counted.length - 1] = p;
      continue;
    }
    counted.push(p);
  }
  return { value: counted.reduce((a, k) => a + k.value, 0), periodEnd: latest.end };
}

function latestInstant(known: Iterable<Known>): Known | undefined {
  let best: Known | undefined;
  for (const k of known) if (!best || k.end > best.end) best = k;
  return best;
}

/**
 * Years of rising dividends, judged from each annual report's own figures
 * (this year's and last year's, on the same share basis, so a split can't
 * break the streak): counted back from the latest 10-K while each showed a
 * rise and the years follow each other.
 */
function dividendStreak(
  annual: { end: string; current: number; prior: number | undefined }[],
): number | undefined {
  const latest = annual.at(-1);
  if (!latest) return undefined;
  let streak = 0;
  for (let i = annual.length - 1; i >= 0; i--) {
    const a = annual[i] as (typeof annual)[number];
    if (a.prior === undefined || !(a.current > a.prior)) break;
    streak++;
    const before = annual[i - 1];
    if (!before || !isYear(days(before.end, a.end))) break;
  }
  return streak;
}

/** How long after a period's end the cover page share count may be dated to stand in for its EPS. */
const EPS_SHARES_DAYS = 120;

/** Days a dividend fact stays evidence of a payer, as `FUNDAMENTAL_MAX_AGE_DAYS`. */
const DIVIDEND_EVIDENCE_DAYS = 456;

/**
 * The period end at which a company is known to pay no dividend (Yong,
 * 2026-11-07: a non-payer's yield is 0%, not unknown): its filings report
 * earnings for that period, and neither dividends per share nor any cash
 * dividends paid for a period ending in the 15 months before it. A payer
 * that reports cash dividends but no per-share figure stays unknown.
 */
function paysNoDividend(known: ReadonlyMap<ConceptName, Map<string, Known>>): string | undefined {
  const earnings = [
    ...(known.get('eps')?.values() ?? []),
    ...(known.get('netIncome')?.values() ?? []),
  ];
  const latest = earnings.reduce<string | undefined>(
    (a, k) => (!a || k.end > a ? k.end : a),
    undefined,
  );
  if (!latest) return undefined;
  const recent = (k: Known) => days(k.end, latest) <= DIVIDEND_EVIDENCE_DAYS;
  const dps = [...(known.get('dps')?.values() ?? [])];
  const paid = [...(known.get('dividendsPaid')?.values() ?? [])];
  if (dps.some(recent) || paid.some((k) => recent(k) && k.value !== 0)) return undefined;
  return latest;
}

/**
 * A stock split this filing shows, as the ratio old per-share ÷ new (2 for a
 * 2-for-1). A per-share value restated by a whole ratio is a split only when
 * (a) it is the same tag as before: dividends declared and dividends paid for
 * the same quarter often differ by 2× or 3× and are not a restatement, and
 * (b) the cover page's share count moved the other way by about the same
 * ratio since the last count. Every restated value in the filing must agree.
 * Mistaking a declared/paid difference for a split rescaled earlier
 * dividends and gave yields above 100% (v1.2 review, 2026-11-07).
 */
function detectSplit(
  filing: Filing,
  index: number,
  known: ReadonlyMap<ConceptName, Map<string, Known>>,
): number | undefined {
  const ratios: number[] = [];
  for (const name of ['eps', 'dps'] as const) {
    const have = known.get(name);
    for (const f of filing.facts.get(name) ?? []) {
      const had = have?.get(key(f));
      if (!had || had.filing === index || had.tag !== f.tag || had.value === f.val) continue;
      const r = splitRatio(had.value, f.val);
      // A restated value that is not a whole ratio: an ordinary restatement, not a split.
      if (r === undefined) return undefined;
      ratios.push(r);
    }
  }
  const ratio = ratios[0];
  if (ratio === undefined || ratios.some((r) => r !== ratio)) return undefined;
  const before = latestInstant(known.get('shares')?.values() ?? []);
  const nowShares = (filing.facts.get('shares') ?? []).reduce<Map<string, number>>(
    (m, f) => m.set(f.end, (m.get(f.end) ?? 0) + f.val),
    new Map(),
  );
  const latestEnd = [...nowShares.keys()].sort().at(-1);
  const after = latestEnd ? nowShares.get(latestEnd) : undefined;
  if (!before || after === undefined || before.value <= 0) return undefined;
  const moved = after / before.value;
  return Math.abs(moved - ratio) / ratio < 0.15 ? ratio : undefined;
}

/**
 * Every point-in-time observation the company facts support, oldest first.
 * `acceptance` maps accession numbers to acceptance instants (see
 * `acceptanceTimes`); a filing missing from it uses its filing date.
 */
export function pointInTimeObservations(
  facts: SecCompanyFacts,
  acceptance: ReadonlyMap<string, string> = new Map(),
): FundamentalObservation[] {
  const filings = collectFilings(facts, acceptance);
  const known = new Map<ConceptName, Map<string, Known>>();
  const annualDividends: { end: string; current: number; prior: number | undefined }[] = [];
  const out: FundamentalObservation[] = [];
  const last = new Map<FundamentalField, { v: string; periodEnd: string }>();

  const emit = (filing: Filing, field: FundamentalField, value: number, periodEnd: string) => {
    if (!Number.isFinite(value)) return;
    const v = String(Number(value.toPrecision(12)));
    // Never step back to an older period: a later filing that still yields an
    // older figure (DIS's 2020 dividends) would otherwise replace a newer one.
    const prev = last.get(field);
    if (prev && (prev.periodEnd > periodEnd || (prev.periodEnd === periodEnd && prev.v === v))) {
      return;
    }
    last.set(field, { v, periodEnd });
    out.push({
      field,
      value: v,
      periodEnd,
      availableFrom: filing.availableFrom,
      accession: filing.accn,
      form: filing.form,
    });
  };

  filings.forEach((filing, index) => {
    const split = detectSplit(filing, index, known);
    if (split) {
      for (const name of ['eps', 'dps'] as const) {
        for (const k of known.get(name)?.values() ?? []) k.value /= split;
      }
    }

    for (const [name, list] of filing.facts) {
      const map = known.get(name) ?? new Map<string, Known>();
      if (name === 'shares') {
        // The cover page lists each share class; they add up per date.
        const sums = new Map<string, number>();
        for (const f of list) sums.set(f.end, (sums.get(f.end) ?? 0) + f.val);
        for (const [end, value] of sums) map.set(key({ end }), { end, value, filing: index });
      } else {
        for (const f of list) {
          const isInstant = (CONCEPTS[name] as Concept).instant === true;
          // Dividends per share may come as dated payments without a period (DIS).
          const datedPayment = name === 'dps' && f.start === undefined;
          if (isInstant ? f.start !== undefined : f.start === undefined && !datedPayment) continue;
          // A period known under a preferred tag (dividends declared) keeps it over a
          // later filing's fallback tag (dividends paid), which measures something else.
          const had = map.get(key(f));
          const tags: readonly string[] = (CONCEPTS[name] as Concept).tags;
          if (had?.tag && tags.indexOf(had.tag) < tags.indexOf(f.tag)) continue;
          map.set(key(f), { start: f.start, end: f.end, value: f.val, filing: index, tag: f.tag });
        }
      }
      known.set(name, map);
    }

    const ttm = (name: ConceptName) => {
      const m = known.get(name);
      return m ? trailingTwelveMonths(m.values()) : undefined;
    };
    const instant = (name: ConceptName) => {
      const m = known.get(name);
      return m ? latestInstant(m.values()) : undefined;
    };

    for (const [field, name] of [
      ['revenue_ttm', 'revenue'],
      ['net_income_ttm', 'netIncome'],
      ['ocf_ttm', 'operatingCashFlow'],
      ['capex_ttm', 'capitalExpenditure'],
    ] as const) {
      const t = ttm(name);
      if (t) emit(filing, field, t.value, t.periodEnd);
    }
    // Shares: the cover page's count, or the balance sheet's when the cover
    // page has none from the last four months before it.
    const cover = instant('shares');
    const sheet = instant('balanceSheetShares');
    const shares =
      sheet && (!cover || days(cover.end, sheet.end) > EPS_SHARES_DAYS) ? sheet : cover;
    const eps = ttm('eps');
    const ni = ttm('netIncome');
    if (
      ni &&
      shares &&
      shares.value > 0 &&
      (!eps || ni.periodEnd > eps.periodEnd) &&
      days(ni.periodEnd, shares.end) >= 0 &&
      days(ni.periodEnd, shares.end) <= EPS_SHARES_DAYS
    ) {
      // Quarters whose EPS isn't tagged (GD's 10-Qs): net income over the
      // cover page's share count, until a filing tags the period's EPS.
      emit(filing, 'eps_ttm', ni.value / shares.value, ni.periodEnd);
    } else if (eps) {
      emit(filing, 'eps_ttm', eps.value, eps.periodEnd);
    }
    const dpsKnown = [...(known.get('dps')?.values() ?? [])];
    const byPeriod = trailingTwelveMonths(dpsKnown, { fillOneQuarter: true });
    const byPayment = paymentsTwelveMonths(dpsKnown);
    const dps =
      byPeriod && byPayment
        ? byPayment.periodEnd > byPeriod.periodEnd
          ? byPayment
          : byPeriod
        : (byPeriod ?? byPayment);
    if (dps) emit(filing, 'dps_ttm', dps.value, dps.periodEnd);
    const none = paysNoDividend(known);
    if (none) emit(filing, 'dps_ttm', 0, none);
    const oi = ttm('operatingIncome');
    const da = ttm('depreciation');
    if (oi && da && oi.periodEnd === da.periodEnd) {
      emit(filing, 'ebitda_ttm', oi.value + da.value, oi.periodEnd);
    }
    if (shares) emit(filing, 'shares', shares.value, shares.end);
    // The weighted-average count of the newest period this filing reports, the shortest
    // such period (the quarter, not the year to date): the nearest thing to a count on
    // a date for a company whose cover page lists each share class apart.
    const weighted = (filing.facts.get('weightedShares') ?? [])
      .filter((f) => f.start !== undefined && f.val > 0)
      .sort(
        (a, b) =>
          b.end.localeCompare(a.end) ||
          days(a.start as string, a.end) - days(b.start as string, b.end),
      )[0];
    if (weighted) emit(filing, 'weighted_shares', weighted.val, weighted.end);
    for (const [field, name] of [
      ['equity', 'equity'],
      ['cash', 'cash'],
      ['preferred', 'preferred'],
      ['minority_interest', 'minority'],
    ] as const) {
      const k = instant(name);
      if (k) emit(filing, field, k.value, k.end);
    }
    // Debt: long-term debt with its current portion (or the two parts), plus short-term borrowings.
    const total = instant('debtTotal');
    const nonCurrent = instant('debtNoncurrent');
    const current = instant('debtCurrent');
    const shortTerm = instant('shortBorrowings');
    const parts = total
      ? [total]
      : [nonCurrent, current].filter((k): k is Known => k !== undefined);
    const latestEnd = [...parts, ...(shortTerm ? [shortTerm] : [])]
      .map((k) => k.end)
      .sort()
      .at(-1);
    if (latestEnd) {
      const sameDate = (k: Known | undefined) => (k && k.end === latestEnd ? k.value : 0);
      const debt = parts.reduce((a, k) => a + sameDate(k), 0) + sameDate(shortTerm);
      emit(filing, 'debt', debt, latestEnd);
    }

    // Each annual report's own dividend figures: this fiscal year against the one before.
    if (ANNUAL_FORMS.has(filing.form)) {
      const own = (filing.facts.get('dps') ?? []).filter(
        (f) => f.start && isYear(days(f.start, f.end)),
      );
      const cur = own.reduce<SecFact | undefined>(
        (a, f) => (!a || f.end > a.end ? f : a),
        undefined,
      );
      if (cur) {
        const prior = own.find((f) => isYear(days(f.end, cur.end)));
        const entry = { end: cur.end, current: cur.val, prior: prior?.val };
        const at = annualDividends.findIndex((a) => a.end === cur.end);
        if (at >= 0) annualDividends[at] = entry;
        else annualDividends.push(entry);
        annualDividends.sort((a, b) => a.end.localeCompare(b.end));
        const streak = dividendStreak(annualDividends);
        if (streak !== undefined) emit(filing, 'dividend_streak', streak, cur.end);
      }
    }
  });
  return out;
}

/**
 * A company's point-in-time observations from EDGAR: two requests, the
 * submissions (for acceptance times) and the company facts. Undefined when
 * EDGAR has no XBRL financials for it (a new listing, a foreign issuer).
 */
export async function fetchPointInTime(
  client: SecClient,
  cik: string | number,
): Promise<FundamentalObservation[] | undefined> {
  const padded = paddedCik(cik);
  let facts: SecCompanyFacts;
  try {
    facts = await client.data<SecCompanyFacts>(`/api/xbrl/companyfacts/CIK${padded}.json`);
  } catch (error) {
    if (error instanceof SecNotFoundError) return undefined;
    throw error;
  }
  const sub = await client.data<SecSubmissions>(`/submissions/CIK${padded}.json`);
  return pointInTimeObservations(facts, acceptanceTimes(sub));
}
