import AxeBuilder from '@axe-core/playwright';
import { expect } from '@playwright/test';
import { openSection, openStockPicker } from './research-helpers';
import { signUpAndVerify, test, uniqueEmail } from './fixtures';

/**
 * Research › Options (options data brief v2 §10 item 8, ADR 0048): with the
 * options feed on, a real stock's page shows the figures row, the charts and
 * the app's computed chain, and the price chart gains the expected-move cone.
 * The test worker's CBOE is a local fake that prices a smile around 20%.
 */

const FAKE_KEY_ID = 'PKFAKEKEYID000000001';
const FAKE_SECRET = 'fake-secret-key-for-tests-only-0001';

test('shows a stock’s options figures, charts and computed chain', async ({ page }) => {
  await signUpAndVerify(page, uniqueEmail('options-research'));
  await page.goto('/settings/data-feeds');
  await page.getByRole('button', { name: 'Add a feed', exact: true }).click();
  const prices = page.getByRole('dialog', { name: 'Add a data feed' });
  await prices.getByLabel('Provider').selectOption({ label: 'Alpaca' });
  await prices.getByLabel('Name', { exact: true }).fill('Alpaca prices');
  await prices.getByLabel('API key ID').fill(FAKE_KEY_ID);
  await prices.getByLabel('Secret key').fill(FAKE_SECRET);
  await prices.getByRole('button', { name: 'Add feed' }).click();
  await expect(prices).toBeHidden();

  // Without the options feed, the section says how to get it.
  await page.goto('/research');
  await openStockPicker(page);
  const search = page.getByLabel('Search by ticker or company name');
  await search.fill('ztsta');
  await search.press('Enter');
  const options = page.getByRole('region', { name: 'Options' });
  await openSection(page, 'Options');
  await expect(options.getByText('Alpaca OPRA options (daily) is free')).toBeVisible({
    timeout: 15_000,
  });

  await page.goto('/settings/data-feeds');
  await page.getByRole('button', { name: 'Add an options data feed' }).click();
  const add = page.getByRole('dialog', { name: 'Add an options data feed' });
  await add.getByRole('button', { name: 'Add feed' }).click();
  await expect(add).toBeHidden();

  await page.goto('/research');
  await openStockPicker(page);
  await search.fill('ztsta');
  await search.press('Enter');
  await openSection(page, 'Options');
  await expect(options.getByTestId('options-figures')).toBeVisible({ timeout: 30_000 });
  const iv30 = options.getByTestId('options-figures').locator('div', { hasText: /^IV30/ });
  await expect(iv30.getByRole('definition')).toHaveText(/^\d+\.\d\d%$/);
  await expect(options.getByText(/Chain at .* ET/)).toBeVisible();
  await expect(options.getByText('Options from Alpaca OPRA options (daily)')).toBeVisible();
  await expect(options.getByRole('figure', { name: /IV smile/ })).toBeVisible();
  await expect(options.getByRole('figure', { name: 'Open interest by strike' })).toBeVisible();

  // The chain table moved to the Option chain tool (N563): the section links to it.
  await expect(options).not.toContainText(/\bBid\b|\bAsk\b/);
  const toChain = options.getByRole('link', { name: /^Open the ZTSTA option chain for / });
  await expect(toChain).toBeVisible();
  const chainHref = await toChain.getAttribute('href');
  expect(chainHref).toMatch(/^\/research\/options\?instrument=.+&expiry=\d{4}-\d{2}-\d{2}$/);

  // The expected-move cone on daily bars.
  await page.getByRole('button', { name: 'Show it on 3 months of daily bars' }).click();
  await expect(page.getByTestId('expected-move-cone')).toBeVisible({ timeout: 15_000 });

  const scan = await new AxeBuilder({ page }).analyze();
  expect(scan.violations).toEqual([]);

  // Research › Option chain (option chain brief v0.2 §2–§4, N563): the two-sided format.
  await page.goto(chainHref!);
  await expect(page.getByRole('heading', { name: /option chain$/, level: 2 })).toBeVisible();
  const expiry = new URL(chainHref!, 'http://x').searchParams.get('expiry')!;
  const table = page.getByRole('region', { name: `ZTSTA options expiring ${expiry}` });
  await expect(table).toBeVisible({ timeout: 30_000 });
  await expect(table.getByText(/^\d+ DTE$/)).toBeVisible();
  const side = [
    'Open int',
    'Volume',
    'Distance',
    'Bid × Ask',
    'Theo price',
    'IV',
    'Breakeven',
    'Gamma',
    'Delta',
  ];
  await expect(table.getByRole('row').nth(1).getByRole('columnheader')).toHaveText([
    ...[...side].reverse(),
    'Strike',
    ...side,
  ]);
  // The feed's quotes appear where usable, as "bid × ask" to the cent.
  await expect(table.getByRole('cell', { name: /^\d+\.\d\d × \d+\.\d\d$/ }).first()).toBeVisible();
  // The spot divider names the priced-at price; in-the-money cells are marked on both sides.
  await expect(page.getByTestId('spot-divider')).toHaveText(/^ZTSTA \d+\.\d\d USD$/);
  await expect(table.locator('td[data-itm]').first()).toBeVisible();
  await expect(page.getByText(/Chain at .* ET, .*priced at \$\d+\.\d\d/)).toBeVisible();
  await expect(page.getByText('Options from Alpaca OPRA options (daily)')).toBeVisible();

  if (process.env.TM_PRINT_SCREENSHOTS)
    await page.screenshot({ path: 'test-results/option-chain-desktop.png', fullPage: true });

  // ±6 strikes each side of the divider by default under $200 (±$12 over it, N618, N723);
  // All shows every strike.
  const strikeRows = table.locator('tbody th[scope="row"]');
  expect(await strikeRows.count()).toBeLessThanOrEqual(12);
  await expect(
    page.getByRole('group', { name: 'Strikes' }).getByRole('button', { name: '±$12' }),
  ).toBeVisible();
  await page.getByRole('group', { name: 'Strikes' }).getByRole('button', { name: 'All' }).click();
  await expect.poll(() => strikeRows.count()).toBeGreaterThan(12);
  await expect(page).toHaveURL(/strikes=all/);

  // Chain layout (N722): Standard is the default; Mirrored puts puts left, calls right and
  // strikes falling down the page, the divider still at the price. It is remembered.
  const layoutGroup = page.getByRole('group', { name: 'Chain layout' });
  await expect(layoutGroup.getByRole('button', { name: 'Standard' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  const sideLabels = table.getByRole('row').first().getByRole('columnheader');
  await expect(sideLabels).toHaveText(['Calls', 'Puts']);
  const strikeNumbers = async () => (await strikeRows.allTextContents()).map((t) => parseFloat(t));
  const ascending = await strikeNumbers();
  expect(ascending).toEqual([...ascending].sort((a, b) => a - b));
  // The choice is saved by a server action (a POST to this page) as it is clicked.
  const saved = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().includes('/research/options'),
  );
  await layoutGroup.getByRole('button', { name: 'Mirrored' }).click();
  await saved;
  await expect(sideLabels).toHaveText(['Puts', 'Calls']);
  await expect(table.getByRole('row').nth(1).getByRole('columnheader')).toHaveText([
    ...[...side].reverse(),
    'Strike',
    ...side,
  ]);
  expect(await strikeNumbers()).toEqual([...ascending].reverse());
  // The divider sits between the strikes either side of the price.
  const spot = parseFloat(
    ((await page.getByTestId('spot-divider').textContent()) ?? '').split(' ')[1] ?? 'NaN',
  );
  const above = table.locator('tr:has(+ [data-testid="spot-divider"]) th[scope="row"]');
  const below = table.locator('[data-testid="spot-divider"] + tr th[scope="row"]');
  if (await above.count())
    expect(parseFloat((await above.textContent()) ?? '')).toBeGreaterThan(spot);
  if (await below.count())
    expect(parseFloat((await below.textContent()) ?? '')).toBeLessThanOrEqual(spot);
  // Saved on the profile: a reload opens mirrored, and Standard puts it back.
  await page.reload();
  await expect(sideLabels).toHaveText(['Puts', 'Calls']);
  await expect(layoutGroup.getByRole('button', { name: 'Mirrored' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await layoutGroup.getByRole('button', { name: 'Standard' }).click();
  await expect(sideLabels).toHaveText(['Calls', 'Puts']);
  expect(await strikeNumbers()).toEqual(ascending);

  // Calls only: one side plus the strike.
  await page
    .getByRole('group', { name: 'Show' })
    .getByRole('button', { name: 'Calls', exact: true })
    .click();
  await expect(table.getByRole('row').nth(1).getByRole('columnheader')).toHaveText([
    ...[...side].reverse(),
    'Strike',
  ]);
  await expect(page).toHaveURL(/side=calls/);

  const chainScan = await new AxeBuilder({ page }).analyze();
  expect(chainScan.violations).toEqual([]);
});
