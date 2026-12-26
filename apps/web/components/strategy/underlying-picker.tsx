'use client';

import type { InstrumentOptionDto } from '@tm/contracts';
import { isIndicatorOnlyClass } from '@tm/domain';
import { cx } from '@tm/ui';
import { useId, useMemo, useRef, useState } from 'react';
import { CandidateList } from './candidate-list';
import { useInstrumentLookup } from './use-instrument-lookup';

/** One choice the picker lists: an underlying already in the options recording. */
export interface UnderlyingChoice {
  id: string;
  symbol: string;
  displayName?: string | null | undefined;
}

/** At most this many matches are listed; typing narrows the rest. */
const MAX_SHOWN = 60;

/**
 * The listed underlyings that match what was typed (N885): ticker starts
 * first, then ticker contains, then company name contains. Empty text lists
 * them all in order.
 */
export function matchUnderlyings<T extends UnderlyingChoice>(
  choices: readonly T[],
  text: string,
): T[] {
  const q = text.trim().toUpperCase();
  if (!q) return [...choices];
  const starts: T[] = [];
  const contains: T[] = [];
  const named: T[] = [];
  for (const c of choices) {
    const s = c.symbol.toUpperCase();
    if (s.startsWith(q)) starts.push(c);
    else if (s.includes(q)) contains.push(c);
    else if (c.displayName?.toUpperCase().includes(q)) named.push(c);
  }
  // The exact ticker leads, then shorter tickers before longer ones.
  starts.sort((a, b) => a.symbol.length - b.symbol.length || a.symbol.localeCompare(b.symbol));
  return [...starts, ...contains, ...named];
}

/**
 * Type-to-pick for an options strategy's underlying (N885, Yong 2026-12-26):
 * typing narrows the underlyings in the options recording, and any other US
 * stock or ETF can be looked up right here (as N193 does for legs). Saving a
 * strategy that trades a new symbol adds it to the options recording (the
 * auto-add rule, options data brief v2 §2).
 */
export function UnderlyingPicker({
  id,
  label = 'Underlying',
  choices,
  value,
  valueSymbol,
  onPick,
  error,
  hint,
  disabled = false,
  compact = false,
}: {
  id: string;
  label?: string;
  choices: readonly UnderlyingChoice[];
  /** The picked instrument id. */
  value: string;
  /** Its symbol when it is not (yet) among the choices, e.g. just looked up. */
  valueSymbol?: string | undefined;
  onPick: (choice: UnderlyingChoice, looked?: InstrumentOptionDto) => void;
  error?: string | undefined;
  hint?: string | undefined;
  disabled?: boolean;
  /** The editor's dense rows; otherwise the dialog's field size. */
  compact?: boolean;
}) {
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const picked = choices.find((c) => c.id === value);
  const pickedSymbol = picked?.symbol ?? valueSymbol ?? '';
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [active, setActive] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);

  const matches = useMemo(() => matchUnderlyings(choices, text), [choices, text]);
  const shown = matches.slice(0, MAX_SHOWN);
  const q = text.trim().toUpperCase();
  const exact = choices.some((c) => c.symbol.toUpperCase() === q);
  // The last row: look up a symbol the recording doesn't list yet.
  const offerLookup = q.length > 0 && !exact;
  const rows = shown.length + (offerLookup ? 1 : 0);

  const {
    lookup,
    error: lookupError,
    find,
    reset,
    pending,
  } = useInstrumentLookup((found: InstrumentOptionDto) => {
    if (isIndicatorOnlyClass(found.assetClass)) {
      setNotice(`${found.symbol} is an index: it can't be traded here. Pick a stock or ETF.`);
      return;
    }
    choose({ id: found.id, symbol: found.symbol, displayName: found.displayName }, found);
  });

  function choose(choice: UnderlyingChoice, looked?: InstrumentOptionDto) {
    setNotice(null);
    setText('');
    setOpen(false);
    reset();
    onPick(choice, looked);
  }

  function lookUp(raw: string) {
    const symbol = raw.trim();
    if (!symbol) return;
    setNotice(null);
    void find(symbol);
  }

  function pickRow(i: number) {
    const row = shown[i];
    if (row) choose(row);
    else if (offerLookup) lookUp(text);
  }

  const message =
    notice ??
    lookupError ??
    (lookup?.status === 'not_found' || lookup?.status === 'failed' ? lookup.message : null);
  const describedBy = error
    ? `${id}-error`
    : message
      ? `${id}-notice`
      : hint
        ? `${id}-hint`
        : undefined;

  return (
    <div className="relative min-w-0">
      <label
        htmlFor={id}
        className={cx('block font-semibold text-ink-muted', compact ? 'text-xs' : 'text-sm')}
      >
        {label}
      </label>
      <input
        ref={input}
        id={id}
        type="text"
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={open && rows > 0 ? `${listId}-${active}` : undefined}
        aria-invalid={!!error}
        aria-describedby={describedBy}
        autoComplete="off"
        spellCheck={false}
        maxLength={60}
        disabled={disabled}
        placeholder={pickedSymbol ? pickedSymbol : 'Type a symbol, e.g. SPY'}
        value={open ? text : pickedSymbol}
        onFocus={() => {
          setOpen(true);
          setText('');
          setActive(0);
        }}
        onBlur={() => {
          // Let a click on a row land before the list closes.
          setTimeout(() => setOpen(false), 150);
        }}
        onClick={() => {
          if (!open) {
            setOpen(true);
            setText('');
            setActive(0);
          }
        }}
        onChange={(e) => {
          // Typing straight after a pick starts afresh, not after the picked symbol.
          const typed = e.target.value;
          setText(
            !open && pickedSymbol && typed.startsWith(pickedSymbol)
              ? typed.slice(pickedSymbol.length)
              : typed,
          );
          setActive(0);
          setOpen(true);
          setNotice(null);
          reset();
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setOpen(true);
            setActive((a) => Math.min(a + 1, Math.max(rows - 1, 0)));
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setActive((a) => Math.max(a - 1, 0));
          } else if (e.key === 'Enter') {
            e.preventDefault();
            if (!open || rows === 0) return;
            // Enter on what was typed takes the exact ticker when listed.
            const exactAt = shown.findIndex((c) => c.symbol.toUpperCase() === q);
            pickRow(active === 0 && exactAt >= 0 ? exactAt : active);
          } else if (e.key === 'Escape') {
            if (open) {
              e.preventDefault();
              e.stopPropagation();
              setOpen(false);
              setText('');
            }
          }
        }}
        className={cx(
          'mt-0.5 block w-full rounded-md border border-line bg-surface text-sm text-content placeholder:text-ink-muted aria-[invalid=true]:border-danger disabled:opacity-70',
          compact ? 'px-2 py-1' : 'mt-1 px-3 py-2',
        )}
      />
      {open && !disabled && (
        <ul
          id={listId}
          role="listbox"
          aria-label={`${label} choices`}
          className="absolute z-20 mt-1 max-h-64 w-full overflow-auto rounded-md border border-line bg-surface py-1 shadow-lg"
        >
          {shown.map((c, i) => (
            <li
              key={c.id}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={c.id === value}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pickRow(i)}
              onMouseEnter={() => setActive(i)}
              className={cx(
                'flex cursor-pointer items-baseline gap-2 px-3 py-1.5 text-sm',
                i === active && 'bg-surface-2',
              )}
            >
              <span className="w-4 shrink-0 text-ink-muted">{c.id === value ? '✓' : ''}</span>
              <span className="shrink-0 font-semibold text-ink">{c.symbol}</span>
              {c.displayName && (
                <span className="min-w-0 truncate text-ink-muted">{c.displayName}</span>
              )}
            </li>
          ))}
          {matches.length > shown.length && (
            <li className="px-3 py-1 text-xs text-ink-muted" aria-hidden>
              {matches.length - shown.length} more: keep typing to narrow
            </li>
          )}
          {offerLookup && (
            <li
              id={`${listId}-${shown.length}`}
              role="option"
              aria-selected={false}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pickRow(shown.length)}
              onMouseEnter={() => setActive(shown.length)}
              className={cx(
                'cursor-pointer px-3 py-1.5 text-sm text-ink',
                shown.length === active && 'bg-surface-2',
              )}
            >
              {pending ? `Looking up ${q}…` : `Look up “${text.trim()}” (any US stock or ETF)`}
            </li>
          )}
          {rows === 0 && <li className="px-3 py-1.5 text-sm text-ink-muted">Type a symbol</li>}
        </ul>
      )}
      <p role="status" aria-live="polite" className="sr-only">
        {pending ? `Looking up ${q}` : ''}
      </p>
      {hint && !error && !message && (
        <p id={`${id}-hint`} className="mt-1 text-xs text-ink-muted">
          {hint}
        </p>
      )}
      {message && (
        <p id={`${id}-notice`} className="mt-1 text-xs font-medium text-danger">
          {message}
        </p>
      )}
      {lookup?.status === 'not_found' && (
        <CandidateList
          candidates={lookup.candidates}
          disabled={pending}
          onPick={(symbol) => {
            input.current?.focus();
            setText(symbol);
            void find(symbol);
          }}
        />
      )}
      {error && (
        <p id={`${id}-error`} className="mt-0.5 text-xs font-medium text-danger">
          {error}
        </p>
      )}
    </div>
  );
}
