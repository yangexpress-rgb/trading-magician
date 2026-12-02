'use client';

import { cx } from '@tm/ui';

/**
 * A row of joined buttons, one pressed, as on Price charts' Range, Bars and
 * Chart controls and Performance's date range (N491). `showLabel` false keeps
 * the label for screen readers only.
 */
export function Segmented<T extends string>({
  label,
  showLabel = true,
  value,
  options,
  onChange,
  phoneFull = false,
}: {
  label: string;
  showLabel?: boolean;
  /** On phones, span the full width with equal buttons (mobile cockpit §2.4). */
  phoneFull?: boolean | undefined;
  /** The pressed option, or none when the current choice matches no option. */
  value: T | undefined;
  options: { value: T; label: string; title?: string | undefined; disabled?: boolean }[];
  onChange: (value: T) => void;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className={cx('flex items-center gap-2', phoneFull && 'phone:w-full')}
    >
      {showLabel && <span className="text-xs font-medium text-ink-muted">{label}</span>}
      <div
        className={cx(
          'inline-flex rounded-md border border-line bg-surface-2 p-0.5',
          phoneFull && 'phone:flex phone:w-full',
        )}
      >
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
              // Phones: a full-size tap target (§2.5); the desktop size is unchanged.
              'phone:h-11',
              phoneFull && 'phone:min-w-0 phone:flex-1 phone:px-0',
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
