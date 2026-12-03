'use client';

import { Alert, Button } from '@tm/ui';
import { useState, useTransition } from 'react';
import { appDocuments } from '@/lib/app-documents';
import {
  PHONE_ROLES,
  PHONE_STYLE_ID,
  phoneAppearanceCss,
  type PhoneAppearance,
} from '@/lib/phone-appearance';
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

  const changed = Boolean(phone.theme) || Object.keys(phone.textStyle).length > 0;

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
            const rest: PhoneAppearance = { textStyle: phone.textStyle };
            save(next === 'same' ? rest : { ...rest, theme: next });
          }}
        />
      </fieldset>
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
