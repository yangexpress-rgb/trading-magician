import { expect } from '@playwright/test';
import { signUpAndVerify, test, uniqueEmail } from './fixtures';

// N532: asset, instrument and symbol filters narrow their list as you type.

test('Orders Instrument filter narrows as you type and Enter picks the match', async ({ page }) => {
  await signUpAndVerify(page, uniqueEmail('instrument-filter'));
  await page.goto('/execution/orders');

  const bar = page.getByRole('search', { name: 'Filter' });
  await bar.getByRole('button', { name: 'Instrument' }).click();
  const panel = page.getByRole('dialog', { name: 'Instrument' });
  const find = panel.getByRole('searchbox', { name: 'Find instrument' });
  await expect(find).toBeFocused();
  await expect(panel.getByRole('radio', { name: 'DEMO-A', exact: true })).toBeVisible();

  await find.fill('demo-b');
  await expect(panel.getByRole('radio', { name: 'DEMO-B', exact: true })).toBeVisible();
  await expect(panel.getByRole('radio', { name: 'DEMO-BND', exact: true })).toBeVisible();
  await expect(panel.getByRole('radio', { name: 'DEMO-A', exact: true })).toHaveCount(0);

  // Enter takes the exact match.
  await find.press('Enter');
  await expect(panel).toHaveCount(0);
  await expect(page).toHaveURL(/[?&]asset=/);
  await expect(bar.getByRole('button', { name: 'Instrument: DEMO-B' })).toBeVisible();

  await bar.getByRole('button', { name: 'Remove the Instrument filter' }).click();
  await expect(page).not.toHaveURL(/[?&]asset=/);
});

test('Strategy Lab Asset filter always has a Find box', async ({ page }) => {
  await signUpAndVerify(page, uniqueEmail('asset-filter'));
  await page.goto('/strategy-lab');
  await page.getByRole('button', { name: 'Asset' }).click();
  const panel = page.getByRole('dialog', { name: 'Asset' });
  await panel.getByRole('searchbox', { name: 'Find asset' }).fill('demo-a');
  await expect(panel.getByRole('radio', { name: 'DEMO-A', exact: true })).toBeVisible();
  await expect(panel.getByRole('radio', { name: 'DEMO-B', exact: true })).toHaveCount(0);
});
