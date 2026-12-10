import AxeBuilder from '@axe-core/playwright';
import { expect, type Page } from '@playwright/test';
import { signUpAndVerify, test, uniqueEmail } from './fixtures';

/**
 * The ticker pop-up (N659, ADR 0180): pressing a ticker opens its chart, news
 * and company profile over the page, and closing it leaves the page as it
 * was. Prices and news come from the fake Alpaca, the profile from the fake
 * SEC EDGAR.
 */

const FAKE_KEY_ID = 'PKFAKEKEYID000000001';
const FAKE_SECRET = 'fake-secret-key-for-tests-only-0001';

async function addFeeds(page: Page) {
  await page.goto('/settings/data-feeds');
  await page.getByRole('button', { name: 'Add a feed', exact: true }).click();
  const prices = page.getByRole('dialog', { name: 'Add a data feed' });
  await prices.getByLabel('Provider').selectOption({ label: 'Alpaca' });
  await prices.getByLabel('Name', { exact: true }).fill('Alpaca prices');
  await prices.getByLabel('API key ID').fill(FAKE_KEY_ID);
  await prices.getByLabel('Secret key').fill(FAKE_SECRET);
  await prices.getByRole('button', { name: 'Add feed' }).click();
  await expect(prices).toBeHidden();
  await page.getByRole('button', { name: 'Add a company data feed' }).click();
  const company = page.getByRole('dialog', { name: 'Add a company data feed' });
  await company.getByLabel('Contact email').fill('research@example.test');
  await company.getByRole('button', { name: 'Add feed' }).click();
  await expect(company).toBeHidden();
}

test('a ticker opens its chart, news and profile, and closing goes back', async ({
  page,
  baseURL,
}) => {
  await signUpAndVerify(page, uniqueEmail('ticker-popup'));
  await addFeeds(page);

  // A strategy that trades ZTSTA lists it in Strategy Lab's Assets column.
  const created = await (
    await page.request.post('/api/v1/strategies', {
      data: { name: 'Ticker pop-up check' },
      headers: { origin: baseURL! },
    })
  ).json();
  await page.goto(`/strategy-lab/${created.id}`);
  await page.getByRole('button', { name: '+ Add Entry order' }).click();
  const leg = page.getByRole('region', { name: 'Entry leg 1', exact: true });
  const picker = leg.getByLabel('Instrument', { exact: true });
  await picker.selectOption({ label: 'Another stock, ETF or index…' });
  await leg.getByLabel('Symbol or company name').fill('ztsta');
  await leg.getByRole('button', { name: 'Use', exact: true }).click();
  await expect(picker.locator('option:checked')).toContainText('ZTSTA', { timeout: 20_000 });
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.locator('#save-state')).toHaveText('All changes saved');

  await page.goto('/strategy-lab');
  const row = page.getByRole('row', { name: /Ticker pop-up check/ });
  const ticker = row.getByRole('button', { name: 'ZTSTA', exact: true });
  await ticker.click();
  const popup = page.getByRole('dialog', { name: 'ZTSTA' });
  await expect(popup).toBeVisible();
  await expect(page).toHaveURL(/\/strategy-lab$/);

  // Chart first, from the price feed.
  await expect(popup.getByText('Prices from Alpaca prices')).toBeVisible({ timeout: 20_000 });
  await expect(popup.getByRole('group', { name: 'Range' })).toBeVisible();

  // News from the same Alpaca feed.
  await popup.getByRole('button', { name: 'News', exact: true }).click();
  await expect(popup.getByRole('link', { name: 'ZTSTA shares move on test news' })).toBeVisible({
    timeout: 20_000,
  });
  await expect(popup.getByText('News from Alpaca prices')).toBeVisible();

  // The company profile, from SEC EDGAR.
  await popup.getByRole('button', { name: 'Profile', exact: true }).click();
  const profile = popup.getByRole('region', { name: 'ZTSTA profile' });
  await expect(profile.getByText('Test Alpha Inc.', { exact: true })).toBeVisible({
    timeout: 20_000,
  });

  const scan = await new AxeBuilder({ page }).include('dialog[open]').analyze();
  expect(scan.violations).toEqual([]);

  // Closing leaves the page as it was.
  await popup.getByRole('button', { name: 'Close pop-up' }).click();
  await expect(popup).toBeHidden();
  await expect(row).toBeVisible();

  // Escape closes it too.
  await ticker.click();
  await expect(popup).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(popup).toBeHidden();
});
