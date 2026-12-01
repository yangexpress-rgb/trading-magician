import { expect } from '@playwright/test';
import { signUpAndVerify, test, uniqueEmail } from './fixtures';

test('the strategy page sections start closed and open from their titles (N465)', async ({
  newPage,
  baseURL,
}) => {
  const page = await newPage({ strategySectionsOpen: false });
  await signUpAndVerify(page, uniqueEmail('sections'));
  const created = await (
    await page.request.post('/api/v1/strategies', {
      data: { name: 'Sections' },
      headers: { origin: baseURL! },
    })
  ).json();
  await page.goto(`/strategy-lab/${created.id}`);

  const toggle = (name: string) =>
    page.getByRole('heading', { name, level: 2 }).getByRole('button', { name });
  for (const name of ['Strategy', 'Back test', 'Execution']) {
    await expect(toggle(name)).toHaveAttribute('aria-expanded', 'false');
  }
  const enterWhen = page.getByRole('region', { name: 'Enter when' });
  await expect(enterWhen).toBeHidden();

  // Clicking the title opens the section; clicking again closes it.
  await toggle('Strategy').click();
  await expect(toggle('Strategy')).toHaveAttribute('aria-expanded', 'true');
  await expect(enterWhen).toBeVisible();
  await toggle('Strategy').click();
  await expect(enterWhen).toBeHidden();

  // The jump link in the save bar opens its section.
  await page
    .getByRole('navigation', { name: 'Sections' })
    .getByRole('link', { name: /Back test/ })
    .click();
  await expect(toggle('Back test')).toHaveAttribute('aria-expanded', 'true');

  // This browser remembers what was left open.
  await page.reload();
  await expect(toggle('Back test')).toHaveAttribute('aria-expanded', 'true');
  await expect(toggle('Strategy')).toHaveAttribute('aria-expanded', 'false');
});
