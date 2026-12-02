import { expect } from '@playwright/test';
import { signUpAndVerify, test, uniqueEmail } from './fixtures';

// N461 puts a strategy's own title on the tab; N474: leaving the page gives the
// next page its title back instead of keeping the strategy's.
test('the tab title follows the page after leaving a strategy (N474)', async ({
  page,
  baseURL,
}) => {
  await signUpAndVerify(page, uniqueEmail('doctitle'));
  const created = await (
    await page.request.post('/api/v1/strategies', {
      data: { name: 'Title check' },
      headers: { origin: baseURL! },
    })
  ).json();
  const sidebar = page.getByRole('navigation', { name: 'Primary' });

  await page.goto(`/strategy-lab/${created.id}`);
  await expect(page).toHaveTitle(/Title check · Trading Magician$/);
  await sidebar.getByRole('link', { name: 'Execution', exact: true }).click();
  await expect(page).toHaveURL(/\/execution\/strategies$/);
  await expect(page).toHaveTitle('Execution · Trading Magician');

  await page.goto(`/strategy-lab/${created.id}`);
  await expect(page).toHaveTitle(/Title check · Trading Magician$/);
  await sidebar.getByRole('link', { name: 'Trading Strategy', exact: true }).click();
  await expect(page).toHaveURL(/\/strategy-lab$/);
  await expect(page).toHaveTitle('Strategy Lab · Trading Magician');

  // Coming back to the strategy still shows its own title.
  await page.getByRole('link', { name: 'Title check' }).first().click();
  await expect(page).toHaveTitle(/Title check · Trading Magician$/);
});
