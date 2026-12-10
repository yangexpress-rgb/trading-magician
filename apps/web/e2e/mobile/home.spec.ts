import { expect } from '@playwright/test';
import { signUpAndVerify, test, uniqueEmail } from '../fixtures';
import { expectNoSidewaysScroll } from './no-sideways-scroll';
import { runIds, seedDecisions, startHolder } from './seed';

/**
 * Home, the cockpit (mobile cockpit brief v0.2 §2.3; §4 checks 1 and 3): with
 * five running strategies and three things waiting on a decision, every
 * section starts within two screens, nothing scrolls sideways, and each ask
 * is one row with full-size actions.
 */

const LONG = [
  'Earnings breakout on the S&P 500 with a trailing stop and a long name',
  'Gap fade at the open, faithful to the published rules, second variant',
  'VIX fear buy of SPY when the index closes above its 20-day high',
  'Opening range breakout on large caps with a volume filter added',
  'Quarter-end rebalance into the strongest sector ETFs by momentum',
];

test('Home leads with decisions, then accounts, today and holdings', async ({ page, baseURL }) => {
  test.setTimeout(240_000);
  await signUpAndVerify(page, uniqueEmail('phone-home'));
  const started = [];
  for (const name of LONG) started.push(await startHolder(page, baseURL!, name));
  const runs = await runIds(
    page,
    started.map((s) => s.strategyId),
  );
  // Entry filled on every run before anything is paused.
  await expect
    .poll(
      async () =>
        (await page.request.get('/api/v1/positions').then((r) => r.json())).positions.length,
      { timeout: 90_000 },
    )
    .toBeGreaterThanOrEqual(1);
  await seedDecisions(page, [runs[0]!, runs[1]!, runs[2]!, runs[3]!]);

  await page.goto('/home');
  const decide = page.getByRole('region', { name: 'Needs your decision' });
  await expect(decide.getByRole('listitem')).toHaveCount(3);
  // One row for the safety close that paused two runs, naming both.
  const both = decide.getByRole('listitem').filter({ hasText: 'two strategies' });
  await expect(both).toContainText(LONG[0]!);
  await expect(both).toContainText(LONG[1]!);
  await expect(both.getByRole('button', { name: /^Resume / })).toHaveCount(2);
  await expect(decide.getByRole('listitem').filter({ hasText: 'is paused' })).toContainText(
    'Paused for a check before the open.',
  );
  // The bar's Home badge counts them.
  await expect(
    page.getByRole('navigation', { name: 'Phone' }).getByRole('link', { name: /^Home/ }),
  ).toContainText('3');

  for (const name of ['Accounts', 'Orders today', 'Runs'])
    await expect(page.getByRole('region', { name })).toBeVisible();
  // Holdings replaced Running strategies (Yong, 2026-12-02) and is now Runs on
  // phones (N697); these runs trade on the built-in paper account, which has
  // no broker account card.
  await expect(page.getByRole('region', { name: 'Running strategies' })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Holdings' })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Runs' })).toContainText(
    'No broker account is connected.',
  );
  // No title row on the phone (N696): no "Updated" time, the heading kept for screen readers.
  await expect(page.getByText(/^Updated /)).toHaveCount(0);
  await expect(page.getByRole('heading', { level: 1, name: 'Home' })).toHaveCount(1);

  // Check 3: every section heading starts within two screens (844 px each).
  for (const name of ['Needs your decision', 'Accounts', 'Orders today', 'Runs']) {
    const box = await page.getByRole('heading', { level: 2, name }).boundingBox();
    expect(box!.y, `${name} heading`).toBeLessThan(2 * 844);
  }
  // Check 1 on Home, with long names, at 390 and 375 px.
  await expectNoSidewaysScroll(page, { label: 'Home at 390' });
  await page.setViewportSize({ width: 375, height: 667 });
  await expectNoSidewaysScroll(page, { label: 'Home at 375' });

  // Decision actions are full size.
  for (const b of await decide.getByRole('button').all()) {
    const box = await b.boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(44);
  }

  // Resolving keeps the paused runs paused, as on the desktop.
  await both.getByRole('button', { name: 'Mark resolved' }).click();
  const dialog = page.getByRole('dialog', { name: 'Mark this incident resolved?' });
  await dialog.getByRole('button', { name: 'Mark resolved' }).click();
  await expect(dialog).toBeHidden();
  // Its two runs are now each a paused-run row.
  await expect(decide.getByRole('listitem')).toHaveCount(4);
});

test('Pause all trading is on Home, with its confirmation', async ({ page }) => {
  await signUpAndVerify(page, uniqueEmail('phone-kill'));
  await page.goto('/home');
  await page.getByRole('button', { name: 'Pause all trading' }).click();
  const dialog = page.getByRole('dialog', { name: 'Pause all trading?' });
  await expect(dialog).toContainText('stops every strategy from sending new orders');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();
});
