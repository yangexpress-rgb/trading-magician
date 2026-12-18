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
  await expect(content.getByText('Now: Georgia, 16.80 px')).toBeVisible();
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
  await expect(sidebar.getByText('Now: Georgia, 16.80 px')).toBeVisible();
  // The rest of the interface is unchanged.
  await expect
    .poll(() => page.evaluate(() => getComputedStyle(document.documentElement).fontSize))
    .toBe('16px');

  await page.waitForLoadState('networkidle');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('style', /--tm-size-sidebar:\s*1\.2/);
  await expect.poll(fontSize).toBe('16.8px');
});

// Text colours (N545, ADR 0150): a darker shade in the light themes, a lighter one in the dark.
test('a text colour applies at once in a shade that suits the theme', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await signUpAndVerify(page, uniqueEmail('text-color'));
  await page.goto('/settings/profile');
  const content = page.getByRole('listitem').filter({ hasText: 'Content and values' });
  const sample = content.locator('.text-content');
  const color = () => sample.evaluate((el) => getComputedStyle(el).color);
  await expect.poll(color).toBe('rgb(30, 58, 95)');

  await content.getByLabel('Colour').selectOption('teal');
  await expect.poll(color).toBe('rgb(19, 78, 74)');
  await page.getByText('Dark', { exact: true }).click();
  await expect.poll(color).toBe('rgb(153, 246, 228)');

  await page.waitForLoadState('networkidle');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('style', /--tm-pick-content-dark:\s*#99f6e4/);
});

// Appearance on phones (N546, ADR 0150): its own theme and text, on phones only.
test('the phone keeps its own theme and text sizes and leaves computers alone', async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: 390, height: 844 });
  await signUpAndVerify(page, uniqueEmail('phone-look'));
  await page.goto('/settings/profile');
  const html = page.locator('html');
  const background = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  const rootSize = () => page.evaluate(() => getComputedStyle(document.documentElement).fontSize);

  // On a phone the Appearance card opens on the phone's settings.
  await expect(page.getByRole('button', { name: 'Phone', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await page
    .getByRole('group', { name: 'Theme on phones' })
    .getByText('Dark', { exact: true })
    .click();
  await expect(html).toHaveAttribute('data-phone-theme', 'dark');
  await expect.poll(background).toBe('rgb(11, 14, 20)');
  await page
    .getByRole('listitem')
    .filter({ hasText: 'Menus, tabs' })
    .getByLabel('Size (whole app)')
    .selectOption('120');
  await expect.poll(rootSize).toBe('19.2px');

  // The bottom bar's own size, colour and distance from the edge (N547).
  await page.getByLabel('Text and icon size').selectOption('120');
  await page.locator('select[name="bar-color"]').selectOption('teal');
  await page.getByLabel('Distance from bottom edge').selectOption('36');
  const bar = page.getByRole('navigation', { name: 'Phone' });
  const label = bar.getByRole('link', { name: 'Strategies' });
  await expect.poll(() => bar.evaluate((el) => getComputedStyle(el).bottom)).toBe('36px');
  await expect.poll(() => label.evaluate((el) => getComputedStyle(el).fontSize)).toBe('13.2px');
  await expect
    .poll(() => label.evaluate((el) => getComputedStyle(el).color))
    .toBe('rgb(153, 246, 228)');

  await page.waitForLoadState('networkidle');
  await page.reload();
  await expect.poll(() => bar.evaluate((el) => getComputedStyle(el).bottom)).toBe('36px');
  await expect(html).toHaveAttribute('data-phone-theme', 'dark');
  await expect.poll(background).toBe('rgb(11, 14, 20)');
  await expect.poll(rootSize).toBe('19.2px');

  // The same account on a computer screen: the normal light look, normal size.
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect.poll(background).toBe('rgb(246, 247, 249)');
  await expect.poll(rootSize).toBe('16px');
  await expect(html).not.toHaveAttribute('data-theme');
});
