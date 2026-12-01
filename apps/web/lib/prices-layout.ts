import type { ScreenNumberColumn, ScreenRow } from '@tm/domain';
import { COLUMN_BY_KEY, formatCell, isSigned } from './screener';

/**
 * Price charts › Prices (N464 amended, Yong 2026-12-01): blocks of figure
 * tiles, in the style of Performance's headline strip, grouped by meaning so
 * the section fills its width: today's trading on the left, price changes
 * and the highs and lows beside it, company and options figures below. A
 * tile shows a value (or two joined by " / ") and grey detail. Every
 * screener column appears exactly once.
 */

type Key = ScreenNumberColumn;

interface Detail {
  key: Key;
  /** Wraps the formatted value, e.g. "Yesterday’s close $86.17". */
  text: (formatted: string) => string;
}

export interface PriceFigureSpec {
  label: string;
  /** Shown together, joined by " / ". */
  values: Key[];
  details?: Detail[];
}

export interface PriceBlockSpec {
  title: string;
  /** Left (today's trading), right (changes, highs and lows) or the row below. */
  place: 'left' | 'right' | 'below';
  figures: PriceFigureSpec[];
}

export const PRICE_BLOCKS: PriceBlockSpec[] = [
  {
    title: 'Today',
    place: 'left',
    figures: [
      {
        label: 'Last price',
        values: ['last'],
        details: [{ key: 'prevClose', text: (s) => `Yesterday’s close ${s}` }],
      },
      {
        label: 'Today’s change',
        values: ['changePct'],
        details: [{ key: 'change', text: (s) => (s.startsWith('−') ? s : `+${s}`) }],
      },
      {
        label: 'Open',
        values: ['open'],
        details: [{ key: 'gapPct', text: (s) => `Opening gap ${s}` }],
      },
      {
        label: 'High',
        values: ['high'],
        details: [{ key: 'rangePct', text: (s) => `Range ${s}` }],
      },
      { label: 'Low', values: ['low'] },
      {
        label: 'Volume',
        values: ['volume'],
        details: [{ key: 'relVolume', text: (s) => `${s} average` }],
      },
      { label: '$ volume', values: ['dollarVolume'] },
      { label: 'Avg volume (20 days)', values: ['avgVolume20'] },
    ],
  },
  {
    title: 'Price changes',
    place: 'right',
    figures: [
      { label: 'Yesterday', values: ['prevChangePct'] },
      { label: '5-day', values: ['change5dPct'] },
      { label: '1-month', values: ['change1mPct'] },
      { label: '50-day', values: ['change50dPct'] },
      { label: '200-day', values: ['change200dPct'] },
    ],
  },
  {
    title: 'Highs and lows',
    place: 'right',
    figures: [
      {
        label: '1-month high',
        values: ['high1m'],
        details: [{ key: 'fromHigh1mPct', text: (s) => `${s} from it` }],
      },
      {
        label: '1-month low',
        values: ['low1m'],
        details: [{ key: 'fromLow1mPct', text: (s) => `${s} above` }],
      },
      {
        label: '52-week high',
        values: ['high52w'],
        details: [
          { key: 'fromHigh52wPct', text: (s) => `${s} from it` },
          { key: 'highAge', text: (s) => `${s} ago` },
        ],
      },
      {
        label: '52-week low',
        values: ['low52w'],
        details: [
          { key: 'fromLow52wPct', text: (s) => `${s} above` },
          { key: 'lowAge', text: (s) => `${s} ago` },
        ],
      },
    ],
  },
  {
    title: 'Company',
    place: 'below',
    figures: [
      { label: 'Market cap', values: ['marketCap'] },
      { label: 'P/E', values: ['pe'] },
      { label: 'Dividend yield', values: ['dividendYieldPct'] },
      { label: 'Price-to-book', values: ['priceToBook'] },
      { label: 'EV/EBITDA', values: ['evEbitda'] },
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
    place: 'below',
    figures: [
      {
        label: 'IV30',
        values: ['iv30Pct'],
        details: [{ key: 'ivRank', text: (s) => `IV rank ${s.replace('×', '')}` }],
      },
      { label: 'Expected move 1 week', values: ['expectedMove1wPct'] },
      { label: 'IV / realised vol', values: ['ivRvRatio'] },
      { label: 'Skew (vol pts)', values: ['skewPts'] },
      { label: 'Term structure', values: ['termStructure'] },
      { label: 'Put/call OI', values: ['putCallOi'] },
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
    signed: isSigned(k),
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
  return PRICE_BLOCKS.flatMap((b) => b.figures).flatMap((f) => [
    ...f.values,
    ...(f.details ?? []).map((d) => d.key),
  ]);
}
