import { expect } from '@playwright/test';
import { signUpAndVerify, test, uniqueEmail } from './fixtures';

// App colour themes (N454, ADR 0135): chosen in Settings > Profile, saved per person.
test('a chosen theme applies at once, survives a reload and holds over the computer setting', async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await signUpAndVerify(page, uniqueEmail('theme'));
  const html = page.locator('html');
  await expect(html).not.toHaveAttribute('data-theme');

  await page.goto('/settings/profile');
  const appearance = page.getByRole('region', { name: 'Appearance' });
  await appearance.getByText('Warm light', { exact: true }).click();
  await expect(html).toHaveAttribute('data-theme', 'warm');
  await expect(appearance.getByRole('radio', { name: /Warm light/ })).toBeChecked();
  // The computer is dark, but the page is the warm light palette.
  await expect
    .poll(() => page.evaluate(() => getComputedStyle(document.body).backgroundColor))
    .toBe('rgb(243, 238, 228)');

  await appearance.getByText('Dim', { exact: true }).click();
  await expect(html).toHaveAttribute('data-theme', 'dim');
  await page.waitForLoadState('networkidle');
  await page.goto('/orders');
  await expect(html).toHaveAttribute('data-theme', 'dim');

  await page.goto('/settings/profile');
  await page.getByText('Match my computer', { exact: true }).click();
  await expect(html).not.toHaveAttribute('data-theme');
  await page.waitForLoadState('networkidle');
  await page.reload();
  await expect(html).not.toHaveAttribute('data-theme');
});
