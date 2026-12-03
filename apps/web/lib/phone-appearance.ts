import { PHONE_QUERY } from '@tm/ui';
import { z } from 'zod';
import {
  asTextStyle,
  colorVarNames,
  COLORS,
  FONTS,
  takesColor,
  TEXT_ROLES,
  textStyleSchema,
  type TextRole,
  type TextStyle,
} from './text-style';
import { THEMES, type Theme } from './theme';

/**
 * Appearance on phones (N546, ADR 0150): a theme and text settings of their
 * own, used only where the phone layout is (PHONE_QUERY), so computers keep
 * theirs. Anything not set follows the computer's choice. Saved in
 * `profile.phone_appearance`.
 */
export interface PhoneAppearance {
  /** None: the same theme as on computers. */
  theme?: Theme;
  /** Only what differs from computers; each set font, size or colour wins on phones. */
  textStyle: TextStyle;
}

/** The phone has no sidebar, so the Sidebar kind is not offered there. */
export const PHONE_ROLES: readonly TextRole[] = TEXT_ROLES.filter((r) => r !== 'sidebar');

export const phoneAppearanceSchema = z.object({
  theme: z.enum(THEMES).optional(),
  textStyle: textStyleSchema,
});

/** A stored value read back; anything unknown is dropped. */
export function asPhoneAppearance(value: unknown): PhoneAppearance {
  if (!value || typeof value !== 'object') return { textStyle: {} };
  const v = value as Record<string, unknown>;
  const out: PhoneAppearance = { textStyle: asTextStyle(v.textStyle) };
  delete out.textStyle.sidebar;
  if ((THEMES as readonly unknown[]).includes(v.theme)) out.theme = v.theme as Theme;
  return out;
}

/**
 * The variables the phone's own text settings set. Unlike the computer's, a
 * normal font, 100% or Normal colour is written out too, because on a phone it
 * has to replace the computer's choice. `initial` empties a colour variable so
 * the theme's own colour shows.
 */
export function phoneTextVars(style: TextStyle): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const role of PHONE_ROLES) {
    const entry = style[role];
    if (!entry) continue;
    if (entry.font) vars[`--tm-font-${role}`] = FONTS[entry.font].stack;
    if (entry.size) vars[`--tm-size-${role}`] = String(entry.size / 100);
    if (entry.color && takesColor(role)) {
      const [light, dark] = colorVarNames(role);
      const c = COLORS[entry.color];
      vars[light] = entry.color === 'normal' ? 'initial' : c.light;
      vars[dark] = entry.color === 'normal' ? 'initial' : c.dark;
    }
  }
  return vars;
}

/**
 * The style sheet for the root layout's <style id="tm-phone-appearance">: the
 * phone's text variables, on phones only. `!important` lets them win over the
 * computer's, which are inline on <html>. Values come from fixed lists only.
 */
export function phoneAppearanceCss(phone: PhoneAppearance): string {
  const vars = Object.entries(phoneTextVars(phone.textStyle));
  if (!vars.length) return '';
  return `@media ${PHONE_QUERY}{html:root{${vars.map(([k, v]) => `${k}:${v} !important`).join(';')}}}`;
}

export const PHONE_STYLE_ID = 'tm-phone-appearance';

/** PHONE_QUERY's parts, to combine with another condition. */
export const PHONE_MEDIA: readonly string[] = PHONE_QUERY.split(', ');
