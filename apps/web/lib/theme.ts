import { z } from 'zod';

/**
 * App colour themes (N454, ADR 0135). `system` follows the computer's light or
 * dark setting; the others hold whatever the computer says. The palettes live
 * in packages/ui/src/styles.css under `:root[data-theme=…]`.
 */
export const THEMES = ['system', 'light', 'warm', 'dim', 'dark'] as const;
export type Theme = (typeof THEMES)[number];

/** Page, card and text colours of each palette, for the small previews in Settings. */
export interface ThemeSwatch {
  canvas: string;
  surface: string;
  ink: string;
  muted: string;
  accent: string;
}

const LIGHT: ThemeSwatch = {
  canvas: '#f6f7f9',
  surface: '#ffffff',
  ink: '#111827',
  muted: '#4b5563',
  accent: '#1d4ed8',
};
const DARK: ThemeSwatch = {
  canvas: '#0b0e14',
  surface: '#121722',
  ink: '#e6e9ef',
  muted: '#a3acbb',
  accent: '#8fb4ff',
};

export const THEME_OPTIONS: readonly {
  id: Theme;
  name: string;
  hint: string;
  /** One swatch, or light then dark for following the computer. */
  swatches: readonly ThemeSwatch[];
  /** The browser's title bar colour in this theme. */
  barColor?: string;
}[] = [
  {
    id: 'system',
    name: 'Match my computer',
    hint: 'Light or dark, following your computer.',
    swatches: [LIGHT, DARK],
  },
  {
    id: 'light',
    name: 'Light',
    hint: 'White pages, dark text.',
    swatches: [LIGHT],
    barColor: '#ffffff',
  },
  {
    id: 'warm',
    name: 'Warm light',
    hint: 'Soft cream pages, gentler than white.',
    swatches: [
      {
        canvas: '#f3eee4',
        surface: '#fbf8f1',
        ink: '#241f17',
        muted: '#574e40',
        accent: '#1d4ed8',
      },
    ],
    barColor: '#fbf8f1',
  },
  {
    id: 'dim',
    name: 'Dim',
    hint: 'Mid grey instead of near black, with brighter text.',
    swatches: [
      {
        canvas: '#22262e',
        surface: '#2a2f39',
        ink: '#f0f3f8',
        muted: '#bfc7d3',
        accent: '#8fb4ff',
      },
    ],
    barColor: '#2a2f39',
  },
  {
    id: 'dark',
    name: 'Dark',
    hint: 'Near-black pages, light text.',
    swatches: [DARK],
    barColor: '#121722',
  },
];

export const themeSchema = z.enum(THEMES, { message: 'Choose a theme' });

/** A stored value read back as a theme, falling back to following the computer. */
export function asTheme(value: unknown): Theme {
  return (THEMES as readonly unknown[]).includes(value) ? (value as Theme) : 'system';
}

/** The `data-theme` attribute for the page's root, or none to follow the computer. */
export function themeAttribute(theme: Theme): Theme | undefined {
  return theme === 'system' ? undefined : theme;
}

const LIGHT_BAR = '#ffffff';
const DARK_BAR = '#121722';

/** The browser bar colour(s) for a theme: following the computer needs a light and a dark one. */
function barColors(theme: Theme, media: readonly string[] | undefined) {
  const chosen = THEME_OPTIONS.find((o) => o.id === theme)?.barColor;
  const within = (extra: string) =>
    media ? media.map((m) => `${m} and ${extra}`).join(', ') : extra;
  if (chosen) return [media ? { media: media.join(', '), color: chosen } : { color: chosen }];
  return [
    { media: within('(prefers-color-scheme: light)'), color: LIGHT_BAR },
    { media: within('(prefers-color-scheme: dark)'), color: DARK_BAR },
  ];
}

/**
 * The browser's title bar colours (N454): the phone's own theme first, on
 * phones only (N546), then the computer's. The first that matches is used.
 */
export function themeColors(
  theme: Theme,
  phoneTheme: Theme | undefined,
  phoneMedia: readonly string[],
): { media?: string; color: string }[] {
  return [...(phoneTheme ? barColors(phoneTheme, phoneMedia) : []), ...barColors(theme, undefined)];
}

/** Whether a theme is one of the dark ones (for the iPhone status bar). */
export function isDarkTheme(theme: Theme | undefined): boolean {
  return theme === 'dim' || theme === 'dark';
}
