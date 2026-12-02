import type { CSSProperties } from 'react';
import { z } from 'zod';

/**
 * Fonts and text sizes chosen per person (N455, ADR 0136). The app's text is
 * in six roles; each gets a font and a size. The sidebar (N489) follows the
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
  },
  {
    id: 'content',
    name: 'Content and values',
    usedFor:
      'What you entered and what the app produced: strategy names, table cells, prices, results and the text you type.',
    normally: 'System font, 14 px medium, numbers in even columns',
    defaultFont: 'system',
    sample: 'S00039 Earnings breakout · $12,345.67 · +2.4%',
  },
  {
    id: 'prose',
    name: 'Reading text',
    usedFor: 'Longer text: theory descriptions, rules, notes and explanations.',
    normally: 'System font, 14 to 16 px regular, relaxed line spacing',
    defaultFont: 'system',
    sample: 'Buy the top ten S&P 500 names that rise 3% on their earnings day.',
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
});

export const textStyleSchema = z.object(
  Object.fromEntries(TEXT_ROLES.map((r) => [r, roleSchema.optional()])) as Record<
    TextRole,
    z.ZodOptional<typeof roleSchema>
  >,
);
export type TextStyle = Partial<Record<TextRole, { font?: FontId; size?: Size }>>;

/** A stored value read back as text settings; anything unknown is dropped. */
export function asTextStyle(value: unknown): TextStyle {
  if (!value || typeof value !== 'object') return {};
  const out: TextStyle = {};
  for (const role of TEXT_ROLES) {
    const parsed = roleSchema.safeParse((value as Record<string, unknown>)[role]);
    if (!parsed.success) continue;
    const entry: { font?: FontId; size?: Size } = {};
    if (parsed.data.font) entry.font = parsed.data.font;
    if (parsed.data.size !== undefined) entry.size = parsed.data.size as Size;
    if (entry.font || entry.size) out[role] = entry;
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

/** The font a role shows when it has none of its own: the sidebar follows the Interface (N489). */
export function normalFontFor(style: TextStyle, role: TextRole): FontId {
  return role === 'sidebar' ? fontFor(style, 'ui') : DEFAULT_FONTS[role];
}

export function fontFor(style: TextStyle, role: TextRole): FontId {
  return style[role]?.font ?? normalFontFor(style, role);
}

export function sizeFor(style: TextStyle, role: TextRole): Size {
  return style[role]?.size ?? 100;
}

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
  }
  return vars;
}

export function textStyleCss(style: TextStyle): CSSProperties | undefined {
  const vars = textStyleVars(style);
  return Object.keys(vars).length ? (vars as CSSProperties) : undefined;
}
