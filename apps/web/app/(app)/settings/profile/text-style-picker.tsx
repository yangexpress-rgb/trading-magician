'use client';

import { twoDecimalsPlain } from '@tm/domain';
import { Alert, Button, SelectField } from '@tm/ui';
import {
  useLayoutEffect,
  useRef,
  useState,
  useTransition,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { appDocuments } from '@/lib/app-documents';
import {
  COLOR_IDS,
  COLORS,
  colorFor,
  FONT_IDS,
  FONTS,
  fontFor,
  normalFontFor,
  ROLE_INFO,
  SIZES,
  sizeFor,
  takesColor,
  TEXT_STYLE_VAR_NAMES,
  textStyleVars,
  type ColorId,
  type RoleInfo,
  type RoleStyle,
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
  for (const doc of appDocuments()) {
    const root = doc.documentElement.style;
    for (const name of TEXT_STYLE_VAR_NAMES) {
      const value = vars[name];
      if (value) root.setProperty(name, value);
      else root.removeProperty(name);
    }
  }
}

/** The role's sample line, in the role's own element so it shows the real font, size and colour. */
function Sample({ role, children }: { role: TextRole; children: ReactNode }) {
  switch (role) {
    case 'sidebar':
      return <p className="sidebar-text text-sm text-ink">{children}</p>;
    case 'heading':
      return <h3 className="section-title">{children}</h3>;
    case 'content':
      return <p className="text-content text-sm">{children}</p>;
    case 'prose':
      return <p className="text-prose text-sm">{children}</p>;
    case 'mono':
      return <p className="font-mono text-sm text-ink">{children}</p>;
    default:
      return <p className="text-sm text-ink">{children}</p>;
  }
}

/** A role's choices as edited: undefined is "Same as computer" or normal. */
type RoleChange = { [K in keyof RoleStyle]?: RoleStyle[K] | undefined };

/** "Same as computer" in the phone's lists (N546). */
const SAME = '';

/**
 * The phone's choices on a computer screen: its font, size and colour set on
 * the sample alone, colour in this screen's light or dark (N546). The
 * Interface size scales the whole page, so it is not previewed here.
 */
function phoneSampleStyle(role: TextRole, entry: RoleStyle | undefined): CSSProperties {
  const vars: Record<string, string> = {};
  if (entry?.font) vars[`--tm-font-${role}`] = FONTS[entry.font].stack;
  if (entry?.size && role !== 'ui') vars[`--tm-size-${role}`] = String(entry.size / 100);
  if (entry?.color && entry.color !== 'normal' && takesColor(role)) {
    const token = { ui: 'ink', heading: 'heading', content: 'content', prose: 'prose' }[role];
    vars[`--tm-${token}`] = `light-dark(${COLORS[entry.color].light}, ${COLORS[entry.color].dark})`;
  }
  return vars as CSSProperties;
}

function RoleRow({
  info,
  entry,
  style,
  phone,
  onChange,
}: {
  info: RoleInfo;
  /** This role's saved choices. */
  entry: RoleStyle | undefined;
  /** Every role's choices: the interface size moves every role's pixels. */
  style: TextStyle;
  /** The phone's list: each choice can be "Same as computer" (N546). */
  phone: boolean;
  onChange: (next: RoleChange) => void;
}) {
  const sample = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState('');
  const font = phone ? entry?.font : fontFor(style, info.id);
  const size = phone ? entry?.size : sizeFor(style, info.id);
  const color = phone ? entry?.color : colorFor(style, info.id);
  const normalFont = normalFontFor(style, info.id);
  const styleKey = JSON.stringify(style);
  // What the sample really measures, so the size on screen is never a guess.
  useLayoutEffect(() => {
    if (phone) return;
    const el = sample.current?.firstElementChild;
    if (!el || !font) return;
    const px = parseFloat(getComputedStyle(el).fontSize);
    setShown(`${FONTS[font].name}, ${twoDecimalsPlain(px)} px`);
  }, [phone, font, size, styleKey]);
  const phoneShown = [
    entry?.font ? FONTS[entry.font].name : 'computer font',
    entry?.size ? `${entry.size}%` : 'computer size',
    ...(takesColor(info.id)
      ? [entry?.color ? COLORS[entry.color].name.toLowerCase() : 'computer colour']
      : []),
  ].join(', ');

  const sameOption = phone && <option value={SAME}>Same as computer</option>;

  return (
    <li className="grid gap-x-6 gap-y-3 border-b border-line py-4 last:border-b-0 lg:grid-cols-[minmax(0,1fr)_minmax(0,31rem)]">
      <div className="space-y-1">
        <h3 className="text-base font-semibold text-ink">{info.name}</h3>
        <p className="text-sm text-ink-muted">{info.usedFor}</p>
        <p className="text-xs text-ink-muted">
          Normally: {info.normally}.{info.normalColor ? ` Colour: ${info.normalColor}.` : ''}
        </p>
        <div
          ref={sample}
          aria-hidden="true"
          className="mt-2 rounded-md border border-line bg-surface-2 px-3 py-2"
          style={phone ? phoneSampleStyle(info.id, entry) : undefined}
        >
          <Sample role={info.id}>{info.sample}</Sample>
        </div>
        <p className="text-xs text-ink-muted" aria-live="polite">
          {phone ? `On phones: ${phoneShown}` : `Now: ${shown}`}
        </p>
      </div>
      <div className="grid gap-3 self-start [grid-template-columns:repeat(auto-fill,minmax(9.5rem,1fr))]">
        <SelectField
          label="Font"
          name={`${phone ? 'phone-' : ''}font-${info.id}`}
          value={font ?? SAME}
          onChange={(e) =>
            onChange({
              ...entry,
              font: (e.target.value || undefined) as RoleStyle['font'],
            })
          }
        >
          {sameOption}
          {FONT_IDS.map((id) => (
            <option key={id} value={id}>
              {FONTS[id].name}
              {id === normalFont ? ' (normal)' : ''}
            </option>
          ))}
        </SelectField>
        <SelectField
          label={info.id === 'ui' ? 'Size (whole app)' : 'Size'}
          name={`${phone ? 'phone-' : ''}size-${info.id}`}
          value={size ?? SAME}
          onChange={(e) =>
            onChange({
              ...entry,
              size: (e.target.value ? Number(e.target.value) : undefined) as RoleStyle['size'],
            })
          }
        >
          {sameOption}
          {SIZES.map((s) => (
            <option key={s} value={s}>
              {s}%{s === 100 ? ' (normal)' : ''}
            </option>
          ))}
        </SelectField>
        {takesColor(info.id) && (
          <SelectField
            label="Colour"
            name={`${phone ? 'phone-' : ''}color-${info.id}`}
            value={color ?? SAME}
            onChange={(e) =>
              onChange({ ...entry, color: (e.target.value || undefined) as ColorId | undefined })
            }
          >
            {sameOption}
            {COLOR_IDS.map((id) => (
              <option key={id} value={id}>
                {COLORS[id].name}
              </option>
            ))}
          </SelectField>
        )}
      </div>
    </li>
  );
}

/** Drops what a computer entry holds at its normal value, so only real changes are stored. */
function computerEntry(style: TextStyle, role: TextRole, value: RoleChange): RoleStyle {
  const entry: RoleStyle = {};
  if (value.font && value.font !== normalFontFor(style, role)) entry.font = value.font;
  if (value.size && value.size !== 100) entry.size = value.size;
  if (value.color && value.color !== 'normal' && takesColor(role)) entry.color = value.color;
  return entry;
}

/**
 * The text kinds with a font, size and (for four of them) colour each. On the
 * phone's list (N546) every choice starts at "Same as computer".
 */
export function TextRoleList({
  style,
  roles,
  phone,
  onChange,
}: {
  style: TextStyle;
  roles: readonly TextRole[];
  phone: boolean;
  onChange: (next: TextStyle) => void;
}) {
  function change(role: TextRole, value: RoleChange) {
    const entry = phone
      ? Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined))
      : computerEntry(style, role, value);
    const next = Object.fromEntries(Object.entries(style).filter(([r]) => r !== role)) as TextStyle;
    if (Object.keys(entry).length) next[role] = entry;
    onChange(next);
  }
  return (
    <ul className="mt-2">
      {ROLE_INFO.filter((info) => roles.includes(info.id)).map((info) => (
        <RoleRow
          key={info.id}
          info={info}
          entry={style[info.id]}
          style={style}
          phone={phone}
          onChange={(v) => change(info.id, v)}
        />
      ))}
    </ul>
  );
}

export function TextStylePicker({
  textStyle: saved,
  onChange,
}: {
  textStyle: TextStyle;
  /** Tells the Appearance card the latest choices. */
  onChange?: (style: TextStyle) => void;
}) {
  const [style, setStyle] = useState<TextStyle>(saved);
  const [failed, setFailed] = useState(false);
  const [pending, startTransition] = useTransition();

  function save(next: TextStyle) {
    const previous = style;
    setStyle(next);
    onChange?.(next);
    setFailed(false);
    applyTextStyle(next);
    startTransition(async () => {
      const result = await updateTextStyle(next).catch(() => ({ ok: false }));
      if (!result.ok) {
        setStyle(previous);
        onChange?.(previous);
        applyTextStyle(previous);
        setFailed(true);
      }
    });
  }

  const changed = Object.keys(style).length > 0;

  return (
    <section aria-labelledby="text-heading" aria-busy={pending}>
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h3 id="text-heading" className="text-sm font-semibold text-ink">
          Fonts, text sizes and colours
        </h3>
        <Button size="sm" onClick={() => save({})} disabled={!changed || pending}>
          Back to normal
        </Button>
      </div>
      <p className="text-sm text-ink-muted">
        The app&apos;s text comes in six kinds. Each shows what it is used for, how it normally
        looks, and a sample in your choice. Changes apply at once and are saved to your account.
        Only fonts already on your computer are offered. Every colour is readable in every theme: it
        is a darker shade in the light themes and a lighter one in Dim and Dark.
      </p>
      <TextRoleList
        style={style}
        roles={ROLE_INFO.map((r) => r.id)}
        phone={false}
        onChange={save}
      />
      {failed && <Alert tone="danger">The text settings could not be saved. Try again.</Alert>}
    </section>
  );
}
