import type { ScreenNumberColumn, ScreenRow } from '@tm/domain';
import { COLUMN_BY_KEY, formatCell, isSigned } from './screener';

/**
 * Price charts › Prices in the compact layout of Performance's headline
 * figures (N464 amended, Yong 2026-12-01): a strip of four headline figures,
 * then short label/value lists, with related figures on one line (a value
 * and its grey detail) instead of one line per screener column. Every
 * screener column appears exactly once.
 */

type Key = ScreenNumberColumn;

interface Detail {
  key: Key;
  /** Wraps the formatted value, e.g. "Opening gap +0.4%". */
  text: (formatted: string) => string;
}

export interface PriceFigureSpec {
  label: string;
  /** Shown together, joined by " / ". */
  values: Key[];
  details?: Detail[];
}

export interface PriceGroupSpec {
  title: string;
  figures: PriceFigureSpec[];
}

export const PRICE_HEADLINE: PriceFigureSpec[] = [
  {
    label: 'Last price',
    values: ['last'],
    details: [{ key: 'prevClose', text: (s) => `Yesterday’s close ${s}` }],
  },
  {
    label: 'Today’s change',
    values: ['change', 'changePct'],
    details: [{ key: 'gapPct', text: (s) => `Opening gap ${s}` }],
  },
  {
    label: '50-day change',
    values: ['change50dPct'],
    details: [{ key: 'change5dPct', text: (s) => `5-day ${s}` }],
  },
  {
    label: '200-day change',
    values: ['change200dPct'],
    details: [{ key: 'change1mPct', text: (s) => `1-month ${s}` }],
  },
];

export const PRICE_GROUPS: PriceGroupSpec[] = [
  {
    title: 'Today',
    figures: [
      { label: 'Open', values: ['open'] },
      {
        label: 'High / low',
        values: ['high', 'low'],
        details: [{ key: 'rangePct', text: (s) => `range ${s}` }],
      },
      {
        label: 'Volume',
        values: ['volume'],
        details: [{ key: 'relVolume', text: (s) => `${s} average` }],
      },
      { label: '$ volume', values: ['dollarVolume'] },
      { label: 'Avg volume (20 days)', values: ['avgVolume20'] },
      { label: 'Yesterday’s change', values: ['prevChangePct'] },
    ],
  },
  {
    title: 'Month and year',
    figures: [
      {
        label: '1-month high / low',
        values: ['high1m', 'low1m'],
      },
      { label: 'From 1-month high / low', values: ['fromHigh1mPct', 'fromLow1mPct'] },
      {
        label: '52-week low',
        values: ['low52w'],
        details: [
          { key: 'fromLow52wPct', text: (s) => `${s} above` },
          { key: 'lowAge', text: (s) => `${s} ago` },
        ],
      },
      {
        label: '52-week high',
        values: ['high52w'],
        details: [
          { key: 'fromHigh52wPct', text: (s) => `${s} from it` },
          { key: 'highAge', text: (s) => `${s} ago` },
        ],
      },
    ],
  },
  {
    title: 'Company',
    figures: [
      { label: 'Market cap', values: ['marketCap'] },
      { label: 'P/E', values: ['pe'] },
      { label: 'Dividend yield', values: ['dividendYieldPct'] },
      { label: 'Price-to-book / EV/EBITDA', values: ['priceToBook', 'evEbitda'] },
      {
        label: 'Revenue',
        values: ['revenue'],
        details: [{ key: 'revenueGrowthPct', text: (s) => `${s} a year` }],
      },
      {
        label: 'Net income',
        values: ['netIncome'],
        details: [{ key: 'netMarginPct', text: (s) => `${s} margin` }],
      },
      { label: 'EPS (diluted)', values: ['eps'] },
    ],
  },
  {
    title: 'Options',
    figures: [
      {
        label: 'IV30',
        values: ['iv30Pct'],
        details: [{ key: 'ivRank', text: (s) => `IV rank ${s.replace('×', '')}` }],
      },
      { label: 'Expected move 1 week', values: ['expectedMove1wPct'] },
      { label: 'IV / realised vol', values: ['ivRvRatio'] },
      { label: 'Skew (vol pts)', values: ['skewPts'] },
      { label: 'Term structure / put/call OI', values: ['termStructure', 'putCallOi'] },
    ],
  },
];

/** One figure ready to show: its parts (for sign colours), its grey detail and its hint. */
export interface ShownFigure {
  label: string;
  hint: string;
  parts: { text: string; value: number | null; signed: boolean }[];
  detail: string;
  /** Whether any of its values is known. */
  known: boolean;
}

export function showFigure(spec: PriceFigureSpec, row: ScreenRow | undefined): ShownFigure {
  const value = (k: Key) => row?.[k] ?? null;
  const format = (k: Key) => formatCell(value(k), COLUMN_BY_KEY.get(k)?.format ?? 'ratio');
  const parts = spec.values.map((k) => ({
    text: format(k),
    value: value(k),
    signed: isSigned(k) || k === 'fromHigh52wPct' || k === 'fromLow1mPct' || k === 'fromHigh1mPct',
  }));
  const detail = (spec.details ?? [])
    .filter((d) => value(d.key) !== null)
    .map((d) => d.text(format(d.key)))
    .join(' · ');
  const hint = [...spec.values, ...(spec.details ?? []).map((d) => d.key)]
    .map((k) => {
      const c = COLUMN_BY_KEY.get(k);
      return c ? `${c.label}: ${c.hint}` : '';
    })
    .filter(Boolean)
    .join('\n');
  return {
    label: spec.label,
    hint,
    parts,
    detail,
    known: parts.some((p) => p.value !== null),
  };
}

/** Every screener column the layout shows, values and details alike. */
export function layoutKeys(): Key[] {
  return [...PRICE_HEADLINE, ...PRICE_GROUPS.flatMap((g) => g.figures)].flatMap((f) => [
    ...f.values,
    ...(f.details ?? []).map((d) => d.key),
  ]);
}
