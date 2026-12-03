'use client';

import { Alert, Button, SelectField } from '@tm/ui';
import { useState, useTransition } from 'react';
import { appDocuments } from '@/lib/app-documents';
import {
  BAR_DISTANCES,
  NORMAL_BAR_DISTANCE,
  PHONE_ROLES,
  PHONE_STYLE_ID,
  phoneAppearanceCss,
  type BarDistance,
  type BottomBar,
  type PhoneAppearance,
} from '@/lib/phone-appearance';
import { COLOR_IDS, COLORS, SIZES, type ColorId, type Size } from '@/lib/text-style';
import type { Theme } from '@/lib/theme';
import { updatePhoneAppearance } from './actions';
import { TextRoleList } from './text-style-picker';
import { ThemeCards } from './theme-picker';

/**
 * Puts the phone's appearance on this page, the desktop app's tab bar and
 * every open tab at once (N546). It only shows where the phone layout is.
 */
function applyPhoneAppearance(phone: PhoneAppearance) {
  const css = phoneAppearanceCss(phone);
  for (const doc of appDocuments()) {
    const root = doc.documentElement;
    if (phone.theme) root.dataset.phoneTheme = phone.theme;
    else delete root.dataset.phoneTheme;
    let sheet = doc.getElementById(PHONE_STYLE_ID);
    if (!sheet) {
      sheet = doc.createElement('style');
      sheet.id = PHONE_STYLE_ID;
      doc.head.append(sheet);
    }
    sheet.textContent = css;
  }
}

/**
 * Appearance on phones (N546): its own theme and text, each choice starting
 * at "Same as computer". Computers are not affected.
 */
export function PhoneAppearancePicker({
  phone: saved,
  computerTheme,
  onChange,
}: {
  phone: PhoneAppearance;
  /** Tells the Appearance card the latest choices. */
  onChange?: (phone: PhoneAppearance) => void;
  /** What "Same as computer" means for the theme now. */
  computerTheme: Theme;
}) {
  const [phone, setPhone] = useState<PhoneAppearance>(saved);
  const [failed, setFailed] = useState(false);
  const [pending, startTransition] = useTransition();

  function save(next: PhoneAppearance) {
    const previous = phone;
    setPhone(next);
    onChange?.(next);
    setFailed(false);
    applyPhoneAppearance(next);
    startTransition(async () => {
      const result = await updatePhoneAppearance(next).catch(() => ({ ok: false }));
      if (!result.ok) {
        setPhone(previous);
        onChange?.(previous);
        applyPhoneAppearance(previous);
        setFailed(true);
      }
    });
  }

  const changed =
    Boolean(phone.theme) || Boolean(phone.bottomBar) || Object.keys(phone.textStyle).length > 0;

  return (
    <div className="space-y-6" aria-busy={pending}>
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <p className="max-w-prose text-sm text-ink-muted">
          These apply only on your phone, in the phone layout. Anything left at &ldquo;Same as
          computer&rdquo; follows your computer settings. Changes are saved right away; open the app
          on your phone to see them.
        </p>
        <Button size="sm" onClick={() => save({ textStyle: {} })} disabled={!changed || pending}>
          All same as computer
        </Button>
      </div>
      <fieldset>
        <legend className="text-sm font-semibold text-ink">Theme on phones</legend>
        <p className="mb-3 text-sm text-ink-muted">Colours for the app on your phone.</p>
        <ThemeCards
          name="phone-theme"
          value={phone.theme ?? 'same'}
          same={computerTheme}
          onChoose={(next) => {
            const rest: PhoneAppearance = { ...phone };
            delete rest.theme;
            save(next === 'same' ? rest : { ...rest, theme: next });
          }}
        />
      </fieldset>
      <BottomBarSettings
        bar={phone.bottomBar ?? {}}
        onChange={(bar) => {
          const next: PhoneAppearance = { ...phone };
          if (Object.keys(bar).length) next.bottomBar = bar;
          else delete next.bottomBar;
          save(next);
        }}
      />
      <section aria-labelledby="phone-text-heading">
        <h3 id="phone-text-heading" className="text-sm font-semibold text-ink">
          Fonts, text sizes and colours on phones
        </h3>
        <p className="text-sm text-ink-muted">
          The samples show your phone choices in this screen&apos;s theme. The Interface size
          changes the whole phone layout, so it shows only on the phone.
        </p>
        <TextRoleList
          style={phone.textStyle}
          roles={PHONE_ROLES}
          phone
          onChange={(textStyle) => save({ ...phone, textStyle })}
        />
      </section>
      {failed && <Alert tone="danger">The phone settings could not be saved. Try again.</Alert>}
    </div>
  );
}

/**
 * The bottom bar's text size, colour and distance from the screen's bottom
 * edge (N547). Normal values are not stored.
 */
function BottomBarSettings({
  bar,
  onChange,
}: {
  bar: BottomBar;
  onChange: (bar: BottomBar) => void;
}) {
  function set(change: Partial<Record<keyof BottomBar, number | string>>) {
    const next: BottomBar = { ...bar };
    if ('size' in change) {
      if (change.size === 100) delete next.size;
      else next.size = change.size as Size;
    }
    if ('color' in change) {
      if (change.color === 'normal') delete next.color;
      else next.color = change.color as ColorId;
    }
    if ('distance' in change) {
      if (change.distance === NORMAL_BAR_DISTANCE) delete next.distance;
      else next.distance = change.distance as BarDistance;
    }
    onChange(next);
  }
  return (
    <fieldset className="min-w-0">
      <legend className="text-sm font-semibold text-ink">Bottom bar</legend>
      <p className="mb-3 text-sm text-ink-muted">
        The Home, Runs, Orders, Performance and More bar. Normally its labels are 11 px with 20 px
        icons in the Interface colours, and it floats 15 px above the bottom edge of the screen.
      </p>
      <div className="grid max-w-2xl gap-3 [grid-template-columns:repeat(auto-fill,minmax(9.5rem,1fr))]">
        <SelectField
          label="Text and icon size"
          name="bar-size"
          value={bar.size ?? 100}
          onChange={(e) => set({ size: Number(e.target.value) })}
        >
          {SIZES.map((s) => (
            <option key={s} value={s}>
              {s}%{s === 100 ? ' (normal)' : ''}
            </option>
          ))}
        </SelectField>
        <SelectField
          label="Colour"
          name="bar-color"
          value={bar.color ?? 'normal'}
          onChange={(e) => set({ color: e.target.value })}
        >
          {COLOR_IDS.map((id) => (
            <option key={id} value={id}>
              {COLORS[id].name}
            </option>
          ))}
        </SelectField>
        <SelectField
          label="Distance from bottom edge"
          name="bar-distance"
          value={bar.distance ?? NORMAL_BAR_DISTANCE}
          onChange={(e) => set({ distance: Number(e.target.value) })}
        >
          {BAR_DISTANCES.map((d) => (
            <option key={d} value={d}>
              {d === 0 ? 'Touching the edge' : `${d} px`}
              {d === NORMAL_BAR_DISTANCE ? ' (normal)' : ''}
            </option>
          ))}
        </SelectField>
      </div>
    </fieldset>
  );
}
