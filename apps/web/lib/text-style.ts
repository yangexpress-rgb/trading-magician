import type { CSSProperties } from 'react';
import { z } from 'zod';

/**
 * Fonts and text sizes chosen per person (N455, ADR 0136). The app's text is
 * in six roles; each gets a font and a size. The sidebar (N490) follows the
 * Interface font until it is given its own, and its size multiplies the
 * Interface size. Only fonts already on the
 * computer are offered: the app loads no webfonts (O101).
 */
export const TEXT_ROLES = ['ui', 'sidebar', 'heading', 'content', 'prose', 'mono'] as const;
export type TextRole = (typeof TEXT_ROLES)[number];

export const FONTS = {
  system: {
    name: 'System',
    stack: "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif",
  },
  helvetica: { name: 'Helvetica', stack: "'Helvetica Neue', Helvetica, Arial, sans-serif" },
  avenir: { name: 'Avenir', stack: "'Avenir Next', Avenir, 'Segoe UI', sans-serif" },
  verdana: { name: 'Verdana (wide)', stack: 'Verdana, Tahoma, sans-serif' },
  rounded: {
    name: 'Rounded',
    stack: "ui-rounded, 'SF Pro Rounded', 'Arial Rounded MT Bold', sans-serif",
  },
  serif: { name: 'Serif (New York)', stack: "ui-serif, 'New York', Georgia, serif" },
  georgia: { name: 'Georgia', stack: "Georgia, 'Times New Roman', serif" },
  mono: { name: 'Monospace', stack: "ui-monospace, 'SF Mono', Menlo, monospace" },
} as const;
export type FontId = keyof typeof FONTS;
export const FONT_IDS = Object.keys(FONTS) as FontId[];

/**
 * Text colours (N545, ADR 0150). Each colour has a shade for the light themes
 * (Light, Warm light) and one for the dark themes (Dim, Dark), each at least
 * 7:1 against every page, card and panel background of those themes, so text
 * stays readable whatever theme is on (checked in text-style.test.ts). Red and
 * green are left out: they mean losses and gains. `normal` is the role's own
 * colour; on the phone (N546) it puts back the normal colour even when the
 * computer has another.
 */
export const COLORS = {
  normal: { name: 'Normal', light: '', dark: '' },
  black: { name: 'Black / white', light: '#111827', dark: '#f3f4f6' },
  grey: { name: 'Grey', light: '#374151', dark: '#d1d5db' },
  slate: { name: 'Slate blue', light: '#1e3a5f', dark: '#bcd5f2' },
  navy: { name: 'Navy', light: '#1e3a8a', dark: '#bfdbfe' },
  indigo: { name: 'Indigo', light: '#3730a3', dark: '#c7d2fe' },
  teal: { name: 'Teal', light: '#134e4a', dark: '#99f6e4' },
  brown: { name: 'Brown', light: '#5b3412', dark: '#f3d9b9' },
  plum: { name: 'Plum', light: '#581c87', dark: '#e9d5ff' },
} as const;
export type ColorId = keyof typeof COLORS;
export const COLOR_IDS = Object.keys(COLORS) as ColorId[];

/**
 * The roles that take a colour and the colour token each sets: Interface text
 * is the app's ink, titles the section-title indigo (N416), content the
 * content colour (N126) and reading text its own token, which follows content.
 */
export const COLOR_ROLES = {
  ui: 'ink',
  heading: 'heading',
  content: 'content',
  prose: 'prose',
} as const satisfies Partial<Record<TextRole, string>>;
export type ColorRole = keyof typeof COLOR_ROLES;
export function takesColor(role: TextRole): role is ColorRole {
  return role in COLOR_ROLES;
}

/** Sizes as a share of the role's normal size. */
export const SIZES = [85, 90, 100, 110, 120, 135, 150] as const;
export type Size = (typeof SIZES)[number];

export interface RoleInfo {
  id: TextRole;
  name: string;
  usedFor: string;
  /** How this text looks when nothing is changed. */
  normally: string;
  defaultFont: FontId;
  /** A line of sample text in this role. */
  sample: string;
  /** Its normal colour, for roles that take one. */
  normalColor?: string;
}

export const ROLE_INFO: readonly RoleInfo[] = [
  {
    id: 'ui',
    name: 'Interface',
    usedFor:
      'Menus, tabs, labels, buttons, table headers and help text. Its size scales the whole app, spacing included.',
    normally:
      'System font, 14 px (12 px for small help text), 17 px base on screens 1680 px wide or more',
    defaultFont: 'system',
    sample: 'Time zone · Save profile · Orders',
    normalColor: 'near black, near white in Dim and Dark',
  },
  {
    id: 'sidebar',
    name: 'Sidebar',
    usedFor:
      'The app name, the section links, Ask AI, Notifications and your email on the left. Its size grows or shrinks the sidebar on top of the Interface size.',
    normally:
      'The Interface font, 14 px for the links (17 px base on screens 1680 px wide or more), sidebar 232 px wide',
    defaultFont: 'system',
    sample: 'Quantitative Research · Execution · Settings',
  },
  {
    id: 'heading',
    name: 'Titles and headings',
    usedFor: 'Page titles, section titles and card headings.',
    normally: 'System font, page titles 24 px semibold, section titles 22 px bold',
    defaultFont: 'system',
    sample: 'Strategies in execution',
    normalColor: 'indigo for section titles, the Interface colour for the rest',
  },
  {
    id: 'content',
    name: 'Content and values',
    usedFor:
      'What you entered and what the app produced: strategy names, table cells, prices, results and the text you type.',
    normally: 'System font, 14 px medium, numbers in even columns',
    defaultFont: 'system',
    sample: 'S00039 Earnings breakout · $12,345.67 · +2.4%',
    normalColor: 'slate blue',
  },
  {
    id: 'prose',
    name: 'Reading text',
    usedFor: 'Longer text: theory descriptions, rules, notes and explanations.',
    normally: 'System font, 14 to 16 px regular, relaxed line spacing',
    defaultFont: 'system',
    sample: 'Buy the top ten S&P 500 names that rise 3% on their earnings day.',
    normalColor: 'the same as content, until given its own',
  },
  {
    id: 'mono',
    name: 'Codes and IDs',
    usedFor: 'Member IDs, order and run IDs, and other codes.',
    normally: 'SF Mono or Menlo, the same size as the text around it',
    defaultFont: 'mono',
    sample: 'U0001 · ord_7f3a29c1',
  },
];

const roleSchema = z.object({
  font: z.enum(FONT_IDS as [FontId, ...FontId[]]).optional(),
  size: z
    .number()
    .refine((n): n is Size => (SIZES as readonly number[]).includes(n), 'Choose a listed size')
    .optional(),
  color: z.enum(COLOR_IDS as [ColorId, ...ColorId[]]).optional(),
});

export const textStyleSchema = z.object(
  Object.fromEntries(TEXT_ROLES.map((r) => [r, roleSchema.optional()])) as Record<
    TextRole,
    z.ZodOptional<typeof roleSchema>
  >,
);
export interface RoleStyle {
  font?: FontId;
  size?: Size;
  color?: ColorId;
}
export type TextStyle = Partial<Record<TextRole, RoleStyle>>;

/** A stored value read back as text settings; anything unknown is dropped. */
export function asTextStyle(value: unknown): TextStyle {
  if (!value || typeof value !== 'object') return {};
  const out: TextStyle = {};
  for (const role of TEXT_ROLES) {
    const parsed = roleSchema.safeParse((value as Record<string, unknown>)[role]);
    if (!parsed.success) continue;
    const entry: RoleStyle = {};
    if (parsed.data.font) entry.font = parsed.data.font;
    if (parsed.data.size !== undefined) entry.size = parsed.data.size as Size;
    if (parsed.data.color && takesColor(role)) entry.color = parsed.data.color;
    if (entry.font || entry.size || entry.color) out[role] = entry;
  }
  return out;
}

/** Each role's normal font. */
export const DEFAULT_FONTS: Record<TextRole, FontId> = {
  ui: 'system',
  sidebar: 'system',
  heading: 'system',
  content: 'system',
  prose: 'system',
  mono: 'mono',
};

/** The font a role shows when it has none of its own: the sidebar follows the Interface (N490). */
export function normalFontFor(style: TextStyle, role: TextRole): FontId {
  return role === 'sidebar' ? fontFor(style, 'ui') : DEFAULT_FONTS[role];
}

export function fontFor(style: TextStyle, role: TextRole): FontId {
  return style[role]?.font ?? normalFontFor(style, role);
}

export function sizeFor(style: TextStyle, role: TextRole): Size {
  return style[role]?.size ?? 100;
}

export function colorFor(style: TextStyle, role: TextRole): ColorId {
  return style[role]?.color ?? 'normal';
}

/**
 * The variables a chosen colour sets. The themes in packages/ui/src/styles.css
 * read `--tm-pick-<token>-light` in Light and Warm light and
 * `--tm-pick-<token>-dark` in Dim and Dark, falling back to their own colour.
 */
export function colorVarNames(role: ColorRole): [string, string] {
  const token = COLOR_ROLES[role];
  return [`--tm-pick-${token}-light`, `--tm-pick-${token}-dark`];
}

/** Every variable the text settings can set, so a change can clear the old ones. */
export const TEXT_STYLE_VAR_NAMES: readonly string[] = TEXT_ROLES.flatMap((role) => [
  `--tm-font-${role}`,
  `--tm-size-${role}`,
  ...(takesColor(role) ? colorVarNames(role) : []),
]);

/**
 * The CSS variables for the page's root. Only changed roles get one, so the
 * normal look comes from the stylesheet (packages/ui/src/styles.css).
 */
export function textStyleVars(style: TextStyle): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const role of TEXT_ROLES) {
    const font = style[role]?.font;
    const size = style[role]?.size;
    if (font && font !== normalFontFor(style, role)) {
      vars[`--tm-font-${role}`] = FONTS[font].stack;
    }
    if (size && size !== 100) vars[`--tm-size-${role}`] = String(size / 100);
    const color = style[role]?.color;
    if (color && color !== 'normal' && takesColor(role)) {
      const [light, dark] = colorVarNames(role);
      vars[light] = COLORS[color].light;
      vars[dark] = COLORS[color].dark;
    }
  }
  return vars;
}

export function textStyleCss(style: TextStyle): CSSProperties | undefined {
  const vars = textStyleVars(style);
  return Object.keys(vars).length ? (vars as CSSProperties) : undefined;
}
