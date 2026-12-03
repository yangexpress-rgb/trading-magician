import { PHONE_QUERY } from '@tm/ui';
import { z } from 'zod';
import {
  asTextStyle,
  colorVarNames,
  COLOR_IDS,
  COLORS,
  FONTS,
  SIZES,
  takesColor,
  TEXT_ROLES,
  textStyleSchema,
  type ColorId,
  type Size,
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
  /** The bottom bar's own look (N547); anything not set keeps the normal bar. */
  bottomBar?: BottomBar;
}

/**
 * The phone's bottom bar (N547): label and icon size, their colour, and how far
 * the bar floats above the screen's bottom edge, in CSS pixels (points on an
 * iPhone). Normally 100%, the Interface colours and 15 px (Yong, 2026-12-02).
 */
export interface BottomBar {
  size?: Size;
  color?: ColorId;
  distance?: BarDistance;
}
export const BAR_DISTANCES = [0, 4, 8, 12, 15, 20, 28, 36, 48] as const;
export type BarDistance = (typeof BAR_DISTANCES)[number];
export const NORMAL_BAR_DISTANCE: BarDistance = 15;

const bottomBarSchema = z.object({
  size: z
    .number()
    .refine((n): n is Size => (SIZES as readonly number[]).includes(n))
    .optional(),
  color: z.enum(COLOR_IDS as [ColorId, ...ColorId[]]).optional(),
  distance: z
    .number()
    .refine((n): n is BarDistance => (BAR_DISTANCES as readonly number[]).includes(n))
    .optional(),
});

/** The phone has no sidebar, so the Sidebar kind is not offered there. */
export const PHONE_ROLES: readonly TextRole[] = TEXT_ROLES.filter((r) => r !== 'sidebar');

export const phoneAppearanceSchema = z.object({
  theme: z.enum(THEMES).optional(),
  textStyle: textStyleSchema,
  bottomBar: bottomBarSchema.optional(),
});

/** A stored value read back; anything unknown is dropped. */
export function asPhoneAppearance(value: unknown): PhoneAppearance {
  if (!value || typeof value !== 'object') return { textStyle: {} };
  const v = value as Record<string, unknown>;
  const out: PhoneAppearance = { textStyle: asTextStyle(v.textStyle) };
  delete out.textStyle.sidebar;
  if ((THEMES as readonly unknown[]).includes(v.theme)) out.theme = v.theme as Theme;
  const bar = bottomBarSchema.safeParse(v.bottomBar);
  if (bar.success) {
    const b: BottomBar = {};
    if (bar.data.size !== undefined && bar.data.size !== 100) b.size = bar.data.size as Size;
    if (bar.data.color && bar.data.color !== 'normal') b.color = bar.data.color;
    if (bar.data.distance !== undefined && bar.data.distance !== NORMAL_BAR_DISTANCE)
      b.distance = bar.data.distance as BarDistance;
    if (Object.keys(b).length) out.bottomBar = b;
  }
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
/**
 * The bottom bar's variables (N547), read by components/phone/phone-shell.tsx.
 * The colour is a `light-dark()` pair, resolved by the bar's own light or dark theme.
 */
export function bottomBarVars(bar: BottomBar | undefined): Record<string, string> {
  const vars: Record<string, string> = {};
  if (bar?.size && bar.size !== 100) vars['--tm-bar-size'] = String(bar.size / 100);
  if (bar?.color && bar.color !== 'normal') {
    const c = COLORS[bar.color];
    vars['--tm-bar-ink'] = `light-dark(${c.light}, ${c.dark})`;
  }
  if (bar?.distance !== undefined && bar.distance !== NORMAL_BAR_DISTANCE)
    vars['--tm-bar-bottom'] = `${bar.distance}px`;
  return vars;
}

export function phoneAppearanceCss(phone: PhoneAppearance): string {
  const vars = Object.entries({
    ...phoneTextVars(phone.textStyle),
    ...bottomBarVars(phone.bottomBar),
  });
  if (!vars.length) return '';
  return `@media ${PHONE_QUERY}{html:root{${vars.map(([k, v]) => `${k}:${v} !important`).join(';')}}}`;
}

export const PHONE_STYLE_ID = 'tm-phone-appearance';

/** PHONE_QUERY's parts, to combine with another condition. */
export const PHONE_MEDIA: readonly string[] = PHONE_QUERY.split(', ');
