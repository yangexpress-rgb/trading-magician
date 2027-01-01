import { expect } from '@playwright/test';
import { createTestedStrategy } from './backtest-fixtures';
import { signUpAndVerify, test, uniqueEmail } from './fixtures';

const SHOTS = process.env.E2E_SCREENSHOT_DIR;

test('a Mass Test runs back-to-back periods and reads them together (N995)', async ({
  page,
  baseURL,
}) => {
  await signUpAndVerify(page, uniqueEmail('mass-test'));
  const strategy = await createTestedStrategy(page, baseURL!, 'Mass test');
  await page.goto(`/strategy-lab/${strategy.id}`);

  const panel = page.getByRole('region', { name: 'Run a back test', exact: true });
  const mass = panel.getByRole('group', { name: 'Mass Test' });
  // Opens at Dec 31 of last year and the daily default: five yearly runs.
  const lastYear = new Date().getUTCFullYear() - 1;
  await expect(mass.getByLabel('Set ends')).toHaveValue(`${lastYear}-12-31`);
  await expect(mass.getByLabel('Runs')).toHaveValue('5');
  await expect(mass.getByLabel('Each run')).toHaveValue('1y');

  await mass.getByLabel('Set ends').fill('2023-12-31');
  await mass.getByLabel('Each run').selectOption('6m');
  await expect(mass.getByText('5 back tests, Jul 1, 2021 to Dec 31, 2023.')).toBeVisible();

  // The plan allows two back tests at once, so a set of three is refused whole.
  await mass.getByLabel('Runs').fill('3');
  await mass.getByRole('button', { name: 'Mass Test' }).click();
  await expect(
    mass.getByText('This Mass Test needs 3 back tests; 0 of 2 are waiting or running now.'),
  ).toBeVisible();

  await mass.getByLabel('Runs').fill('2');
  await expect(mass.getByText('2 back tests, Jan 1, 2023 to Dec 31, 2023.')).toBeVisible();
  await mass.getByRole('button', { name: 'Mass Test' }).click();

  const set = panel.getByTestId('bt-mass-set').first();
  await expect(set.getByText('Mass test, 2 × 6 months')).toBeVisible();
  await expect(set.getByTestId('bt-mass-progress')).toHaveText('2 of 2 done', { timeout: 60_000 });
  const periods = set.getByRole('table', { name: 'Mass test periods' });
  await expect(periods.getByRole('row').nth(1)).toContainText('Jul 1, 2023 to Dec 31, 2023');
  await expect(periods.getByRole('row').nth(2)).toContainText('Jan 1, 2023 to Jun 30, 2023');
  await expect(set.getByTestId('bt-mass-summary')).toContainText(/Positive in \d of 2 periods/);

  // Each run also stays in the history, tagged with its place in the set.
  const history = panel.getByRole('region', { name: 'Back test history' });
  await expect(history.getByText('Mass test, run 1 of 2')).toBeVisible();
  await expect(history.getByText('Mass test, run 2 of 2')).toBeVisible();
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/mass-test.png`, fullPage: true });
});
