import { expect, type Page } from '@playwright/test';
import { createStrategyWithRules, group, leg, series } from './backtest-fixtures';
import { signUpAndVerify, test, uniqueEmail } from './fixtures';

/**
 * The run strip on a strategy's execution page (N666; Yong 2026-12-09): Stop
 * execution sits above the fold on a computer and a phone, opens the same
 * confirmation as the Strategy Lab run card, cancelling leaves the run as it
 * is, and confirming stops it in the strip and the card alike.
 */

const comparison = (id: string, instrumentId: string, operator: 'gt' | 'lt') => ({
  kind: 'comparison',
  id,
  operator,
  left: { kind: 'market', id: `${id}-px`, ...series(instrumentId) },
  right: { kind: 'constant', id: `${id}-k`, value: '1' },
});
const whileTrue = { mode: 'while_true', cooldownBars: 0, confirmationBars: 0 };

async function startByApi(page: Page, baseURL: string, id: string, rowVersion: number) {
  const headers = { origin: baseURL };
  const validation = await (
    await page.request.post(`/api/v1/strategies/${id}/validate`, { headers })
  ).json();
  expect(validation.errors).toEqual([]);
  const res = await page.request.post(`/api/v1/strategies/${id}/start`, {
    headers,
    data: {
      rowVersion,
      mode: 'paper',
      confirmed: true,
      acknowledgedWarnings: [...new Set(validation.warnings.map((w: { code: string }) => w.code))],
    },
  });
  expect(res.status()).toBe(200);
}

/** The element's top and bottom lie inside the window: seen without scrolling. */
async function expectAboveFold(page: Page, locator: ReturnType<Page['locator']>) {
  const box = await locator.boundingBox();
  const height = page.viewportSize()!.height;
  expect(box).not.toBeNull();
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.y + box!.height).toBeLessThanOrEqual(height);
}

test('the run strip puts Stop execution above the fold and stops through the same confirmation', async ({
  page,
  baseURL,
}) => {
  test.setTimeout(90_000);
  await signUpAndVerify(page, uniqueEmail('runstrip'));
  const strategy = await createStrategyWithRules(page, baseURL!, 'Strip runner', (ids, account) => {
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
  await startByApi(page, baseURL!, strategy.id, strategy.rowVersion);

  const strip = page.getByRole('region', { name: 'Runs', exact: true });
  const stopButton = strip.getByRole('button', { name: 'Stop execution' });
  for (const size of [
    { width: 1280, height: 720 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(size);
    await page.goto(`/execution/strategy/${strategy.id}`);
    const run = strip.getByRole('listitem');
    await expect(run).toHaveCount(1);
    // Account, PAPER or LIVE, status and since when, with its Stop right there.
    await expect(run).toContainText('PAPER');
    await expect(run).toContainText('Running');
    await expect(run).toContainText(/since [A-Z][a-z]{2} \d{1,2}, \d{4}/);
    await expect(stopButton).toBeVisible();
    await expectAboveFold(page, stopButton);

    // It opens the same confirmation as the Strategy Lab card; Cancel leaves the run alone.
    await stopButton.click();
    const dialog = page.getByRole('dialog', { name: 'Stop execution?' });
    await expect(dialog.getByLabel("Cancel this strategy's working orders")).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();
    await expect(run).toContainText('Running');
  }
  const after = await (await page.request.get(`/api/v1/strategies/${strategy.id}`)).json();
  expect(after.status).toBe('actively_executing');
  expect(after.runs).toHaveLength(1);

  // Confirming stops the run: the strip and the Lab card both follow.
  await stopButton.click();
  const dialog = page.getByRole('dialog', { name: 'Stop execution?' });
  await dialog.getByLabel("Cancel this strategy's working orders").check();
  await dialog.getByRole('button', { name: 'Stop execution' }).click();
  await expect(dialog).toBeHidden();
  await expect(strip).toContainText('Not running now · Status: Off');
  await expect(stopButton).toHaveCount(0);
  await page.reload();
  await expect(strip).toContainText('Not running now · Status: Off');
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto(`/strategy-lab/${strategy.id}`);
  const execution = page.getByRole('region', { name: 'Execution', exact: true });
  await expect(execution.getByText('Status: Off')).toBeVisible();
  await expect(execution.getByRole('button', { name: 'Start execution' })).toBeVisible();
});

test('Pause and Unpause a run from the strip and the Lab card (N671)', async ({
  page,
  baseURL,
}) => {
  test.setTimeout(90_000);
  await signUpAndVerify(page, uniqueEmail('runpause'));
  const strategy = await createStrategyWithRules(page, baseURL!, 'Pause runner', (ids, account) => {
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
  await startByApi(page, baseURL!, strategy.id, strategy.rowVersion);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto(`/execution/strategy/${strategy.id}`);
  const strip = page.getByRole('region', { name: 'Runs', exact: true });
  const run = strip.getByRole('listitem');

  // Pause asks once, plainly; Stop stays beside it.
  await strip.getByRole('button', { name: 'Pause' }).click();
  const dialog = page.getByRole('dialog', { name: 'Pause this strategy?' });
  await expect(dialog).toContainText('Its positions stay as they are.');
  await dialog.getByRole('button', { name: 'Pause' }).click();
  await expect(dialog).toBeHidden();
  await expect(run).toContainText('Paused by you');
  await expect(run).toContainText(/since [A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2} [AP]M ET/);
  await expect(run).toContainText(
    'While paused, the app is not checking this strategy’s entries or exits.',
  );
  await expect(strip.getByRole('button', { name: 'Stop execution' })).toBeVisible();
  const paused = await (await page.request.get(`/api/v1/strategies/${strategy.id}`)).json();
  expect(paused.status).toBe('actively_executing');
  expect(paused.runs[0].pausedByYouAt).toEqual(expect.any(String));

  // The Lab card says the same, and lists the pause in the status history.
  await page.goto(`/strategy-lab/${strategy.id}`);
  const execution = page.getByRole('region', { name: 'Execution', exact: true });
  await expect(execution).toContainText('Paused by you');
  // N672: the history names the person and the surface, at a to-the-second time.
  const history = page.locator('li', { hasText: /^Paused on / });
  await expect(history).toContainText(/\d{1,2}:\d{2}:\d{2} [AP]M/);
  await expect(history).toContainText(/By .+ \(U\d+\) · Web app on desktop \(Chrome on \w+\)/);
  await expect(history).not.toContainText('by You');

  // Unpause is one tap: the same run is running again.
  await execution.getByRole('button', { name: 'Unpause' }).click();
  await expect(execution).not.toContainText('Paused by you');
  const back = await (await page.request.get(`/api/v1/strategies/${strategy.id}`)).json();
  expect(back.runs[0].runtimeId).toBe(paused.runs[0].runtimeId);
  expect(back.runs[0].status).toBe('running');
  expect(back.runs[0].pausedByYouAt).toBeNull();
  const history2 = back.runHistory as { kind: string; by: { type: string; surface?: string } }[];
  expect(history2[0]).toMatchObject({ kind: 'unpaused', by: { type: 'person' } });
  expect(history2[0]!.by.surface).toMatch(/^Web app on desktop \(Chrome on \w+\)$/);
});
