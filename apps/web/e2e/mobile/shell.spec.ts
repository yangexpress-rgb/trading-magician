import { expect, type Page } from '@playwright/test';
import { PASSWORD, signUpAndVerify, test, uniqueEmail } from '../fixtures';
import { expectNoSidewaysScroll } from './no-sideways-scroll';

/**
 * The phone shell (mobile cockpit brief v0.2 §2.1–2.2; §4 checks 1, 2 and 5
 * for the bar): a bottom bar replaces the sidebar strip, the installed app
 * skips the desktop tab host, and sign-in lands on Home.
 */

const bar = (page: Page) => page.getByRole('navigation', { name: 'Phone' });

async function expectTapTargets(page: Page, scope: ReturnType<Page['locator']>) {
  for (const el of await scope.locator('a, button').all()) {
    const box = await el.boundingBox();
    const name = (await el.textContent())?.trim();
    expect(box, `${name} has a box`).not.toBeNull();
    expect(box!.width, `${name} width`).toBeGreaterThanOrEqual(44);
    expect(box!.height, `${name} height`).toBeGreaterThanOrEqual(44);
  }
}

test('a bottom bar takes the navigation, one tap to each place', async ({ page }) => {
  await signUpAndVerify(page, uniqueEmail('phone-bar'));
  // The sidebar strip is gone; its header keeps the Paper badge in view.
  await expect(page.getByRole('navigation', { name: 'Primary' })).toBeHidden();
  await expect(page.locator('aside').getByText('Paper', { exact: true })).toBeVisible();
  await expect(bar(page)).toBeVisible();
  await expectTapTargets(page, bar(page));

  const tabs: [string, RegExp][] = [
    ['Home', /\/home$/],
    ['Strategies', /\/execution\/strategies$/],
    ['Orders', /\/execution\/orders/],
    ['Performance', /\/performance$/],
  ];
  for (const [name, url] of tabs) {
    await bar(page)
      .getByRole('link', { name: new RegExp(`^${name}`) })
      .click();
    await expect(page).toHaveURL(url);
    await expect(bar(page).getByRole('link', { name: new RegExp(`^${name}`) })).toHaveAttribute(
      'aria-current',
      'page',
    );
    // The bar names the page, so there is no tab strip above its content.
    if (name !== 'Home')
      await expect(
        page.getByRole('navigation', {
          name: name === 'Performance' ? 'Performance' : 'Execution',
        }),
      ).toBeHidden();
  }
  // The bar floats clear of the screen's bottom edge, as a rounded pill.
  const box = (await bar(page).boundingBox())!;
  expect(844 - (box.y + box.height)).toBeGreaterThanOrEqual(8);
  expect(box.x).toBeGreaterThanOrEqual(12);
  // 94.5% of the 390 − 24 px between the side margins (10% narrower, then 5% wider), centred (2026-12-05).
  expect(Math.round(box.width)).toBe(Math.round((390 - 24) * 0.945));
  expect(Math.round(box.x + box.width / 2)).toBe(195);

  // Everything else is under More, a sheet along the bottom.
  await bar(page).getByRole('button', { name: 'More' }).click();
  const more = page.getByRole('dialog', { name: 'More' });
  await expect(more).toBeVisible();
  for (const name of [
    'Cycles',
    'Positions',
    'Incidents',
    'Accounts',
    'Notifications',
    // Each Market tool on its own row (N553); Sentiment left the bar (N693).
    'Sentiment',
    'Watch list',
    'Price charts',
    'Option chain',
    'Stock screener',
    'Deals',
    'Patterns',
    'Theory Library',
    'Sharing',
    'Settings',
  ])
    await expect(more.getByRole('link', { name })).toBeVisible();
  // Help and Ask AI are Admin tabs now (N769).
  await expect(more.getByRole('link', { name: 'Help' })).toHaveCount(0);
  await expect(more.getByRole('link', { name: 'Ask AI' })).toHaveCount(0);
  await expect(more.getByRole('button', { name: 'Sign out' })).toBeVisible();
  await expectTapTargets(page, more);
  await expect(more.getByRole('link', { name: 'Market' })).toHaveCount(0);
  // Pattern Lab is the only home for patterns: one Patterns row, no Market Patterns tool (Dec 17 2026, N753).
  await expect(more.getByRole('link', { name: 'Patterns', exact: true })).toHaveCount(1);
  // Running strategies are on the bar now (N693).
  await expect(more.getByRole('link', { name: 'Running strategies' })).toHaveCount(0);
  await more.getByRole('link', { name: 'Sentiment' }).click();
  await expect(page).toHaveURL(/\/research\/sentiment$/);
  await expect(page.getByRole('navigation', { name: 'Tools' })).toBeHidden();
  await bar(page).getByRole('button', { name: 'More' }).click();
  await more.getByRole('link', { name: 'Positions' }).click();
  await expect(page).toHaveURL(/\/execution\/positions$/);
  await expect(more).toBeHidden();
  // Cycles, one record per cycle (cycle-records brief v0.2 §3.3), is under More too.
  await bar(page).getByRole('button', { name: 'More' }).click();
  await more.getByRole('link', { name: 'Cycles' }).click();
  await expect(page).toHaveURL(/\/execution\/cycles$/);
  await expect(
    page.getByRole('list', { name: 'Cycles' }).or(page.getByText('No cycles', { exact: true })),
  ).toBeVisible();
  await expectNoSidewaysScroll(page, { label: 'Cycles' });

  // Home fits the phone.
  await bar(page).getByRole('link', { name: /^Home/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Home' })).toHaveCount(1);
  await expectNoSidewaysScroll(page, { label: 'Home' });

  // Turned sideways (844 × 390), it is still the phone layout.
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(bar(page)).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Primary' })).toBeHidden();
});

test('the installed app skips the desktop tab host on a phone', async ({ page }) => {
  await page.addInitScript(() => {
    (window as Window & { __tmAppMode?: boolean }).__tmAppMode = true;
  });
  await signUpAndVerify(page, uniqueEmail('phone-app'));
  // A page stays itself instead of moving into /tabs.
  await page.goto('/performance');
  await page.waitForLoadState('networkidle');
  await expect(page).toHaveURL(/\/performance$/);
  await expect(page.getByRole('tablist', { name: 'Open tabs' })).toHaveCount(0);
  // The start address (/tabs) opens Home, or the page it was asked to open.
  await page.goto('/tabs');
  await expect(page).toHaveURL(/\/home$/);
  await page.goto('/tabs?open=%2Fexecution%2Forders');
  await expect(page).toHaveURL(/\/execution\/orders/);
  await expect(bar(page)).toBeVisible();
});

test('signing in on a phone lands on Home; / leads there too', async ({ page }) => {
  const email = uniqueEmail('phone-sign-in');
  await signUpAndVerify(page, email);
  await page.goto('/');
  await expect(page).toHaveURL(/\/home$/);
  await bar(page).getByRole('button', { name: 'More' }).click();
  await page
    .getByRole('dialog', { name: 'More' })
    .getByRole('button', { name: 'Sign out' })
    .click();
  await expect(page).toHaveURL(/\/sign-in$/);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(PASSWORD);
  // Fields are 16 px on phones, so iOS does not zoom into them (§2.5).
  expect(
    await page.getByLabel('Email').evaluate((el) => parseFloat(getComputedStyle(el).fontSize)),
  ).toBeGreaterThanOrEqual(16);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/home$/);
});
