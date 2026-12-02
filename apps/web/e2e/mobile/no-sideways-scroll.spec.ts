import { expect, test } from '@playwright/test';
import { expectNoSidewaysScroll, sidewaysScrollers } from './no-sideways-scroll';

/**
 * The phone-overflow check itself (mobile cockpit brief v0.2 §4, check 1),
 * on fixed pages, so later phone checks can rely on it.
 */

const page390 = (body: string) =>
  `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
  <style>body{margin:0;font:16px system-ui} main{padding:16px}</style><body><main>${body}</main></body>`;

const WIDE_TABLE = `<div class="table-box" style="overflow-x:auto"><table><tr>${'<td>A long column of figures</td>'.repeat(8)}</tr></table></div>`;

test('runs at the phone viewport', async ({ page }) => {
  await page.setContent(page390('<p>Hello</p>'));
  expect(page.viewportSize()).toEqual({ width: 390, height: 844 });
  expect(await page.evaluate(() => window.matchMedia('(pointer: coarse)').matches)).toBe(true);
});

test('passes a page that fits', async ({ page }) => {
  await page.setContent(
    page390('<p>Equity $123,456.78</p><table><tr><td>A</td><td>B</td></tr></table>'),
  );
  await expectNoSidewaysScroll(page);
});

test('catches a table that pans inside its own box, though the page fits', async ({ page }) => {
  await page.setContent(page390(WIDE_TABLE));
  // The old check: the page itself is no wider than the screen.
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    ),
  ).toBe(false);
  const found = await sidewaysScrollers(page);
  expect(found).toHaveLength(1);
  expect(found[0]!.element).toContain('div.table-box');
});

test('catches a page wider than the screen', async ({ page }) => {
  await page.setContent(page390('<div style="width:600px">Too wide</div>'));
  const found = await sidewaysScrollers(page);
  expect(found.map((f) => f.element)).toContain('page');
});

test('skips allowed charts and hidden boxes', async ({ page }) => {
  await page.setContent(
    page390(
      `<figure class="price-chart" style="overflow-x:auto"><div style="width:900px">chart</div></figure>
       <div style="display:none">${WIDE_TABLE}</div>`,
    ),
  );
  await expectNoSidewaysScroll(page, { allow: ['.price-chart'] });
});
