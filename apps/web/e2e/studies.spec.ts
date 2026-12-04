import { expect } from '@playwright/test';
import { signUpAndVerify, test, uniqueEmail } from './fixtures';

/**
 * Study records (brief v0.2, N568): STUDY-1, written by the backfill after
 * migrations, on the Patterns page and on its own page, at desktop and phone
 * width (§8 checks 1, 4 and 6).
 */

test('STUDY-1 shows its finding on Patterns and its computed verdict on its page', async ({
  page,
}) => {
  await signUpAndVerify(page, uniqueEmail('studies'));
  await page.goto('/research/patterns');
  const studies = page.getByRole('list', { name: 'Studies' });
  const row = studies.getByRole('listitem').filter({ hasText: 'STUDY-1' });
  await expect(row).toContainText('No usable edge in our universe.');
  await expect(row).toContainText('Completed — Bar not met');
  await expect(studies).not.toContainText(/\bFailed\b/);

  await row.getByRole('link', { name: /STUDY-1/ }).click();
  await expect(page).toHaveURL(/\/research\/patterns\/studies\/1$/);
  await expect(
    page.getByRole('heading', { level: 2, name: /^Flow signals Phase 1/ }),
  ).toBeVisible();
  const tenDay = page.getByRole('table', { name: 'Pass bar, 10 trading days' });
  await expect(tenDay.getByRole('row').filter({ hasText: 'Materiality' })).toContainText('0.182%');
  await expect(tenDay.getByRole('row').filter({ hasText: 'Survival' })).toContainText('0.70');
  const significance = tenDay.getByRole('row').filter({ hasText: 'Significance' });
  await expect(significance).toContainText('0.93');
  await expect(significance).toContainText('Not met');
  const fiveDay = page.getByRole('table', { name: 'Pass bar, 5 trading days' });
  await expect(fiveDay.getByRole('row').filter({ hasText: 'Materiality' })).toContainText('0.056%');
  await expect(page.getByText('Verdict: Completed — Bar not met')).toBeVisible();
  await expect(page.getByText('Added after registration, before results').first()).toBeVisible();
  await expect(page.locator('main')).not.toContainText(/\bFailed\b/);
});

test('at phone width the headline table stacks and the page never scrolls sideways', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signUpAndVerify(page, uniqueEmail('studies-phone'));
  await page.goto('/research/patterns/studies/1');
  await expect(page.getByTestId('bar-table').first()).toBeVisible();
  const right = await page.evaluate(() =>
    Math.max(
      ...[...document.querySelectorAll('[data-testid=bar-table] [role=row]')].map(
        (el) => el.getBoundingClientRect().right,
      ),
    ),
  );
  expect(right).toBeLessThanOrEqual(390);
  // Stacked: on a phone the Bar and Actual labels show inside each row.
  await expect(
    page.getByRole('table', { name: 'Pass bar, 10 trading days' }).getByText('Actual').nth(1),
  ).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
});
