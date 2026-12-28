'use client';

import type { InstrumentOptionDto } from '@tm/contracts';
import {
  ALPACA_OPTIONS_DISPLAY_TERMS,
  CHAIN_STRIKE_WINDOWS,
  chainLayoutRows,
  chainSideFigures,
  chainStrikeWindow,
  defaultChainStrikeWindow,
  expiryLabel,
  noOpenInterestNote,
  chainBidAskText,
  chainQuotesText,
  pricedAtText,
  type ChainLayout,
  type ChainSideChoice,
  type ChainSideFigures,
  type ChainStrikeWindow,
  type LiveChainExpiry,
  type LiveChainView,
  type OptionRight,
} from '@tm/domain';
import { Alert, Badge, cx } from '@tm/ui';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Fragment, useEffect, useMemo, useRef, useState, useTransition } from 'react';
import { updateChainLayout } from '@/app/(app)/research/options/actions';
import { useDisplayPrefs } from '@/components/display-prefs';
import { Segmented } from '@/components/segmented';
import { defaultChainExpiry, formatChainTime, formatCount } from '@/lib/options-text';
import { StockPicker } from './stock-picker';
import { useLiveChain } from './use-live-chain';

/**
 * Research › Option chain (option chain brief v0.2, N563, ADR 0155): the
 * two-sided broker format. Calls on the left reading outward from the strike,
 * puts mirrored on the right, a spot divider under the greatest strike at or
 * below the priced-at price, in-the-money cells shaded. Display only.
 *
 * The person's Chain layout (N722, ADR 0200) can mirror it: puts on the left,
 * calls on the right, strikes falling down the page. Only the drawing changes.
 */

export interface OptionChainInitial {
  instrumentId: string | null;
  expiry: string | null;
  /** undefined: the address did not say, so the price picks it (N618). */
  window: ChainStrikeWindow | undefined;
  /** null: the address did not say, so phones open on calls and wider screens on both. */
  side: ChainSideChoice | null;
}

/** The columns of one side, centre-out (§2): Open int first, Delta at the far edge. */
const CENTRE_OUT = [
  'oi',
  'volume',
  'distance',
  'quote',
  'theo',
  'iv',
  'breakeven',
  'gamma',
  'delta',
] as const;
type Column = (typeof CENTRE_OUT)[number];

const HEAD: Record<Column, string> = {
  oi: 'Open int',
  volume: 'Volume',
  distance: 'Distance',
  quote: 'Bid × Ask',
  theo: 'Theo price',
  iv: 'IV',
  breakeven: 'Breakeven',
  gamma: 'Gamma',
  delta: 'Delta',
};

/** The Calls and Puts titles (N724): two sizes up from the column heads, calls green, puts red. */
const SIDE_INK: Record<OptionRight, string> = { call: 'text-ok', put: 'text-danger' };

const money = (v: number | null) => (v === null ? '—' : v.toFixed(2));
const DASH = '—';

const WINDOW_LABELS: Record<string, string> = {
  usd12: '±$12',
  '6': '±6',
  '12': '±12',
  '24': '±24',
  all: 'All',
};
const windowKey = (w: ChainStrikeWindow) => (w === null ? 'all' : String(w));

export function OptionChainTool({
  instruments: initialInstruments,
  canSearchMarket,
  optionsFeed,
  layout: savedLayout,
  initial,
}: {
  instruments: InstrumentOptionDto[];
  canSearchMarket: boolean;
  /** The tenant's options feed, by name; null when there is none. */
  optionsFeed: string | null;
  /** The person's saved Chain layout (N722). */
  layout: ChainLayout;
  initial: OptionChainInitial;
}) {
  const prefs = useDisplayPrefs();
  const router = useRouter();
  const [instruments, setInstruments] = useState(initialInstruments);
  const [instrumentId, setInstrumentId] = useState(initial.instrumentId);
  const [expiry, setExpiry] = useState<string | null>(initial.expiry);
  // undefined until someone picks one: then the price decides (±$12 over $200, N618, N723).
  const [pickedWindow, setWindow] = useState<ChainStrikeWindow | undefined>(initial.window);
  const [side, setSide] = useState<ChainSideChoice>(initial.side ?? 'both');
  const [picking, setPicking] = useState(false);
  const [layout, setLayout] = useState<ChainLayout>(savedLayout);
  const [, startSaving] = useTransition();
  // Switch the table at once, then remember the choice on the person's profile.
  const pickLayout = (l: ChainLayout) => {
    setLayout(l);
    startSaving(async () => {
      await updateChainLayout(l);
    });
  };
  const pickerBox = useRef<HTMLDivElement>(null);

  // §5: on a phone the toggle is the mechanism; open on one side unless the address chose.
  useEffect(() => {
    if (initial.side === null && globalThis.matchMedia?.('(max-width: 639px)').matches)
      setSide('calls');
  }, [initial.side]);

  const selected = instruments.find((i) => i.id === instrumentId);
  const demo = selected?.venue === 'DEMO';
  const applies = !!selected && !demo && optionsFeed !== null;
  const { chain, view, error, loading, refresh } = useLiveChain(applies ? selected.symbol : null);

  const chosen: LiveChainExpiry | undefined = useMemo(() => {
    if (!view) return undefined;
    return (
      view.expiries.find((e) => e.expiry === expiry) ??
      view.expiries.find((e) => e.expiry === defaultChainExpiry(view))
    );
  }, [view, expiry]);

  const window: ChainStrikeWindow =
    pickedWindow !== undefined ? pickedWindow : defaultChainStrikeWindow(view?.underlyingPrice);

  // Keep the address in step so a view can be shared or reopened.
  useEffect(() => {
    const q = new URLSearchParams();
    if (instrumentId) q.set('instrument', instrumentId);
    if (chosen) q.set('expiry', chosen.expiry);
    else if (expiry) q.set('expiry', expiry);
    if (pickedWindow !== undefined) q.set('strikes', windowKey(pickedWindow));
    q.set('side', side);
    router.replace(`/research/options?${q.toString()}`, { scroll: false });
  }, [router, instrumentId, chosen, expiry, pickedWindow, side]);

  useEffect(() => {
    if (!picking) return;
    const onDown = (e: MouseEvent) => {
      if (pickerBox.current && !pickerBox.current.contains(e.target as Node)) setPicking(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [picking]);

  const pick = (id: string) => {
    setPicking(false);
    setInstrumentId(id);
    setExpiry(null);
  };

  const title = selected
    ? `${selected.displayName || selected.symbol} option chain`
    : 'Option chain';

  return (
    <div className="flex flex-col gap-3">
      <header className="flex flex-wrap items-center gap-2">
        <div ref={pickerBox} className="relative">
          <h2 className="text-lg font-semibold">
            <button
              type="button"
              className="flex items-center gap-1 text-left"
              aria-expanded={picking}
              aria-haspopup="dialog"
              onClick={() => setPicking((p) => !p)}
              title="Pick another stock or ETF"
            >
              {title}
              <span aria-hidden className="text-sm text-ink-muted">
                ▾
              </span>
            </button>
          </h2>
          {picking && (
            <div
              role="dialog"
              aria-label="Change stock"
              className="absolute left-0 top-full z-20 mt-1 w-80 max-w-[calc(100vw-2rem)] rounded-md border border-line bg-surface p-2 shadow-lg"
            >
              <StockPicker
                instruments={instruments.filter((i) => i.kind !== 'indicator_only')}
                selectedId={instrumentId}
                onSelect={pick}
                canSearchMarket={canSearchMarket}
                onAdded={(found) => {
                  setInstruments((cur) =>
                    cur.some((i) => i.id === found.id)
                      ? cur
                      : [...cur, found].sort((a, b) => a.symbol.localeCompare(b.symbol)),
                  );
                  pick(found.id);
                }}
              />
            </div>
          )}
        </div>
        {view && (
          <button
            type="button"
            className="ml-auto rounded-md border border-line px-2 py-0.5 text-xs hover:bg-surface-2 disabled:opacity-50"
            disabled={loading || chain?.status === 'pending'}
            onClick={refresh}
            title="A chain is kept for 15 minutes; after that this fetches a new one"
          >
            Refresh
          </button>
        )}
      </header>

      {!selected ? (
        <p className="text-sm text-ink-muted">Pick a US stock or ETF to see its option chain.</p>
      ) : demo ? (
        <p className="text-sm text-ink-muted">
          Demo instruments have no options. Pick a real US stock or ETF to see its option chain.
        </p>
      ) : optionsFeed === null ? (
        <p className="text-sm">
          Turn on the options feed to see option chains: Alpaca OPRA options (daily) is free and
          needs no key,{' '}
          <Link href="/settings/data-feeds" className="underline">
            add it under Settings › Data feeds
          </Link>
          .
        </p>
      ) : (
        <>
          <p role="status" aria-live="polite" className="text-sm text-ink-muted">
            {loading ? `Loading ${selected.symbol} option chain…` : ''}
          </p>
          {error && <Alert>{error}</Alert>}
          {view && (
            <p className="flex flex-wrap items-center gap-2 text-xs text-ink-muted">
              <Badge>{`Options from ${optionsFeed}`}</Badge>
              <span>
                Chain at {formatChainTime(view.chainTime, prefs)} ({chainQuotesText(view.feed)}),
                priced at {pricedAtText(view, prefs)}.
              </span>
            </p>
          )}
          {view && chosen && (
            <>
              <Controls
                view={view}
                expiry={chosen.expiry}
                onExpiry={setExpiry}
                window={window}
                onWindow={setWindow}
                side={side}
                onSide={setSide}
                layout={layout}
                onLayout={pickLayout}
              />
              <NoOpenInterestLine expiry={chosen} />
              <ChainTable view={view} expiry={chosen} window={window} side={side} layout={layout} />
              <footer className="flex flex-col gap-1 text-xs text-ink-muted">
                <p>
                  {chainBidAskText(view.feed)} Theo price is the app’s own Black–Scholes–Merton
                  price at its computed IV (risk-free {(view.riskFreeRate * 100).toFixed(2)}%,
                  dividend yield {(view.dividendYield * 100).toFixed(2)}%); on the out-of-the-money
                  side it equals the quote’s mid by construction, because the IV was solved from
                  that mid. Breakeven is strike + theo for calls and strike − theo for puts.
                  Distance is how far the strike is from the priced-at price.
                </p>
                <p>
                  A dash means no usable quote (no bid, or a spread wider than 40% of the mid) for
                  the quote and every figure worked out from it, or a figure the feed doesn’t give.
                  Open interest lags a session or two and is missing on about a quarter of
                  contracts. Volume is the day’s on the feed; its completeness is unconfirmed.
                  {chosen.daysToExpiry === 0 &&
                    ' This expiry is today: the app does not price 0-DTE contracts, so IV, delta, gamma, theo and breakeven show as dashes.'}
                </p>
                <p>{ALPACA_OPTIONS_DISPLAY_TERMS.attribution}.</p>
              </footer>
            </>
          )}
        </>
      )}
    </div>
  );
}

/** N930: a plain line above the table when no strike on the expiry has open interest. */
function NoOpenInterestLine({ expiry }: { expiry: LiveChainExpiry }) {
  const note = useMemo(() => noOpenInterestNote(expiry), [expiry]);
  if (!note) return null;
  return (
    <p data-testid="chain-no-open-interest" className="text-sm text-ink-muted">
      {note}
    </p>
  );
}

function Controls({
  view,
  expiry,
  onExpiry,
  window,
  onWindow,
  side,
  onSide,
  layout,
  onLayout,
}: {
  view: LiveChainView;
  expiry: string;
  onExpiry: (e: string) => void;
  window: ChainStrikeWindow;
  onWindow: (w: ChainStrikeWindow) => void;
  side: ChainSideChoice;
  onSide: (s: ChainSideChoice) => void;
  layout: ChainLayout;
  onLayout: (l: ChainLayout) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <label className="flex items-center gap-2 text-sm">
        <span className="text-xs font-medium text-ink-muted">Expiration</span>
        <select
          className="h-8 rounded-md border border-line bg-surface-2 px-2 text-sm"
          value={expiry}
          onChange={(e) => onExpiry(e.target.value)}
        >
          {view.expiries.map((e) => (
            <option key={e.expiry} value={e.expiry}>
              {expiryLabel(e.expiry)}, {e.expiry.slice(0, 4)} · {e.daysToExpiry} DTE
            </option>
          ))}
        </select>
      </label>
      <div className="flex items-center gap-2">
        <Segmented
          label="Strikes"
          value={windowKey(window)}
          options={CHAIN_STRIKE_WINDOWS.map((w) => ({
            value: windowKey(w),
            label: WINDOW_LABELS[windowKey(w)] ?? windowKey(w),
          }))}
          onChange={(v) =>
            onWindow(
              v === 'all' ? null : v === 'usd12' ? 'usd12' : (Number(v) as ChainStrikeWindow),
            )
          }
        />
      </div>
      <Segmented
        label="Show"
        value={side}
        options={[
          { value: 'calls', label: 'Calls' },
          { value: 'puts', label: 'Puts' },
          { value: 'both', label: 'Calls and puts' },
        ]}
        onChange={(v) => onSide(v as ChainSideChoice)}
      />
      <Segmented
        label="Chain layout"
        value={layout}
        options={[
          { value: 'standard', label: 'Standard' },
          { value: 'mirrored', label: 'Mirrored' },
        ]}
        onChange={(v) => onLayout(v as ChainLayout)}
      />
    </div>
  );
}

function cell(f: ChainSideFigures | null, c: Column, right: OptionRight) {
  if (!f) return DASH;
  switch (c) {
    case 'oi':
      return formatCount(f.openInterest);
    case 'volume':
      return (
        <span className="flex flex-col items-end leading-tight">
          <span>{formatCount(f.volume)}</span>
          <span className="text-[0.7rem] text-ink-muted" title="Volume ÷ open interest">
            {f.volOi === null ? DASH : f.volOi.toFixed(2)}
          </span>
        </span>
      );
    case 'distance':
      return money(f.distance);
    case 'quote':
      if (f.bid === null || f.ask === null) return DASH;
      return (
        <>
          {/* On a phone the bid sits over the ask, so one side fits the screen (§5). */}
          <span className="flex flex-col items-end leading-tight sm:hidden">
            <span>{money(f.bid)}</span>
            <span>{money(f.ask)}</span>
          </span>
          <span className="hidden sm:inline">{`${money(f.bid)} × ${money(f.ask)}`}</span>
        </>
      );
    case 'theo':
      return money(f.theo);
    case 'iv':
      return f.iv === null ? DASH : `${(f.iv * 100).toFixed(2)}%`;
    case 'breakeven':
      return money(f.breakeven);
    case 'gamma':
      return f.gamma === null ? DASH : f.gamma.toFixed(4);
    case 'delta':
      if (f.delta === null) return DASH;
      // Signed on puts (§2): a put's delta is negative, shown with a true minus sign.
      return right === 'put' ? `−${Math.abs(f.delta).toFixed(2)}` : f.delta.toFixed(2);
  }
}

/** One side of the table as drawn: which right it shows and its columns, left to right. */
interface Side {
  right: OptionRight;
  label: 'Calls' | 'Puts';
  key: 'c' | 'p';
  shown: boolean;
  cols: readonly Column[];
}

function ChainTable({
  view,
  expiry,
  window,
  side,
  layout,
}: {
  view: LiveChainView;
  expiry: LiveChainExpiry;
  window: ChainStrikeWindow;
  side: ChainSideChoice;
  layout: ChainLayout;
}) {
  const picked = chainStrikeWindow(expiry.strikes, view.underlyingPrice, window);
  const { atmStrike } = picked;
  // Mirrored (N722) turns the rows upside down; the divider stays between the same strikes.
  const { rows, dividerAfter } = chainLayoutRows(picked.rows, picked.dividerAfter, layout);
  const calls = side !== 'puts';
  const puts = side !== 'calls';
  const mirrored = layout === 'mirrored';
  // Each side reads outward from the strike, so the left side's columns run edge-to-centre.
  const leftCols = [...CENTRE_OUT].reverse();
  const rightCols = CENTRE_OUT;
  const left: Side = mirrored
    ? { right: 'put', label: 'Puts', key: 'p', shown: puts, cols: leftCols }
    : { right: 'call', label: 'Calls', key: 'c', shown: calls, cols: leftCols };
  const right: Side = mirrored
    ? { right: 'call', label: 'Calls', key: 'c', shown: calls, cols: rightCols }
    : { right: 'put', label: 'Puts', key: 'p', shown: puts, cols: rightCols };
  const width = (left.shown ? left.cols.length : 0) + 1 + (right.shown ? right.cols.length : 0);
  const divider = (
    <tr aria-hidden={false} data-testid="spot-divider">
      <td colSpan={width} className="py-1 text-center">
        <span className="inline-block rounded-full bg-accent px-3 py-0.5 text-xs font-semibold text-accent-ink tabular-nums">
          {view.symbol} {view.underlyingPrice.toFixed(2)} USD
        </span>
      </td>
    </tr>
  );
  // Tight on a phone (§5): headings may wrap, figures never do.
  const th =
    'px-1 py-1 text-right text-xs font-medium text-ink-muted sm:whitespace-nowrap sm:px-1.5';
  const td = 'whitespace-nowrap px-1 py-1 text-right text-xs sm:px-1.5 sm:text-[13px]';
  // In-the-money cells carry a light tint; the at-the-money row a stronger one.
  const shade = 'bg-accent/5';
  // The strike column stays in view while the table pans: at the right edge when it is the last
  // column (only the left side shown), at the left otherwise.
  const pin = !right.shown ? 'sticky right-0' : 'sticky left-0';
  return (
    <section aria-label={`${view.symbol} options expiring ${expiry.expiry}`}>
      <h3 className="mb-2 flex items-center gap-2 text-sm font-semibold">
        {expiryLabel(expiry.expiry)}
        <Badge>{`${expiry.daysToExpiry} DTE`}</Badge>
      </h3>
      {/* One side is wider than a phone (§5): the table pans inside this box with the strike pinned. */}
      <div
        // Focusable so the panning table can be scrolled from the keyboard.
        tabIndex={0}
        role="group"
        aria-label="Chain table"
        className="option-chain-box max-h-[70vh] overflow-auto rounded-md border border-line"
      >
        <table className="w-full border-collapse text-sm tabular-nums">
          <thead className="sticky top-0 z-10 bg-surface">
            <tr>
              {left.shown && (
                <th
                  colSpan={left.cols.length}
                  className={cx(
                    'px-2 py-1 text-center text-base font-semibold',
                    SIDE_INK[left.right],
                  )}
                >
                  {left.label}
                </th>
              )}
              <td className="px-2 py-1" />
              {right.shown && (
                <th
                  colSpan={right.cols.length}
                  className={cx(
                    'px-2 py-1 text-center text-base font-semibold',
                    SIDE_INK[right.right],
                  )}
                >
                  {right.label}
                </th>
              )}
            </tr>
            <tr className="border-b border-line">
              {left.shown &&
                left.cols.map((c) => (
                  <th key={`${left.key}-${c}`} scope="col" className={th}>
                    {HEAD[c]}
                  </th>
                ))}
              <th scope="col" className={cx(th, pin, 'bg-surface text-center')}>
                Strike
              </th>
              {right.shown &&
                right.cols.map((c) => (
                  <th key={`${right.key}-${c}`} scope="col" className={th}>
                    {HEAD[c]}
                  </th>
                ))}
            </tr>
          </thead>
          <tbody>
            {dividerAfter < 0 && divider}
            {rows.map((s, i) => {
              const figures = {
                call: chainSideFigures(view, expiry, s, 'call'),
                put: chainSideFigures(view, expiry, s, 'put'),
              };
              const atm = s.strike === atmStrike;
              const sideCells = (d: Side) =>
                d.cols.map((c) => {
                  const f = figures[d.right];
                  return (
                    <td
                      key={`${d.key}-${c}`}
                      className={cx(td, f?.itm && shade, atm && 'bg-accent/15')}
                      data-itm={f?.itm || undefined}
                    >
                      {cell(f, c, d.right)}
                    </td>
                  );
                });
              return (
                <Fragment key={s.strike}>
                  <tr
                    className={cx('border-b border-line/60', atm && 'font-medium')}
                    data-atm={atm || undefined}
                  >
                    {left.shown && sideCells(left)}
                    <th
                      scope="row"
                      className={cx(
                        td,
                        pin,
                        'bg-surface text-center font-semibold',
                        atm && 'bg-accent/15',
                      )}
                    >
                      {s.strike}
                      {atm && <span className="sr-only"> (at the money)</span>}
                    </th>
                    {right.shown && sideCells(right)}
                  </tr>
                  {i === dividerAfter && divider}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
