'use client';

import { Alert, Button, SelectField } from '@tm/ui';
import { useLayoutEffect, useRef, useState, useTransition, type ReactNode } from 'react';
import {
  FONT_IDS,
  FONTS,
  fontFor,
  normalFontFor,
  ROLE_INFO,
  SIZES,
  sizeFor,
  TEXT_ROLES,
  textStyleVars,
  type FontId,
  type RoleInfo,
  type Size,
  type TextRole,
  type TextStyle,
} from '@/lib/text-style';
import { updateTextStyle } from './actions';

/**
 * Sets the text variables on this page, the desktop app's tab bar and every
 * open tab at once, so a change shows before the save finishes (N455).
 */
function applyTextStyle(style: TextStyle) {
  const vars = textStyleVars(style);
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
    const root = doc.documentElement.style;
    for (const role of TEXT_ROLES) {
      for (const name of [`--tm-font-${role}`, `--tm-size-${role}`]) {
        const value = vars[name];
        if (value) root.setProperty(name, value);
        else root.removeProperty(name);
      }
    }
  }
}

/** The role's sample line, in the role's own element so it shows the real font and size. */
function Sample({ role, children }: { role: TextRole; children: ReactNode }) {
  switch (role) {
    case 'sidebar':
      return <p className="sidebar-text text-sm">{children}</p>;
    case 'heading':
      return <h3 className="text-xl font-semibold">{children}</h3>;
    case 'content':
      return <p className="text-content text-sm">{children}</p>;
    case 'prose':
      return <p className="text-prose text-sm">{children}</p>;
    case 'mono':
      return <p className="font-mono text-sm">{children}</p>;
    default:
      return <p className="text-sm">{children}</p>;
  }
}

function RoleRow({
  info,
  font,
  normalFont,
  size,
  onChange,
  styleKey,
}: {
  /** Changes with any role's setting: the interface size moves every role's pixels. */
  styleKey: string;
  info: RoleInfo;
  font: FontId;
  /** The font marked "(normal)": the sidebar's is the Interface font (N488). */
  normalFont: FontId;
  size: Size;
  onChange: (next: { font: FontId; size: Size }) => void;
}) {
  const sample = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState('');
  // What the sample really measures, so the size on screen is never a guess.
  useLayoutEffect(() => {
    const el = sample.current?.firstElementChild;
    if (!el) return;
    const px = parseFloat(getComputedStyle(el).fontSize);
    setShown(`${FONTS[font].name}, ${Math.round(px * 10) / 10} px`);
  }, [font, size, styleKey]);

  return (
    <li className="grid gap-x-6 gap-y-3 border-b border-line py-4 last:border-b-0 lg:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]">
      <div className="space-y-1">
        <h3 className="text-base font-semibold text-ink">{info.name}</h3>
        <p className="text-sm text-ink-muted">{info.usedFor}</p>
        <p className="text-xs text-ink-muted">Normally: {info.normally}.</p>
        <div
          ref={sample}
          aria-hidden="true"
          className="mt-2 rounded-md border border-line bg-surface-2 px-3 py-2"
        >
          <Sample role={info.id}>{info.sample}</Sample>
        </div>
        <p className="text-xs text-ink-muted" aria-live="polite">
          Now: {shown}
        </p>
      </div>
      <div className="grid grid-cols-2 gap-3 self-start">
        <SelectField
          label="Font"
          name={`font-${info.id}`}
          value={font}
          onChange={(e) => onChange({ font: e.target.value as FontId, size })}
        >
          {FONT_IDS.map((id) => (
            <option key={id} value={id}>
              {FONTS[id].name}
              {id === normalFont ? ' (normal)' : ''}
            </option>
          ))}
        </SelectField>
        <SelectField
          label={info.id === 'ui' ? 'Size (whole app)' : 'Size'}
          name={`size-${info.id}`}
          value={size}
          onChange={(e) => onChange({ font, size: Number(e.target.value) as Size })}
        >
          {SIZES.map((s) => (
            <option key={s} value={s}>
              {s}%{s === 100 ? ' (normal)' : ''}
            </option>
          ))}
        </SelectField>
      </div>
    </li>
  );
}

export function TextStylePicker({ textStyle: saved }: { textStyle: TextStyle }) {
  const [style, setStyle] = useState<TextStyle>(saved);
  const [failed, setFailed] = useState(false);
  const [pending, startTransition] = useTransition();

  function save(next: TextStyle) {
    const previous = style;
    setStyle(next);
    setFailed(false);
    applyTextStyle(next);
    startTransition(async () => {
      const result = await updateTextStyle(next).catch(() => ({ ok: false }));
      if (!result.ok) {
        setStyle(previous);
        applyTextStyle(previous);
        setFailed(true);
      }
    });
  }

  function change(role: TextRole, value: { font: FontId; size: Size }) {
    const entry: { font?: FontId; size?: Size } = {};
    if (value.font !== normalFontFor(style, role)) entry.font = value.font;
    if (value.size !== 100) entry.size = value.size;
    const next: TextStyle = Object.fromEntries(
      Object.entries(style).filter(([r]) => r !== role),
    ) as TextStyle;
    if (entry.font || entry.size) next[role] = entry;
    save(next);
  }

  const changed = Object.keys(style).length > 0;

  return (
    <section aria-labelledby="text-heading" aria-busy={pending}>
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h3 id="text-heading" className="text-sm font-semibold text-ink">
          Fonts and text sizes
        </h3>
        <Button size="sm" onClick={() => save({})} disabled={!changed || pending}>
          Back to normal
        </Button>
      </div>
      <p className="text-sm text-ink-muted">
        The app&apos;s text comes in six kinds. Each shows what it is used for, how it normally
        looks, and a sample in your choice. Changes apply at once and are saved to your account.
        Only fonts already on your computer are offered.
      </p>
      <ul className="mt-2">
        {ROLE_INFO.map((info) => (
          <RoleRow
            key={info.id}
            info={info}
            font={fontFor(style, info.id)}
            normalFont={normalFontFor(style, info.id)}
            size={sizeFor(style, info.id)}
            onChange={(v) => change(info.id, v)}
            styleKey={JSON.stringify(style)}
          />
        ))}
      </ul>
      {failed && <Alert tone="danger">The text settings could not be saved. Try again.</Alert>}
    </section>
  );
}
