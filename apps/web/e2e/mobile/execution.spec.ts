import { expect, type Page } from '@playwright/test';
import { signUpAndVerify, test, uniqueEmail } from '../fixtures';
import { expectNoSidewaysScroll } from './no-sideways-scroll';
import { startHolder } from './seed';

/**
 * Execution on a phone (mobile cockpit brief v0.2 §2.4; §4 checks 1 and 4):
 * cards in place of the tables (never both), a filled order readable from
 * its card (a refused attempt is not an order and stays off Orders, N649), filters in a sheet
 * driven by the same address, and run cards that open by tap.
 */

const BUYER = 'Earnings breakout on the S&P 500 with a trailing stop and a long name';
const TOO_BIG = 'Opening range breakout on large caps sized far past the order limit';

interface Row {
  legLabel: string;
  state: string;
  reason: string | null;
  strategyId: string;
}

/** Every order record; `unsent` keeps attempts refused before sending (N649). */
async function orders(page: Page, unsent = false): Promise<Row[]> {
  return (await (await page.request.get(`/api/v1/orders${unsent ? '?unsent=1' : ''}`)).json())
    .orders;
}

async function tallEnough(page: Page, scope: ReturnType<Page['locator']>) {
  for (const b of await scope.getByRole('button').all()) {
    if (!(await b.isVisible())) continue;
    const box = await b.boundingBox();
    expect(box!.height, `${await b.textContent()} height`).toBeGreaterThanOrEqual(44);
  }
}

test('Execution shows cards, filters in a sheet, and keeps refused attempts off Orders', async ({
  page,
  baseURL,
}) => {
  test.setTimeout(240_000);
  await signUpAndVerify(page, uniqueEmail('phone-exec'));
  const buyer = await startHolder(page, baseURL!, BUYER);
  await startHolder(page, baseURL!, TOO_BIG, 'DEMO-A', '1000000');
  await expect
    .poll(
      async () => {
        const rows = await orders(page, true);
        return [
          rows.some((o) => o.strategyId === buyer.strategyId && o.state === 'filled'),
          rows.some((o) => o.strategyId !== buyer.strategyId && o.reason),
        ];
      },
      { timeout: 90_000 },
    )
    .toEqual([true, true]);
  const refused = (await orders(page, true)).find(
    (o) => o.strategyId !== buyer.strategyId && o.reason,
  )!;
  // N649: an attempt refused before sending is not an order, so Orders leaves it out.
  expect((await orders(page)).some((o) => o.strategyId !== buyer.strategyId)).toBe(false);

  // Check 4: the filled order is readable from its card; no table is drawn.
  await page.goto('/execution/orders?date=all');
  const list = page.getByRole('list', { name: 'Orders' });
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await expect(page.locator('main table')).toHaveCount(0);
  const filled = list.getByRole('listitem').filter({ hasText: 'Filled at' });
  await expect(filled).toContainText('DEMO-A');
  await expect(filled).toContainText('Buy');
  await expect(list.getByRole('listitem').filter({ hasText: refused.reason! })).toHaveCount(0);
  // The order's full details are one tap away.
  await filled.getByRole('button', { name: /details$/ }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expectNoSidewaysScroll(page, { label: 'order details at 390' });
  await page.keyboard.press('Escape');

  // Check 1 on each tab, at 390 and 375.
  for (const path of [
    '/execution/orders?date=all',
    '/execution/strategies',
    '/execution/positions',
  ]) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(path);
    await expect(page.locator('[data-phone] ul, ul[data-phone]').first()).toBeVisible();
    await expectNoSidewaysScroll(page, { label: `${path} at 390` });
    await page.setViewportSize({ width: 375, height: 667 });
    await expectNoSidewaysScroll(page, { label: `${path} at 375` });
  }
  await page.setViewportSize({ width: 390, height: 844 });

  // The date presets are one row; a tap writes the same address as the desktop.
  await page.goto('/execution/orders');
  const dates = page.getByRole('group', { name: 'Date range' });
  await expect(dates).toBeVisible();
  await tallEnough(page, dates);
  await dates.getByRole('button', { name: 'All' }).click();
  await expect(page).toHaveURL(/[?&]date=all/);

  // Filters open in a sheet; choosing a strategy filters by the same parameter.
  await page.getByRole('button', { name: /^Filters/ }).click();
  const sheet = page.getByRole('dialog', { name: 'Filters' });
  await expect(sheet).toBeVisible();
  await sheet.getByLabel('Strategy').selectOption(buyer.strategyId);
  await expect(page).toHaveURL(new RegExp(`[?&]strategy=${buyer.strategyId}`));
  await tallEnough(page, sheet);
  // Instrument narrows as you type (N532); closing it leaves the filter off.
  const instrument = sheet.getByRole('button', { name: 'Instrument' });
  await instrument.click();
  const find = sheet.getByRole('searchbox', { name: 'Find instrument' });
  await find.fill('demo-a');
  await expect(sheet.getByRole('radio', { name: 'DEMO-A', exact: true })).toBeInViewport();
  await expect(sheet.getByRole('radio', { name: 'DEMO-B', exact: true })).toHaveCount(0);
  await instrument.click();
  await expect(find).toBeHidden();
  await sheet.getByRole('button', { name: 'Show results' }).click();
  await expect(sheet).toBeHidden();
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await expect(page.getByRole('list', { name: 'Active filters' })).toContainText(BUYER);

  // A desktop or notification link opens filtered here too.
  await page.goto(`/execution/orders?date=all&strategy=${buyer.strategyId}`);
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await expect(page.getByRole('list', { name: 'Active filters' })).toContainText(BUYER);

  // Runs: tapping a card opens its orders; a figure opens the orders behind it as cards.
  await page.goto('/execution/strategies');
  const runs = page.getByRole('list', { name: 'Strategies in execution' });
  await expect(runs.getByRole('listitem')).toHaveCount(2);
  await expect(page.locator('main table')).toHaveCount(0);
  const card = runs.getByRole('listitem', { name: new RegExp(BUYER) });
  await card.getByRole('button', { name: /active: show these orders$/ }).click();
  const detail = page.getByRole('dialog', { name: new RegExp(BUYER) });
  await expect(detail.getByRole('list', { name: /orders$/ })).toBeVisible();
  await expect(detail.locator('table')).toHaveCount(0);
  await detail.getByRole('button', { name: 'Close', exact: true }).click();
  await card.getByRole('button', { name: /^Show the orders of / }).click();
  await expect(page).toHaveURL(/\/execution\/orders\?.*runtime=/);
  await expect(list.getByRole('listitem')).toHaveCount(1);
  // A visible Back returns to the runs.
  await page.getByRole('button', { name: '← Back' }).click();
  await expect(page).toHaveURL(/\/execution\/strategies/);

  // Positions: a card per holding.
  await page.goto('/execution/positions');
  await expect(
    page.getByRole('list', { name: 'Positions' }).getByRole('listitem').first(),
  ).toContainText('DEMO-A');
});
