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
  await page.goto('/execution/orders');
  await expect(html).toHaveAttribute('data-theme', 'dim');

  await page.goto('/settings/profile');
  await page.getByText('Match my computer', { exact: true }).click();
  await expect(html).not.toHaveAttribute('data-theme');
  await page.waitForLoadState('networkidle');
  await page.reload();
  await expect(html).not.toHaveAttribute('data-theme');
});

// Fonts and text sizes (N455, ADR 0136): per text role, saved per person.
test('fonts and text sizes change at once, show the real size and survive a reload', async ({
  page,
}) => {
  await signUpAndVerify(page, uniqueEmail('text-style'));
  await page.goto('/settings/profile');
  const html = page.locator('html');
  const content = page.getByRole('listitem').filter({ hasText: 'Content and values' });
  await expect(content.getByText('Now: System, 14 px')).toBeVisible();

  await content.getByLabel('Font').selectOption('georgia');
  await content.getByLabel('Size').selectOption('120');
  await expect(content.getByText('Now: Georgia, 16.8 px')).toBeVisible();
  // The whole app: the interface size scales every rem.
  await page
    .getByRole('listitem')
    .filter({ hasText: 'Menus, tabs' })
    .getByLabel('Size (whole app)')
    .selectOption('110');
  await expect
    .poll(() => page.evaluate(() => getComputedStyle(document.documentElement).fontSize))
    .toBe('17.6px');

  await page.waitForLoadState('networkidle');
  await page.reload();
  await expect(html).toHaveAttribute('style', /--tm-size-content:\s*1\.2/);
  await expect(html).toHaveAttribute('style', /Georgia/);

  await page.getByRole('button', { name: 'Back to normal' }).click();
  await expect
    .poll(() => page.evaluate(() => getComputedStyle(document.documentElement).fontSize))
    .toBe('16px');
  await page.waitForLoadState('networkidle');
  await page.reload();
  await expect(html).not.toHaveAttribute('style');
});

// The sidebar's own font and size (N490): the Interface font until given its own.
test('the sidebar takes its own font and size', async ({ page }) => {
  await signUpAndVerify(page, uniqueEmail('sidebar-text'));
  await page.goto('/settings/profile');
  const sidebar = page.getByRole('listitem').filter({ hasText: 'The app name, the section links' });
  const link = page.getByRole('navigation', { name: 'Primary' }).getByRole('link', {
    name: 'Settings',
  });
  const fontSize = () => link.evaluate((el) => getComputedStyle(el).fontSize);
  await expect.poll(fontSize).toBe('14px');

  await sidebar.getByLabel('Font').selectOption('georgia');
  await sidebar.getByLabel('Size').selectOption('120');
  await expect.poll(fontSize).toBe('16.8px');
  await expect
    .poll(() => link.evaluate((el) => getComputedStyle(el).fontFamily))
    .toMatch(/Georgia/);
  await expect(sidebar.getByText('Now: Georgia, 16.8 px')).toBeVisible();
  // The rest of the interface is unchanged.
  await expect
    .poll(() => page.evaluate(() => getComputedStyle(document.documentElement).fontSize))
    .toBe('16px');

  await page.waitForLoadState('networkidle');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('style', /--tm-size-sidebar:\s*1\.2/);
  await expect.poll(fontSize).toBe('16.8px');
});
