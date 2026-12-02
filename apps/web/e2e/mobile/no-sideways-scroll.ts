import { expect, type Page } from '@playwright/test';

/**
 * Phone check 1 (mobile cockpit brief v0.2 §4): nothing scrolls sideways.
 *
 * Checking the page width alone is not enough: a table inside an
 * `overflow-x-auto` box pans sideways while the page itself never gets wider.
 * So this fails when the page is wider than the viewport, or when any element
 * inside `main` (and the phone bar, when present) can scroll horizontally.
 * Charts are the one allowed exception, passed by name in `allow`.
 */
export interface SidewaysScroll {
  /** A short description of the element: tag, id, classes and its first words. */
  element: string;
  scrollWidth: number;
  clientWidth: number;
}

export async function sidewaysScrollers(
  page: Page,
  { allow = [] }: { allow?: readonly string[] } = {},
): Promise<SidewaysScroll[]> {
  // The screen's width, not window.innerWidth: a phone browser widens its layout
  // to fit content that is too wide, so innerWidth grows with the problem.
  const screenWidth = page.viewportSize()?.width ?? 0;
  return page.evaluate(
    ([allowed, width]) => {
      const out: SidewaysScroll[] = [];
      const doc = document.documentElement;
      if (doc.scrollWidth > width + 1) {
        out.push({ element: 'page', scrollWidth: doc.scrollWidth, clientWidth: width });
      }
      const roots = Array.from(document.querySelectorAll('main, [data-phone-bar]'));
      for (const root of roots) {
        for (const el of Array.from(root.querySelectorAll<HTMLElement>('*'))) {
          if (allowed.some((sel) => el.closest(sel))) continue;
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') continue;
          const scrolls = ['auto', 'scroll'].includes(style.overflowX);
          if (!scrolls || el.scrollWidth <= el.clientWidth + 1) continue;
          const cls = typeof el.className === 'string' ? el.className.split(/\s+/).slice(0, 4) : [];
          const words = (el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 40);
          out.push({
            element: `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${cls.length ? `.${cls.join('.')}` : ''} "${words}"`,
            scrollWidth: el.scrollWidth,
            clientWidth: el.clientWidth,
          });
        }
      }
      return out;
    },
    [allow, screenWidth] as const,
  );
}

/** Fails, listing each element, when anything on the page scrolls sideways. */
export async function expectNoSidewaysScroll(
  page: Page,
  options: { allow?: readonly string[]; label?: string } = {},
): Promise<void> {
  const found = await sidewaysScrollers(page, options);
  expect(found, `scrolls sideways${options.label ? ` on ${options.label}` : ''}`).toEqual([]);
}
