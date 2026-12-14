'use client';

import { Alert } from '@tm/ui';
import { useState, useTransition } from 'react';
import { THEME_OPTIONS, themeAttribute, type Theme, type ThemeSwatch } from '@/lib/theme';
import { updateTheme } from './actions';

/**
 * Sets the theme on this page, the desktop app's tab bar and every open tab
 * at once, so the choice shows before the save finishes (N454).
 */
function applyTheme(theme: Theme) {
  const value = themeAttribute(theme);
  const docs: Document[] = [];
  try {
    const top = window.top?.document ?? document;
    docs.push(top);
    for (const frame of top.querySelectorAll('iframe')) {
      if (frame.contentDocument) docs.push(frame.contentDocument);
    }
  } catch {
    // Another origin's frame: only this page changes now, the rest on their next load.
  }
  if (!docs.includes(document)) docs.push(document);
  for (const doc of docs) {
    if (value) doc.documentElement.dataset.theme = value;
    else delete doc.documentElement.dataset.theme;
  }
}

function Swatch({ swatch }: { swatch: ThemeSwatch }) {
  return (
    <span className="flex flex-1 items-end p-1.5" style={{ background: swatch.canvas }}>
      <span
        className="block w-full rounded-sm px-1.5 py-1 text-left"
        style={{ background: swatch.surface, color: swatch.ink }}
      >
        <span className="block text-xs font-semibold leading-tight">Aa</span>
        <span
          className="mt-0.5 block h-1 w-3/4 rounded-full"
          style={{ background: swatch.muted }}
        />
        <span
          className="mt-0.5 block h-1 w-1/3 rounded-full"
          style={{ background: swatch.accent }}
        />
      </span>
    </span>
  );
}

/** "Same as computer" on the phone's theme list (N546). */
export type ThemeChoice = Theme | 'same';

/** The theme cards, one picked. With `same`, a first card follows the computer's theme. */
export function ThemeCards({
  name,
  value,
  onChoose,
  same,
}: {
  name: string;
  value: ThemeChoice;
  onChoose: (next: ThemeChoice) => void;
  /** The computer's theme, when offering "Same as computer". */
  same?: Theme;
}) {
  const computer = same ? THEME_OPTIONS.find((o) => o.id === same) : undefined;
  const options = [
    ...(computer
      ? [
          {
            id: 'same' as const,
            name: 'Same as computer',
            hint: `Follows your computer setting, now ${computer.name}.`,
            swatches: computer.swatches,
          },
        ]
      : []),
    ...THEME_OPTIONS,
  ];
  return (
    <div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(9.5rem,1fr))]">
      {options.map((option) => {
        const selected = option.id === value;
        return (
          <label
            key={option.id}
            className={`choice-card flex cursor-pointer flex-col overflow-hidden rounded-md border bg-surface ${
              selected ? 'border-accent ring-2 ring-accent' : 'border-line hover:border-ink-muted'
            } has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-focus`}
          >
            <input
              type="radio"
              name={name}
              value={option.id}
              checked={selected}
              onChange={() => onChoose(option.id)}
              className="sr-only"
            />
            <span className="flex h-16 border-b border-line" aria-hidden="true">
              {option.swatches.map((s, i) => (
                <Swatch key={i} swatch={s} />
              ))}
            </span>
            <span className="px-2.5 py-2">
              <span className="block text-sm font-semibold text-ink">
                {option.name}
                {selected && <span className="sr-only"> (selected)</span>}
              </span>
              <span className="block text-xs text-ink-muted">{option.hint}</span>
            </span>
          </label>
        );
      })}
    </div>
  );
}

export function ThemePicker({
  theme: saved,
  onChange,
}: {
  theme: Theme;
  /** Tells the phone settings which theme "Same as computer" now means. */
  onChange?: (theme: Theme) => void;
}) {
  const [theme, setTheme] = useState<Theme>(saved);
  const [failed, setFailed] = useState(false);
  const [pending, startTransition] = useTransition();

  function choose(next: Theme) {
    const previous = theme;
    setTheme(next);
    onChange?.(next);
    setFailed(false);
    applyTheme(next);
    startTransition(async () => {
      const result = await updateTheme(next).catch(() => ({ ok: false }));
      if (!result.ok) {
        setTheme(previous);
        onChange?.(previous);
        applyTheme(previous);
        setFailed(true);
      }
    });
  }

  return (
    <fieldset aria-busy={pending}>
      <legend className="text-sm font-semibold text-ink">Theme</legend>
      <p className="mb-3 text-sm text-ink-muted">
        Colours for this app only. Your choice is saved right away and follows you to any computer.
      </p>
      <ThemeCards name="theme" value={theme} onChoose={(next) => next !== 'same' && choose(next)} />
      {failed && (
        <div className="mt-3">
          <Alert tone="danger">The theme could not be saved. Try again.</Alert>
        </div>
      )}
    </fieldset>
  );
}
