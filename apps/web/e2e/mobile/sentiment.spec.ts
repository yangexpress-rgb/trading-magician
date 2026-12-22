import { expect } from '@playwright/test';
import { signUpAndVerify, test, uniqueEmail } from '../fixtures';

/**
 * On a phone the Sentiment tab's indices are one card each, fitting the
 * screen's width (N554); the desktop table is not rendered at all.
 */
test('the indices are cards on a phone, each within the screen', async ({ page }) => {
  await signUpAndVerify(page, uniqueEmail('phone-indices'));
  const strip = page.getByTestId('indices-strip');
  // The worker's first pass stores the figures from its Cboe stand-in.
  await expect(async () => {
    await page.goto('/research/sentiment');
    await expect(strip.locator('li[data-symbol="SPX"]').getByTestId('strip-last')).not.toHaveText(
      '—',
      { timeout: 3_000 },
    );
  }).toPass({ timeout: 60_000 });
  await expect(strip).toHaveAttribute('data-layout', 'cards');
  await expect(page.locator('table[data-testid="indices-strip"]')).toHaveCount(0);
  for (const symbol of ['SPX', 'NDX', 'VIX', 'F&G']) {
    const card = strip.locator(`li[data-symbol="${symbol}"]`);
    await expect(card.getByTestId('strip-as-of')).toBeVisible();
    await expect(card.getByTestId('range-52')).toHaveAttribute('data-at', /^[01]\.\d{3}$/);
    const box = (await card.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
  }
});

/** SPX and NDX, then VIX and F&G, at the top of the phone's Home (N688, N694), opening Sentiment. */
test('Home starts with an SPX, NDX, VIX and F&G block on a phone', async ({ page }) => {
  await signUpAndVerify(page, uniqueEmail('phone-home-indices'));
  await page.goto('/home');
  const block = page.getByTestId('home-indices');
  await expect(block).toBeVisible({ timeout: 30_000 });
  const order = await block
    .locator('[data-symbol]')
    .evaluateAll((els) => els.map((e) => e.getAttribute('data-symbol')));
  expect(order).toEqual(['SPX', 'NDX', 'VIX', 'F&G']);
  for (const symbol of order) {
    const card = block.locator(`[data-symbol="${symbol}"]`);
    await expect(card).toBeVisible();
    const box = (await card.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(390);
  }
  await expect(page.getByTestId('sidebar-indices')).toHaveCount(0);
  await block.locator('[data-symbol="SPX"]').click();
  await expect(page).toHaveURL(/\/research\/sentiment/);
});
