import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';
import { createDb, setPlatformAdmin, sql } from '@tm/db';
import { signUpAndVerify, test, uniqueEmail } from './fixtures';

async function makeAdmin(email: string): Promise<void> {
  const ownerUrl = process.env.DATABASE_URL;
  const authUrl = process.env.DATABASE_AUTH_URL;
  if (!ownerUrl || !authUrl) throw new Error('DATABASE_URL and DATABASE_AUTH_URL are required');
  const owner = createDb(ownerUrl, { max: 1 });
  const auth = createDb(authUrl, { max: 1 });
  try {
    await setPlatformAdmin(owner.db, auth.db, email, true);
  } finally {
    await Promise.all([owner.close(), auth.close()]);
  }
}

/**
 * Pattern Lab P0 (requirements v0.1 §10, N740): its own section in the
 * navigation, a truthful host line, and the last results the host sent still
 * shown when no host is awake (the page reads only what was pushed).
 */

const status = (madeAt: string) => ({
  madeAt,
  host: { version: '0.4.0', platform: 'darwin-arm64', dataBytes: 2_500_000_000 },
  libraryVersion: 1,
  universe: {
    id: 'sp500',
    label: 'S&P 500',
    from: '2016-01-04',
    periods: 900,
    symbols: 812,
    resolved: 790,
    priced: 781,
    membersLastDay: 503,
    pricedLastDay: 503,
    unpriced: ['OLDCO'],
  },
  bars: {
    barSize: '1d',
    symbols: 784,
    rows: 1_650_000,
    firstDay: '2016-01-04',
    lastDay: '2026-12-16',
    expectedLastDay: '2026-12-16',
    behind: 0,
    gaps: [],
    pending: 0,
  },
  features: {
    columns: 120,
    families: [{ id: 'rsi', label: 'RSI', kind: 'own', columns: 6, app: 6 }],
    rows: 1_650_000,
    firstDay: '2016-01-04',
    lastDay: '2026-12-16',
    pending: 0,
    rankedTo: '2026-12-16',
  },
  market: [{ symbol: 'SPY', lastDay: '2026-12-16' }],
  checks: [
    {
      id: 'no_look_ahead',
      label: 'No look-ahead',
      passed: true,
      detail: 'e2e check detail line',
      checked: 50,
    },
  ],
});

test('Pattern Lab is its own section and says plainly what the host holds', async ({ page }) => {
  const url = process.env.RESEARCH_DATABASE_URL;
  if (!url) throw new Error('RESEARCH_DATABASE_URL is required');
  const research = createDb(url, { max: 1 });
  try {
    // Made in the future so it is the latest report whatever else ran.
    const madeAt = new Date(Date.now() + 3_600_000).toISOString();
    await research.db.execute(sql`
      insert into lab_artifact (kind, connection_id, source, made_at, payload)
      values ('status', ${randomUUID()}::uuid, 'e2e', ${madeAt}::timestamptz,
              ${JSON.stringify(status(madeAt))}::text::jsonb)`);
  } finally {
    await research.close();
  }

  await signUpAndVerify(page, uniqueEmail('pattern-lab'));
  await page
    .getByRole('navigation', { name: 'Primary' })
    .getByRole('link', { name: 'Pattern Lab' })
    .click();
  await expect(page).toHaveURL(/\/pattern-lab$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Pattern Lab' })).toBeVisible();

  // No computer is the ML host in this run, so the page says so and shows the last report.
  const host = page.getByTestId('lab-host-line');
  await expect(host).toHaveAttribute('data-state', /never|offline/);
  await expect(host).toContainText('Trading is unaffected');
  const data = page.getByTestId('lab-data-lines');
  await expect(data).toContainText('781 of 812 members since Jan 4, 2016 priced');
  await expect(data).toContainText('all 1 point-in-time checks passed');

  const run = page.getByRole('button', { name: 'New discovery run' });
  await expect(run).toBeDisabled();
  // Only admins start discovery runs at first (O318, N744).
  await expect(page.locator('#lab-run-reason')).toContainText('Only admins can start');
  expect((await page.goto('/pattern-lab/new'))?.status()).toBe(404);
  await page.goto('/pattern-lab');

  // The plumbing stays folded away until asked for.
  const advanced = page.getByTestId('lab-advanced');
  await expect(page.getByTestId('lab-checks')).toBeHidden();
  await advanced.getByText('Advanced').click();
  await expect(page.getByTestId('lab-checks')).toContainText('e2e check detail line');
  await expect(page.getByRole('table', { name: 'Feature families' })).toContainText('RSI');
});

test('an admin gets the one-form run page, which waits for the ML host (N744)', async ({
  page,
}) => {
  const email = uniqueEmail('pattern-lab-admin');
  // Its own name: the admin badge sits between name and email, so a shared name would tie in
  // the admin user list's sort (table-sort.spec.ts).
  await signUpAndVerify(page, email, 'Lab Admin');
  await makeAdmin(email);
  await page.goto('/pattern-lab');
  // No computer is the ML host in this run: the button says why it is off (U6).
  await expect(page.getByRole('button', { name: 'New discovery run' })).toBeDisabled();
  await expect(page.locator('#lab-run-reason')).toContainText('Needs the ML host to be online');

  await page.goto('/pattern-lab/new');
  await expect(page.getByRole('heading', { level: 1, name: 'New discovery run' })).toBeVisible();
  const form = page.getByTestId('lab-run-form');
  // The default objective (§11): +6% / −4% / 10 sessions, 5 bps, 2016 to 2024.
  await expect(form.getByLabel('Target, % up')).toHaveValue('6');
  await expect(form.getByLabel('Stop, % down')).toHaveValue('4');
  await expect(form.getByLabel('Time limit, sessions')).toHaveValue('10');
  await expect(form.getByLabel('Slippage each way, bps')).toHaveValue('5');
  await expect(form.getByLabel('From', { exact: true })).toHaveValue('2016-01-04');
  await expect(form.getByLabel('To', { exact: true })).toHaveValue('2024-12-31');
  await expect(page.getByTestId('lab-lockbox-line')).toContainText('Lockbox: Jan 2, 2025 to');
  await expect(form).toContainText('The ML host is offline');
  await expect(form.getByRole('button', { name: 'Discover' })).toBeDisabled();
  // A forward-return objective has no target or stop.
  await form.getByLabel('Win').selectOption('forward_return');
  await expect(form.getByLabel('Target, % up')).toHaveCount(0);
  await expect(form.getByLabel('Holding, sessions')).toHaveValue('10');
});
