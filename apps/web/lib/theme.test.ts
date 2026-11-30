import { describe, expect, it } from 'vitest';
import { asTheme, THEME_OPTIONS, THEMES, themeAttribute, themeSchema } from './theme';

describe('app themes (N454)', () => {
  it('offers every theme once, following the computer first', () => {
    expect(THEME_OPTIONS.map((o) => o.id)).toEqual([...THEMES]);
    expect(THEMES[0]).toBe('system');
  });

  it('accepts only known themes', () => {
    expect(themeSchema.safeParse('dim').success).toBe(true);
    expect(themeSchema.safeParse('purple').success).toBe(false);
  });

  it('reads unknown stored values as following the computer', () => {
    expect(asTheme('warm')).toBe('warm');
    expect(asTheme(null)).toBe('system');
    expect(asTheme('neon')).toBe('system');
  });

  it('sets no attribute when following the computer', () => {
    expect(themeAttribute('system')).toBeUndefined();
    expect(themeAttribute('dark')).toBe('dark');
  });
});
