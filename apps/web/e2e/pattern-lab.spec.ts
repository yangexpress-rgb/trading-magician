import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';
import { createDb, sql } from '@tm/db';
import { signUpAndVerify, test, uniqueEmail } from './fixtures';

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
  await expect(page.locator('#lab-run-reason')).toContainText('Needs the ML host to be online');

  // The plumbing stays folded away until asked for.
  const advanced = page.getByTestId('lab-advanced');
  await expect(page.getByTestId('lab-checks')).toBeHidden();
  await advanced.getByText('Advanced').click();
  await expect(page.getByTestId('lab-checks')).toContainText('e2e check detail line');
  await expect(page.getByRole('table', { name: 'Feature families' })).toContainText('RSI');
});
