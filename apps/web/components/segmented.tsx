'use client';

import { cx } from '@tm/ui';

/**
 * A row of joined buttons, one pressed, as on Price charts' Range, Bars and
 * Chart controls and Performance's date range (N490). `showLabel` false keeps
 * the label for screen readers only.
 */
export function Segmented<T extends string>({
  label,
  showLabel = true,
  value,
  options,
  onChange,
}: {
  label: string;
  showLabel?: boolean;
  /** The pressed option, or none when the current choice matches no option. */
  value: T | undefined;
  options: { value: T; label: string; title?: string | undefined; disabled?: boolean }[];
  onChange: (value: T) => void;
}) {
  return (
    <div role="group" aria-label={label} className="flex items-center gap-2">
      {showLabel && <span className="text-xs font-medium text-ink-muted">{label}</span>}
      <div className="inline-flex rounded-md border border-line bg-surface-2 p-0.5">
        {options.map((o) => (
          <button
            key={o.value}
            type="button"
            aria-pressed={o.value === value}
            disabled={o.disabled}
            title={o.title}
            onClick={() => onChange(o.value)}
            className={cx(
              'h-7 rounded px-2.5 text-sm tabular-nums disabled:cursor-not-allowed disabled:opacity-40',
              o.value === value ? 'bg-surface font-semibold text-ink shadow-sm' : 'text-ink-muted',
            )}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}
