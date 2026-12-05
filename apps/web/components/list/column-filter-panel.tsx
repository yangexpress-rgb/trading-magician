'use client';

import { Button, cx } from '@tm/ui';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  BLANK,
  DATE_PRESETS,
  FEW_VALUES,
  type ColumnFilter,
  type DatePreset,
  type ListColumn,
  type ValueCount,
} from '@/lib/list-table';

const PANEL_WIDTH = 260;
/** Above this many values the list gets a search box (brief v0.2 §5). */
const SEARCH_FROM = 10;

const PRESET_TEXT: Record<DatePreset, string> = {
  '1D': 'Today',
  '1W': '1W',
  '1M': '1M',
  '3M': '3M',
  YTD: 'YTD',
};

/**
 * The filter-by-selection panel for one column (brief v0.2 §5): ticked
 * values (OR within the column) for text and status, an at least / at most
 * pair or ticked values for numbers (plus Gains and Losses on P/L), quick
 * ranges and From / To for dates. The values come from every row the list's
 * other filters keep, not one page. Apply sets the filter; Clear removes it.
 */
export function ColumnFilterPanel<R>({
  column,
  anchor,
  filter,
  values,
  loading = false,
  onApply,
  onClose,
}: {
  column: ListColumn<R>;
  anchor: HTMLElement | null;
  filter: ColumnFilter | undefined;
  values: ValueCount[];
  /** The values are still on their way from the server (a list paged there, N594). */
  loading?: boolean;
  today: string;
  onApply: (filter: ColumnFilter | undefined) => void;
  onClose: () => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const spec = column.filter;

  const place = () => {
    const r = anchor?.getBoundingClientRect();
    if (!r) return;
    const left = Math.max(8, Math.min(r.left, window.innerWidth - PANEL_WIDTH - 8));
    setPos({ top: r.bottom + 4, left });
  };
  useLayoutEffect(place, [anchor]);

  useEffect(() => {
    const down = (e: PointerEvent) => {
      if (panel.current?.contains(e.target as Node)) return;
      onClose();
    };
    const key = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    const move = () => place();
    // The pointer that opened the panel is still going down; listen from the next one.
    const t = setTimeout(() => document.addEventListener('pointerdown', down), 0);
    document.addEventListener('keydown', key);
    window.addEventListener('scroll', move, true);
    window.addEventListener('resize', move);
    return () => {
      clearTimeout(t);
      document.removeEventListener('pointerdown', down);
      document.removeEventListener('keydown', key);
      window.removeEventListener('scroll', move, true);
      window.removeEventListener('resize', move);
    };
  }, [onClose]);

  const numbers = useMemo(
    () => values.filter((v) => v.value !== BLANK).map((v) => ({ ...v, n: Number(v.value) })),
    [values],
  );
  const fewNumbers = spec?.kind === 'number' && numbers.length <= FEW_VALUES;

  if (!pos || !spec) return null;
  return createPortal(
    <div
      ref={panel}
      role="dialog"
      aria-label={`Filter by ${column.label}`}
      style={{ top: pos.top, left: pos.left, width: PANEL_WIDTH }}
      className="fixed z-40 rounded-md border border-line bg-surface p-2 text-left text-sm font-normal tracking-normal text-ink normal-case shadow-lg"
    >
      <p className="mb-1 px-1 text-xs font-semibold text-ink-muted">{column.label}</p>
      {loading && spec.kind !== 'date' ? (
        <p role="status" className="px-1 py-2 text-ink-muted">
          Loading values…
        </p>
      ) : spec.kind === 'values' || fewNumbers ? (
        <ValuesForm
          values={
            spec.kind === 'number'
              ? numbers.map((v) => ({ value: v.value, count: v.count }))
              : values
          }
          picked={
            filter?.kind === 'values'
              ? filter.values
              : filter?.kind === 'number'
                ? (filter.values ?? []).map(String)
                : []
          }
          pnl={spec.kind === 'number' && spec.pnl === true}
          labelOf={spec.kind === 'values' ? spec.label : undefined}
          sign={filter?.kind === 'number' ? filter.sign : undefined}
          onApply={(picked, sign) =>
            onApply(
              spec.kind === 'number'
                ? sign
                  ? { kind: 'number', sign }
                  : { kind: 'number', values: picked.map(Number) }
                : { kind: 'values', values: picked },
            )
          }
          onClear={() => onApply(undefined)}
        />
      ) : spec.kind === 'number' ? (
        <RangeForm
          filter={filter?.kind === 'number' ? filter : undefined}
          pnl={spec.pnl === true}
          lowest={numbers[0]?.n}
          highest={numbers.at(-1)?.n}
          onApply={onApply}
        />
      ) : (
        <DateForm
          filter={filter?.kind === 'date' ? filter : undefined}
          blankLabel={spec.kind === 'date' ? spec.blankLabel : undefined}
          onApply={onApply}
        />
      )}
    </div>,
    document.body,
  );
}

function Actions({ onApply, onClear }: { onApply: () => void; onClear: () => void }) {
  return (
    <div className="mt-2 flex items-center justify-end gap-1">
      <Button size="sm" variant="ghost" onClick={onClear}>
        Clear
      </Button>
      <Button size="sm" onClick={onApply}>
        Apply
      </Button>
    </div>
  );
}

function SignButtons({
  sign,
  onSign,
}: {
  sign: 'gains' | 'losses' | undefined;
  onSign: (sign: 'gains' | 'losses' | undefined) => void;
}) {
  return (
    <div className="mb-2 flex gap-1" role="group" aria-label="Gains or losses">
      {(['gains', 'losses'] as const).map((s) => (
        <button
          key={s}
          type="button"
          aria-pressed={sign === s}
          onClick={() => onSign(sign === s ? undefined : s)}
          className={cx(
            'rounded-full border px-2.5 py-0.5 text-xs',
            sign === s
              ? 'border-accent bg-accent/10 text-ink'
              : 'border-line text-ink-muted hover:text-ink',
          )}
        >
          {s === 'gains' ? 'Gains' : 'Losses'}
        </button>
      ))}
    </div>
  );
}

function ValuesForm({
  values,
  picked: start,
  pnl,
  labelOf = (v) => v,
  sign: startSign,
  onApply,
  onClear,
}: {
  values: ValueCount[];
  picked: readonly string[];
  pnl: boolean;
  labelOf?: ((value: string) => string) | undefined;
  sign: 'gains' | 'losses' | undefined;
  onApply: (picked: string[], sign: 'gains' | 'losses' | undefined) => void;
  onClear: () => void;
}) {
  const [picked, setPicked] = useState<string[]>([...start]);
  const [sign, setSign] = useState(startSign);
  const [search, setSearch] = useState('');
  const q = search.trim().toLowerCase();
  const shown = q ? values.filter((v) => labelOf(v.value).toLowerCase().includes(q)) : values;
  const toggle = (v: string) =>
    setPicked((p) => (p.includes(v) ? p.filter((x) => x !== v) : [...p, v]));
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onApply(picked, sign);
      }}
    >
      {pnl && (
        <SignButtons
          sign={sign}
          onSign={(s) => {
            setSign(s);
            if (s) setPicked([]);
          }}
        />
      )}
      {values.length > SEARCH_FROM && (
        <input
          type="search"
          autoFocus
          aria-label="Search values"
          placeholder="Search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="mb-1 block w-full rounded border border-line bg-surface px-2 py-1 text-sm"
        />
      )}
      <ul className="max-h-64 overflow-y-auto">
        {shown.map((v) => (
          <li key={v.value}>
            <label className="flex cursor-pointer items-center gap-2 rounded px-1 py-0.5 hover:bg-surface-2">
              <input
                type="checkbox"
                checked={picked.includes(v.value)}
                onChange={() => {
                  toggle(v.value);
                  setSign(undefined);
                }}
              />
              <span
                className="min-w-0 flex-1 truncate"
                title={v.value === BLANK ? '(blank)' : labelOf(v.value)}
              >
                {v.value === BLANK ? (
                  <span className="text-ink-muted">(blank)</span>
                ) : (
                  labelOf(v.value)
                )}
              </span>
              <span className="text-xs text-ink-muted tabular-nums">{v.count}</span>
            </label>
          </li>
        ))}
        {shown.length === 0 && <li className="px-1 py-1 text-ink-muted">No value matches.</li>}
      </ul>
      <Actions onApply={() => onApply(picked, sign)} onClear={onClear} />
    </form>
  );
}

function RangeForm({
  filter,
  pnl,
  lowest,
  highest,
  onApply,
}: {
  filter: (ColumnFilter & { kind: 'number' }) | undefined;
  pnl: boolean;
  lowest: number | undefined;
  highest: number | undefined;
  onApply: (filter: ColumnFilter | undefined) => void;
}) {
  const [min, setMin] = useState(filter?.min === undefined ? '' : String(filter.min));
  const [max, setMax] = useState(filter?.max === undefined ? '' : String(filter.max));
  const [sign, setSign] = useState(filter?.sign);
  const parse = (s: string) => {
    const t = s.replace(/[$,%\s]/g, '').replace(/[−–]/g, '-');
    if (t === '') return undefined;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  };
  const lo = parse(min);
  const hi = parse(max);
  const bad = lo === null || hi === null;
  const apply = () => {
    if (bad) return;
    if (sign) onApply({ kind: 'number', sign });
    else
      onApply({
        kind: 'number',
        ...(lo !== undefined ? { min: lo } : {}),
        ...(hi !== undefined ? { max: hi } : {}),
      });
  };
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        apply();
      }}
    >
      {pnl && (
        <SignButtons
          sign={sign}
          onSign={(s) => {
            setSign(s);
            if (s) {
              setMin('');
              setMax('');
            }
          }}
        />
      )}
      <div className="grid grid-cols-2 gap-2">
        <label className="text-xs font-semibold text-ink-muted">
          At least
          <input
            inputMode="decimal"
            autoFocus
            value={min}
            placeholder={lowest === undefined ? '' : String(lowest)}
            onChange={(e) => {
              setMin(e.target.value);
              setSign(undefined);
            }}
            aria-invalid={lo === null}
            className="mt-0.5 block w-full rounded border border-line bg-surface px-2 py-1 text-sm font-normal"
          />
        </label>
        <label className="text-xs font-semibold text-ink-muted">
          At most
          <input
            inputMode="decimal"
            value={max}
            placeholder={highest === undefined ? '' : String(highest)}
            onChange={(e) => {
              setMax(e.target.value);
              setSign(undefined);
            }}
            aria-invalid={hi === null}
            className="mt-0.5 block w-full rounded border border-line bg-surface px-2 py-1 text-sm font-normal"
          />
        </label>
      </div>
      {bad && <p className="mt-1 px-1 text-xs text-danger">Type a number, such as -50 or 200.</p>}
      <Actions onApply={apply} onClear={() => onApply(undefined)} />
    </form>
  );
}

function DateForm({
  filter,
  blankLabel,
  onApply,
}: {
  filter: (ColumnFilter & { kind: 'date' }) | undefined;
  /** Offers rows with no date, under this name. */
  blankLabel?: string | undefined;
  onApply: (filter: ColumnFilter | undefined) => void;
}) {
  const [preset, setPreset] = useState<DatePreset | undefined>(filter?.preset);
  const [from, setFrom] = useState(filter?.from ?? '');
  const [to, setTo] = useState(filter?.to ?? '');
  const [blank, setBlank] = useState(filter?.blank === true);
  const apply = () =>
    onApply(
      blank
        ? { kind: 'date', blank: true }
        : preset
          ? { kind: 'date', preset }
          : { kind: 'date', ...(from ? { from } : {}), ...(to ? { to } : {}) },
    );
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        apply();
      }}
    >
      <div className="mb-2 flex flex-wrap gap-1" role="group" aria-label="Quick ranges">
        {DATE_PRESETS.map((p) => (
          <button
            key={p}
            type="button"
            aria-pressed={preset === p}
            onClick={() => {
              setPreset(preset === p ? undefined : p);
              setFrom('');
              setTo('');
              setBlank(false);
            }}
            className={cx(
              'rounded-full border px-2.5 py-0.5 text-xs',
              preset === p
                ? 'border-accent bg-accent/10 text-ink'
                : 'border-line text-ink-muted hover:text-ink',
            )}
          >
            {PRESET_TEXT[p]}
          </button>
        ))}
        <button
          type="button"
          aria-pressed={!preset && !from && !to && !blank}
          onClick={() => {
            setPreset(undefined);
            setFrom('');
            setTo('');
            setBlank(false);
          }}
          className={cx(
            'rounded-full border px-2.5 py-0.5 text-xs',
            !preset && !from && !to && !blank
              ? 'border-accent bg-accent/10 text-ink'
              : 'border-line text-ink-muted hover:text-ink',
          )}
        >
          All
        </button>
        {blankLabel && (
          <button
            type="button"
            aria-pressed={blank}
            onClick={() => {
              setBlank(!blank);
              setPreset(undefined);
              setFrom('');
              setTo('');
            }}
            className={cx(
              'rounded-full border px-2.5 py-0.5 text-xs',
              blank
                ? 'border-accent bg-accent/10 text-ink'
                : 'border-line text-ink-muted hover:text-ink',
            )}
          >
            {blankLabel}
          </button>
        )}
      </div>
      <div className="grid grid-cols-2 gap-2">
        <label className="text-xs font-semibold text-ink-muted">
          From
          <input
            type="date"
            value={from}
            onChange={(e) => {
              setFrom(e.target.value);
              setPreset(undefined);
              setBlank(false);
            }}
            className="mt-0.5 block w-full rounded border border-line bg-surface px-1 py-1 text-sm font-normal"
          />
        </label>
        <label className="text-xs font-semibold text-ink-muted">
          To
          <input
            type="date"
            value={to}
            onChange={(e) => {
              setTo(e.target.value);
              setPreset(undefined);
              setBlank(false);
            }}
            className="mt-0.5 block w-full rounded border border-line bg-surface px-1 py-1 text-sm font-normal"
          />
        </label>
      </div>
      <Actions onApply={apply} onClear={() => onApply(undefined)} />
    </form>
  );
}
