import { expect, type Page } from '@playwright/test';
import { createStrategyWithRules, group, leg, series } from './backtest-fixtures';
import { signUpAndVerify, test, uniqueEmail } from './fixtures';

/**
 * Archive from a strategy's own page (N726) and in bulk from the Strategy Lab
 * list (N727), Yong's archive UX note v0.1 (2026-12-14). Archiving keeps its
 * meaning: hidden from the default list, undone by Restore, never for a
 * running strategy.
 */

const comparison = (id: string, instrumentId: string, operator: 'gt' | 'lt') => ({
  kind: 'comparison',
  id,
  operator,
  left: { kind: 'market', id: `${id}-px`, ...series(instrumentId) },
  right: { kind: 'constant', id: `${id}-k`, value: '1' },
});
const whileTrue = { mode: 'while_true', cooldownBars: 0, confirmationBars: 0 };

/** A strategy started on paper through the API, so it is actively executing. */
async function runningStrategy(page: Page, baseURL: string, name: string) {
  const strategy = await createStrategyWithRules(page, baseURL, name, (ids, account) => {
    const a = ids['DEMO-A']!;
    return {
      entry: {
        condition: group('eg', comparison('in', a, 'lt')),
        trigger: whileTrue,
        orders: [leg('buy-a', 'Buy A', a, account, 'buy')],
      },
      exit: {
        condition: group('xg', comparison('out', a, 'lt')),
        trigger: whileTrue,
        orders: [leg('close', 'Close DEMO-A', a, account, 'close')],
      },
    };
  });
  const headers = { origin: baseURL };
  const validation = await (
    await page.request.post(`/api/v1/strategies/${strategy.id}/validate`, { headers })
  ).json();
  expect(validation.errors).toEqual([]);
  const res = await page.request.post(`/api/v1/strategies/${strategy.id}/start`, {
    headers,
    data: {
      rowVersion: strategy.rowVersion,
      mode: 'paper',
      confirmed: true,
      acknowledgedWarnings: [...new Set(validation.warnings.map((w: { code: string }) => w.code))],
    },
  });
  expect(res.status()).toBe(200);
  return strategy;
}

async function draft(page: Page, baseURL: string, name: string) {
  const res = await page.request.post('/api/v1/strategies', {
    data: { name },
    headers: { origin: baseURL },
  });
  expect(res.status()).toBe(201);
  return (await res.json()) as { id: string; labNumber: string | null };
}

const archivedAt = async (page: Page, id: string) =>
  (await (await page.request.get(`/api/v1/strategies/${id}`)).json()).archivedAt as string | null;

test('Archive and Restore on the strategy page; a running one shows Archive off with the reason', async ({
  page,
  baseURL,
}) => {
  test.setTimeout(90_000);
  await signUpAndVerify(page, uniqueEmail('archive-page'));
  const quiet = await draft(page, baseURL!, 'Page archive draft');
  const live = await runningStrategy(page, baseURL!, 'Page archive runner');

  await page.goto(`/strategy-lab/${quiet.id}`);
  await page.getByRole('button', { name: 'Archive', exact: true }).click();
  // Its archived state is plain, with Restore in Archive's place.
  await expect(page.getByRole('status').filter({ hasText: /^Archived on / })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Restore', exact: true })).toBeVisible();
  expect(await archivedAt(page, quiet.id)).not.toBeNull();

  // It leaves the default list and shows under Archived only, with Restore.
  await page.goto('/strategy-lab');
  await expect(page.getByRole('link', { name: 'Page archive draft' })).toHaveCount(0);
  await page.goto('/strategy-lab?archived=only');
  await expect(page.getByRole('button', { name: 'Restore Page archive draft' })).toBeVisible();

  await page.goto(`/strategy-lab/${quiet.id}`);
  await page.getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Archive', exact: true })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: /^Archived on / })).toHaveCount(0);
  expect(await archivedAt(page, quiet.id)).toBeNull();

  // Running: present, off, and the reason in plain view.
  await page.goto(`/strategy-lab/${live.id}`);
  const archive = page.getByRole('button', { name: 'Archive', exact: true });
  await expect(archive).toBeDisabled();
  await expect(page.getByText('Stop the strategy before archiving it')).toBeVisible();
});

test('bulk Archive archives exactly the ticked rows, skips and names a running one, and bulk Restore undoes it', async ({
  page,
  baseURL,
}) => {
  test.setTimeout(120_000);
  await signUpAndVerify(page, uniqueEmail('archive-bulk'));
  const one = await draft(page, baseURL!, 'Bulk draft one');
  const two = await draft(page, baseURL!, 'Bulk draft two');
  const keeper = await draft(page, baseURL!, 'Bulk keeper');
  const live = await runningStrategy(page, baseURL!, 'Bulk runner');

  await page.goto('/strategy-lab');
  const tick = (name: string) =>
    page.getByRole('checkbox', { name: new RegExp(`^Select .*${name}$`) });
  await tick('Bulk draft one').check();
  await tick('Bulk draft two').check();
  await tick('Bulk runner').check();
  await page.getByRole('button', { name: 'Archive selected (3)' }).click();

  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Archive 3 strategies?' })).toBeVisible();
  const list = dialog.getByRole('list', { name: 'To archive' });
  await expect(list.getByRole('listitem')).toHaveCount(2);
  await expect(list).toContainText('Bulk draft one');
  await expect(dialog.getByRole('list', { name: 'Skipped' })).toContainText('Bulk runner');
  await dialog.getByRole('button', { name: 'Archive 2 strategies' }).click();
  await expect(dialog.getByRole('heading', { name: 'Archived 2 strategies' })).toBeVisible();
  // The result names the running one as skipped too.
  await expect(dialog.getByRole('list', { name: 'Skipped' })).toContainText('Bulk runner');
  await dialog.getByRole('button', { name: 'Done' }).click();

  // Exactly the two drafts; the keeper and the running one are untouched.
  expect(await archivedAt(page, one.id)).not.toBeNull();
  expect(await archivedAt(page, two.id)).not.toBeNull();
  expect(await archivedAt(page, keeper.id)).toBeNull();
  expect(await archivedAt(page, live.id)).toBeNull();
  await page.reload();
  await expect(page.getByText('2 strategies', { exact: true })).toBeVisible();
  await page.goto('/strategy-lab?archived=only');
  await expect(page.getByText('2 strategies', { exact: true })).toBeVisible();

  // Select-all in the Archived-only view, then Restore both.
  await page
    .getByRole('checkbox', { name: 'Select the strategies that match the filters' })
    .check();
  await page.getByRole('button', { name: 'Restore selected (2)' }).click();
  await dialog.getByRole('button', { name: 'Restore 2 strategies' }).click();
  await expect(dialog.getByRole('heading', { name: 'Restored 2 strategies' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Done' }).click();
  expect(await archivedAt(page, one.id)).toBeNull();
  expect(await archivedAt(page, two.id)).toBeNull();
});
