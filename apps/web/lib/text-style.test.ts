import { describe, expect, it } from 'vitest';
import {
  asTextStyle,
  fontFor,
  FONTS,
  ROLE_INFO,
  normalFontFor,
  sizeFor,
  TEXT_ROLES,
  textStyleCss,
  textStyleSchema,
  textStyleVars,
} from './text-style';

describe('fonts and text sizes (N455)', () => {
  it('describes every role once, in order', () => {
    expect(ROLE_INFO.map((r) => r.id)).toEqual([...TEXT_ROLES]);
  });

  it('accepts listed fonts and sizes only', () => {
    expect(textStyleSchema.safeParse({ content: { font: 'verdana', size: 110 } }).success).toBe(
      true,
    );
    expect(textStyleSchema.safeParse({ content: { font: 'comic', size: 110 } }).success).toBe(
      false,
    );
    expect(textStyleSchema.safeParse({ content: { size: 103 } }).success).toBe(false);
  });

  it('reads stored values, dropping anything unknown', () => {
    expect(
      asTextStyle({ ui: { size: 120 }, heading: { font: 'nope' }, junk: { size: 90 } }),
    ).toEqual({ ui: { size: 120 } });
    expect(asTextStyle(null)).toEqual({});
  });

  it('falls back to each role’s normal font and 100%', () => {
    expect(fontFor({}, 'mono')).toBe('mono');
    expect(fontFor({}, 'content')).toBe('system');
    expect(sizeFor({}, 'prose')).toBe(100);
  });

  it('sets variables only for changed roles', () => {
    expect(textStyleCss({})).toBeUndefined();
    expect(textStyleVars({ mono: { font: 'mono', size: 100 } })).toEqual({});
    expect(textStyleVars({ ui: { size: 120 }, content: { font: 'georgia' } })).toEqual({
      '--tm-size-ui': '1.2',
      '--tm-font-content': FONTS.georgia.stack,
    });
  });

  it('lets the sidebar follow the Interface font until it has its own (N489)', () => {
    expect(normalFontFor({}, 'sidebar')).toBe('system');
    expect(fontFor({ ui: { font: 'georgia' } }, 'sidebar')).toBe('georgia');
    expect(textStyleVars({ ui: { font: 'georgia' }, sidebar: { font: 'georgia' } })).toEqual({
      '--tm-font-ui': FONTS.georgia.stack,
    });
    expect(
      textStyleVars({ ui: { font: 'georgia' }, sidebar: { font: 'system', size: 90 } }),
    ).toEqual({
      '--tm-font-ui': FONTS.georgia.stack,
      '--tm-font-sidebar': FONTS.system.stack,
      '--tm-size-sidebar': '0.9',
    });
    expect(asTextStyle({ sidebar: { size: 120 } })).toEqual({ sidebar: { size: 120 } });
  });
});
