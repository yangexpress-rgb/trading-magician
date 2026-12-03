import { readFileSync } from 'node:fs';
import { PHONE_QUERY } from '@tm/ui';
import { describe, expect, it } from 'vitest';
import {
  buildPhoneThemes,
  OUTPUT,
  PHONE_MEDIA,
  STYLES,
} from '../../../packages/ui/scripts/phone-themes.mjs';
import {
  asPhoneAppearance,
  bottomBarVars,
  phoneAppearanceCss,
  phoneAppearanceSchema,
  phoneTextVars,
} from './phone-appearance';
import { asTextStyle, COLOR_IDS, COLORS, textStyleSchema, textStyleVars } from './text-style';
import { themeColors } from './theme';

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x! + 0.05) / (y! + 0.05);
}

// Every page, card and panel background: Light and Warm light, then Dark and Dim.
const LIGHT_BACKGROUNDS = ['#ffffff', '#f6f7f9', '#f0f2f5', '#fbf8f1', '#f3eee4', '#eee7da'];
const DARK_BACKGROUNDS = ['#0b0e14', '#121722', '#1a2130', '#22262e', '#2a2f39', '#333945'];

describe('text colours (N545)', () => {
  it('reads at 7:1 or better on every background of every theme', () => {
    for (const id of COLOR_IDS.filter((c) => c !== 'normal')) {
      for (const bg of LIGHT_BACKGROUNDS) {
        expect(contrast(COLORS[id].light, bg), `${id} on ${bg}`).toBeGreaterThanOrEqual(7);
      }
      for (const bg of DARK_BACKGROUNDS) {
        expect(contrast(COLORS[id].dark, bg), `${id} on ${bg}`).toBeGreaterThanOrEqual(7);
      }
    }
  });

  it('checks the backgrounds the themes really use', () => {
    const css = readFileSync(STYLES, 'utf8');
    for (const bg of [...LIGHT_BACKGROUNDS, ...DARK_BACKGROUNDS]) expect(css).toContain(bg);
  });

  it('sets a light and a dark shade for the colour roles only', () => {
    expect(textStyleVars({ content: { color: 'teal' }, ui: { color: 'normal' } })).toEqual({
      '--tm-pick-content-light': '#134e4a',
      '--tm-pick-content-dark': '#99f6e4',
    });
    expect(asTextStyle({ mono: { color: 'teal' }, prose: { color: 'plum' } })).toEqual({
      prose: { color: 'plum' },
    });
    expect(textStyleSchema.safeParse({ content: { color: 'red' } }).success).toBe(false);
  });
});

describe('appearance on phones (N546)', () => {
  it('keeps the phone themes file in step with styles.css', () => {
    expect(readFileSync(OUTPUT, 'utf8')).toBe(buildPhoneThemes(readFileSync(STYLES, 'utf8')));
    expect(PHONE_MEDIA.join(', ')).toBe(PHONE_QUERY);
  });

  it('writes out every phone choice, normal ones too, so they replace the computer’s', () => {
    expect(
      phoneTextVars({ ui: { font: 'system', size: 100 }, content: { color: 'normal' } }),
    ).toEqual({
      '--tm-font-ui': FONT_SYSTEM,
      '--tm-size-ui': '1',
      '--tm-pick-content-light': 'initial',
      '--tm-pick-content-dark': 'initial',
    });
  });

  it('applies the phone text on phones only, and nothing when nothing is set', () => {
    expect(phoneAppearanceCss({ textStyle: {} })).toBe('');
    expect(phoneAppearanceCss({ theme: 'dark', textStyle: { prose: { size: 120 } } })).toBe(
      `@media ${PHONE_QUERY}{html:root{--tm-size-prose:1.2 !important}}`,
    );
  });

  it('reads stored values, dropping the sidebar and anything unknown', () => {
    expect(
      asPhoneAppearance({
        theme: 'warm',
        textStyle: { sidebar: { size: 110 }, ui: { size: 120 } },
      }),
    ).toEqual({ theme: 'warm', textStyle: { ui: { size: 120 } } });
    expect(asPhoneAppearance({ theme: 'neon' })).toEqual({ textStyle: {} });
    expect(phoneAppearanceSchema.safeParse({ theme: 'neon', textStyle: {} }).success).toBe(false);
  });

  it('styles the bottom bar only where it differs from normal (N547)', () => {
    expect(bottomBarVars({ size: 120, color: 'teal', distance: 36 })).toEqual({
      '--tm-bar-size': '1.2',
      '--tm-bar-ink': 'light-dark(#134e4a, #99f6e4)',
      '--tm-bar-bottom': '36px',
    });
    expect(bottomBarVars({ size: 100, color: 'normal', distance: 15 })).toEqual({});
    expect(asPhoneAppearance({ textStyle: {}, bottomBar: { size: 100, distance: 0 } })).toEqual({
      textStyle: {},
      bottomBar: { distance: 0 },
    });
    expect(
      phoneAppearanceSchema.safeParse({ textStyle: {}, bottomBar: { distance: 7 } }).success,
    ).toBe(false);
  });

  it('gives the phone’s bar colour first, on phones only', () => {
    const phone = ['(max-width: 767.98px)', '(pointer: coarse) and (max-height: 500px)'];
    expect(themeColors('light', 'dark', phone)).toEqual([
      { media: phone.join(', '), color: '#121722' },
      { color: '#ffffff' },
    ]);
    expect(themeColors('dim', undefined, phone)).toEqual([{ color: '#2a2f39' }]);
    expect(themeColors('system', undefined, phone)).toEqual([
      { media: '(prefers-color-scheme: light)', color: '#ffffff' },
      { media: '(prefers-color-scheme: dark)', color: '#121722' },
    ]);
  });
});

const FONT_SYSTEM = "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif";
