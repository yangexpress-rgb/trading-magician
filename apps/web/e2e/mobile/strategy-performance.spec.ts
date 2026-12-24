import { expect, type Page } from '@playwright/test';
import { signUpAndVerify, test, uniqueEmail } from '../fixtures';
import { expectNoSidewaysScroll } from './no-sideways-scroll';
import { startHolder } from './seed';

/**
 * The strategy page, Stop and Performance on a phone (mobile cockpit brief
 * v0.2 §2.5, §2.4; §4 checks 1 and 5): the run card comes first, the Stop
 * dialog is a sheet that fits without scrolling with full-size targets, and
 * Performance's tables stack instead of panning sideways.
 */

const NAME = 'Earnings breakout on the S&P 500 with a trailing stop and a long name';

async function fullSize(page: Page, scope: ReturnType<Page['locator']>, what: string) {
  for (const el of await scope.locator('button, a[href], label:has(input[type=checkbox])').all()) {
    if (!(await el.isVisible())) continue;
    const box = await el.boundingBox();
    const name = (await el.textContent())?.trim();
    expect(box!.height, `${what}: ${name} height`).toBeGreaterThanOrEqual(44);
    expect(box!.width, `${what}: ${name} width`).toBeGreaterThanOrEqual(44);
  }
}

test('the strategy page leads with its run, and Stop fits a phone', async ({ page, baseURL }) => {
  test.setTimeout(180_000);
  await signUpAndVerify(page, uniqueEmail('phone-stop'));
  const { strategyId } = await startHolder(page, baseURL!, NAME);
  await expect
    .poll(
      async () =>
        (await (await page.request.get('/api/v1/positions')).json()).positions.length as number,
      { timeout: 90_000 },
    )
    .toBe(1);

  await page.goto(`/strategy-lab/${strategyId}`);
  const runCard = page.getByRole('list', { name: "This strategy's runs" });
  await expect(runCard).toContainText('Holds Long 20 DEMO-A');
  await expect(runCard).toContainText('Equity');
  // The run comes before the rules.
  const cardTop = (await runCard.boundingBox())!.y;
  const rulesTop = (await page.locator('section#strategy').boundingBox())!.y;
  expect(cardTop).toBeLessThan(rulesTop);

  for (const size of [
    { width: 390, height: 844 },
    { width: 375, height: 667 },
  ]) {
    await page.setViewportSize(size);
    await page.getByRole('button', { name: 'Stop execution' }).click();
    const dialog = page.getByRole('dialog', { name: 'Stop execution?' });
    await expect(dialog).toBeVisible();
    // Check 5: no scrolling inside the sheet, the cancel choice in view, targets ≥ 44.
    const fits = await dialog.evaluate((d) => d.scrollHeight <= d.clientHeight);
    expect(fits, `Stop fits at ${size.width} × ${size.height}`).toBe(true);
    await expect(dialog.getByLabel("Cancel this strategy's working orders")).toBeInViewport();
    // N828: the run's holding and the close choice beside it, in view without scrolling.
    await expect(dialog.getByTestId('stop-positions')).toContainText('Long 20 × DEMO-A');
    await expect(dialog.getByLabel('Sell to close now (market order)')).toBeInViewport();
    await expect(dialog.getByRole('button', { name: 'Stop, leave it open' })).toBeInViewport();
    await fullSize(page, dialog, `Stop at ${size.width}`);
    // A sheet along the bottom edge, full width.
    const box = (await dialog.boundingBox())!;
    expect(Math.round(box.x)).toBe(0);
    expect(Math.round(box.width)).toBe(size.width);
    expect(Math.round(box.y + box.height)).toBe(size.height);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();
  }
  // The bar's targets too.
  await fullSize(page, page.getByRole('navigation', { name: 'Phone' }), 'bar');
});

test('Performance tables stack on a phone; nothing scrolls sideways', async ({ page, baseURL }) => {
  test.setTimeout(180_000);
  await signUpAndVerify(page, uniqueEmail('phone-perf'));
  await startHolder(page, baseURL!, NAME);
  await expect
    .poll(
      async () =>
        (await (await page.request.get('/api/v1/positions')).json()).positions.length as number,
      { timeout: 90_000 },
    )
    .toBe(1);

  await page.goto('/performance');
  // A phone opens Contribution by strategy as cards (N548), the figures label over value.
  const cards = page.getByRole('list', { name: 'Contribution by strategy' });
  await expect(cards).toContainText(NAME, { timeout: 30_000 });
  await expect(
    cards.getByRole('listitem').first().getByText('Return on peak capital'),
  ).toBeVisible();
  await expectNoSidewaysScroll(page, { label: 'Performance cards at 390' });
  // Table brings the stacked table back, and stays chosen.
  await page.getByRole('button', { name: 'Table', exact: true }).click();
  const contribution = page.getByRole('table', { name: 'Contribution by strategy' });
  await expect(contribution).toContainText(NAME);
  await expect(cards).toHaveCount(0);
  await expect(contribution).toHaveAttribute('data-phone-table', '');
  // Each cell is led by its column's name.
  await expect(contribution.locator('tbody td[data-label="Strategy"]').first()).toBeVisible();
  // Stacked for real: rows and cells are blocks, and the header row is out of sight.
  expect(
    await contribution
      .locator('tbody td')
      .first()
      .evaluate((e) => getComputedStyle(e).display),
  ).toBe('block');
  expect((await contribution.locator('thead').boundingBox())?.width ?? 0).toBeLessThanOrEqual(1);
  // Its filters are in a sheet, so the figures come first.
  await expect(page.getByRole('form', { name: 'Performance filters' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Filters' }).click();
  const sheet = page.getByRole('dialog', { name: 'Filters' });
  await expect(sheet.getByLabel('From')).toBeVisible();
  await sheet.getByRole('button', { name: 'Show results' }).click();
  await expect(sheet).toBeHidden();
  await expectNoSidewaysScroll(page, { label: 'Performance at 390' });
  await page.setViewportSize({ width: 375, height: 667 });
  await expectNoSidewaysScroll(page, { label: 'Performance at 375' });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/performance/accounts');
  await expect(page.getByRole('main')).toContainText(/account/i);
  await expectNoSidewaysScroll(page, { label: 'Accounts at 390' });
  await page.setViewportSize({ width: 375, height: 667 });
  await expectNoSidewaysScroll(page, { label: 'Accounts at 375' });
});
