'use client';

import { cx } from '@tm/ui';
import { createContext, useContext, type ReactNode } from 'react';
import { tickerOf } from '@/lib/ticker';

/** Opens the ticker pop-up (N659); null outside the app shell, where tickers stay plain text. */
export const TickerPopupContext = createContext<((ticker: string) => void) | null>(null);

/**
 * A ticker anywhere in the app (N659, ADR 0180): pressing it opens a pop-up
 * with the company's profile, a price chart and its news, over the page it
 * was pressed on; closing the pop-up leaves that page as it was. An option
 * contract opens its underlying. Demo symbols and text that is not a ticker
 * stay plain text.
 */
export function Ticker({
  symbol,
  children,
  className,
}: {
  /** The symbol as stored: a ticker or an option contract. */
  symbol: string;
  /** What to show; the symbol itself when left out. */
  children?: ReactNode;
  className?: string | undefined;
}) {
  const open = useContext(TickerPopupContext);
  const ticker = tickerOf(symbol);
  const shown = children ?? symbol;
  if (!open || !ticker) return <span className={className}>{shown}</span>;
  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
  return (
    <button
      type="button"
      data-ticker={ticker}
      title={`${ticker}: profile, chart and news`}
      // The row under it may open on a click or a double-click: this press is the ticker's.
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        open(ticker);
      }}
      onDoubleClick={stop}
      onKeyDown={stop}
      onPointerDown={stop}
      className={cx(
        'inline cursor-pointer rounded-sm p-0 text-left font-[inherit] text-inherit underline decoration-dotted decoration-1 underline-offset-2 hover:text-accent hover:decoration-solid focus-visible:outline-2 focus-visible:outline-accent phone:[overflow-wrap:anywhere]',
        className,
      )}
    >
      {shown}
    </button>
  );
}

/** Several tickers, comma separated, each its own `<Ticker>`. */
export function TickerList({ symbols }: { symbols: readonly string[] }) {
  return (
    <>
      {symbols.map((s, i) => (
        <span key={`${s}:${i}`}>
          {i > 0 && ', '}
          <Ticker symbol={s} />
        </span>
      ))}
    </>
  );
}
