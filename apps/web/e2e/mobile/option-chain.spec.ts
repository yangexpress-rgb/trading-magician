import { expect } from '@playwright/test';
import { signUpAndVerify, test, uniqueEmail } from '../fixtures';
import { expectNoSidewaysScroll } from './no-sideways-scroll';

/**
 * Research › Option chain on a phone (option chain brief v0.2 §5, §6 check 5,
 * N563): the Calls / Puts toggle is the mechanism. Without a side in the
 * address a phone opens on one side plus the strike column. One side is still
 * wider than a phone, so the table pans inside its own box with the strike
 * column pinned; nothing else on the page scrolls sideways.
 */

const FAKE_KEY_ID = 'PKFAKEKEYID000000001';
const FAKE_SECRET = 'fake-secret-key-for-tests-only-0001';

test('opens one side plus the strike, and switches sides', async ({ page }) => {
  await signUpAndVerify(page, uniqueEmail('phone-chain'));
  await page.goto('/settings/data-feeds');
  await page.getByRole('button', { name: 'Add a feed', exact: true }).click();
  const prices = page.getByRole('dialog', { name: 'Add a data feed' });
  await prices.getByLabel('Provider').selectOption({ label: 'Alpaca' });
  await prices.getByLabel('Name', { exact: true }).fill('Alpaca prices');
  await prices.getByLabel('API key ID').fill(FAKE_KEY_ID);
  await prices.getByLabel('Secret key').fill(FAKE_SECRET);
  await prices.getByRole('button', { name: 'Add feed' }).click();
  await expect(prices).toBeHidden();
  await page.getByRole('button', { name: 'Add an options data feed' }).click();
  const add = page.getByRole('dialog', { name: 'Add an options data feed' });
  await add.getByRole('button', { name: 'Add feed' }).click();
  await expect(add).toBeHidden();

  await page.goto('/research/options');
  await page.getByRole('button', { name: /option chain/ }).click();
  const search = page.getByLabel('Search by ticker or company name');
  await search.fill('ztsta');
  await search.press('Enter');
  const table = page.getByRole('region', { name: /^ZTSTA options expiring / });
  await expect(table).toBeVisible({ timeout: 30_000 });
  const heads = table.getByRole('row').nth(1).getByRole('columnheader');
  await expect(heads).toHaveCount(10);
  await expect(heads.last()).toHaveText('Strike');
  await expect(
    page.getByRole('group', { name: 'Show' }).getByRole('button', { name: 'Calls', exact: true }),
  ).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('spot-divider')).toBeVisible();
  // The strike column is pinned in view at the right edge while the calls pan.
  const strike = table.locator('tbody th[scope="row"]').first();
  const box = await table.locator('.option-chain-box').boundingBox();
  const cell = await strike.boundingBox();
  expect(Math.abs(cell!.x + cell!.width - (box!.x + box!.width))).toBeLessThan(3);
  await expectNoSidewaysScroll(page, { allow: ['.option-chain-box'] });

  await page
    .getByRole('group', { name: 'Show' })
    .getByRole('button', { name: 'Puts', exact: true })
    .click();
  await expect(heads).toHaveCount(10);
  await expect(heads.first()).toHaveText('Strike');
  await expect(page).toHaveURL(/side=puts/);
  await expectNoSidewaysScroll(page, { allow: ['.option-chain-box'] });
  if (process.env.TM_PRINT_SCREENSHOTS)
    await page.screenshot({ path: 'test-results/option-chain-phone.png', fullPage: true });
});
