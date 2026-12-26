import AxeBuilder from '@axe-core/playwright';
import { expect, type Page } from '@playwright/test';
import { createStrategyWithRules, group, leg, series } from './backtest-fixtures';
import { signUpAndVerify, test, uniqueEmail } from './fixtures';

/**
 * Paper execution end to end (§8, §15.2, §19.6). The worker's paper clock is
 * pinned to a regular NYSE session (playwright.config.ts), so orders fill
 * while the test runs; nothing here reloads the page to see them.
 */

const comparison = (id: string, instrumentId: string, operator: 'gt' | 'lt') => ({
  kind: 'comparison',
  id,
  operator,
  left: { kind: 'market', id: `${id}-px`, ...series(instrumentId) },
  right: { kind: 'constant', id: `${id}-k`, value: '1' },
});
const whileTrue = { mode: 'while_true', cooldownBars: 0, confirmationBars: 0 };

/** Enters at once (price above 1) and never exits (price below 1); Exit would close `symbol`. */
function enterOnly(
  symbol: string,
  entryLegs: (ids: Record<string, string>, account: string) => unknown[],
) {
  return (ids: Record<string, string>, account: string) => {
    const a = ids[symbol]!;
    return {
      entry: {
        condition: group('eg', comparison('in', a, 'gt')),
        trigger: whileTrue,
        orders: entryLegs(ids, account),
      },
      exit: {
        condition: group('xg', comparison('out', a, 'lt')),
        trigger: whileTrue,
        orders: [leg('close', `Close ${symbol}`, a, account, 'close')],
      },
    };
  };
}

async function startFromLab(page: Page, strategyId: string) {
  await page.goto(`/strategy-lab/${strategyId}`);
  const execution = page.getByRole('region', { name: 'Execution', exact: true });
  await execution.getByRole('button', { name: 'Start execution' }).click();
  const dialog = page.getByRole('dialog', { name: 'Start on paper?' });
  await expect(dialog.getByText('Existing positions')).toBeVisible();
  for (const box of await dialog.getByRole('checkbox').all()) await box.check();
  // N771: each acknowledged warning takes a reason.
  for (const reason of await dialog.getByRole('textbox', { name: /^Reason: / }).all())
    await reason.fill('Checked in the e2e fixture');
  await dialog.getByRole('button', { name: 'Start on paper' }).click();
  await expect(dialog).toBeHidden();
  return execution;
}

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

const orderRow = (page: Page, legLabel: string) =>
  page
    .getByRole('table', { name: 'Orders' })
    .getByRole('row')
    .filter({ has: page.getByRole('button', { name: `${legLabel} details` }) });

test('start on paper, watch Entry fill live, read its timeline, cancel, stop and close', async ({
  page,
  baseURL,
}) => {
  test.setTimeout(120_000);
  await signUpAndVerify(page, uniqueEmail('orders'));

  // Orders is now Execution, in three tabs (brief v0.3 §3.1).
  // Orders opens on the past 24 hours unless the link says otherwise (brief O2, N502).
  await page.goto('/execution/orders');
  await expect(page).toHaveURL(/\?date=24h$/);
  await expect(
    page.getByRole('group', { name: 'Date range' }).getByRole('button', { name: '24h' }),
  ).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText('No orders match these filters.')).toBeVisible();
  // With live updates down (a restart), an empty list never reads as "no orders":
  // the page says it is waiting for the connection (Yong, 2026-12-02).
  await page.route('**/api/v1/orders/stream', (r) => r.abort());
  await page.goto('/execution/orders?date=all');
  await expect(page.getByText(/live updates.*Orders show once live updates are on/)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'No orders yet' })).toHaveCount(0);
  await expect(page.getByLabel('Status', { exact: true })).toContainText('All (…)');
  await page.unroute('**/api/v1/orders/stream');
  await page.goto('/execution/orders?date=all');
  await expect(page.getByRole('heading', { name: 'No orders yet' })).toBeVisible();
  const bar = page.getByRole('search', { name: 'Filter' });
  const tabsNav = page.getByRole('navigation', { name: 'Execution' });
  const toTab = async (name: 'Strategies' | 'Orders' | 'Positions') => {
    await tabsNav.getByRole('link', { name: new RegExp(`^${name}`) }).click();
    await expect(tabsNav.getByRole('link', { name: new RegExp(`^${name}`) })).toHaveAttribute(
      'aria-current',
      'page',
    );
  };

  // Start from the Strategy Lab, which then points to Orders (§8.1, §15.2).
  const buyer = await createStrategyWithRules(
    page,
    baseURL!,
    'Paper buyer',
    enterOnly('DEMO-A', (ids, account) => [leg('buy-a', 'Buy A', ids['DEMO-A']!, account, 'buy')]),
  );
  const execution = await startFromLab(page, buyer.id);
  await execution.getByRole('link', { name: 'Follow it in Execution' }).click();
  await expect(page).toHaveURL(/\/execution\/strategies\?started=/);
  // Strategies in execution (renamed N415) open as a list (N304): one row per run, with a
  // sortable, filterable header for each column.
  const runs = page.getByRole('table', { name: 'Strategies in execution' });
  const runRow = runs.getByRole('row', {
    // Each run names its account, PAPER or LIVE in words (N309), as "PAPER-Name" (N496).
    name: /S\d{5,}-[A-Z]{2} Paper buyer .+ PAPER-.+ Running Just started/,
  });
  await expect(runRow).toBeVisible();
  // Only the table scrolls sideways; the page itself never does (N567).
  await expectNoPageSideScroll(page);
  // Status is in the filter bar now (brief v0.3 §3.2), with a chip.
  await bar.getByLabel('Status', { exact: true }).selectOption('paused');
  await expect(page).toHaveURL(/status=paused/);
  await expect(runRow).toBeHidden();
  await expect(page.getByText('No strategy in execution matches these filters.')).toBeVisible();
  await bar.getByRole('button', { name: 'Remove filter: Paused' }).click();
  await expect(runRow).toBeVisible();
  // Header filters (N593): values from every run, kept in the page address.
  await runs.getByRole('button', { name: 'Filter by Strategy' }).click();
  const strategyFilter = page.getByRole('dialog', { name: 'Filter by Strategy' });
  await strategyFilter.getByRole('checkbox', { name: /Paper buyer/ }).check();
  await strategyFilter.getByRole('button', { name: 'Apply' }).click();
  await expect(page).toHaveURL(/st\.strategy=/);
  await expect(runRow).toBeVisible();
  await page.getByRole('button', { name: 'Clear column filters' }).click();
  await expect(page).not.toHaveURL(/st\.strategy=/);
  // One Type control for the whole view (brief v0.3 §3.2): a stock strategy has no Options type.
  const type = bar.getByRole('group', { name: 'Type' });
  await expect(runRow).toContainText('Stock-ETF');
  await type.getByRole('button', { name: 'Options' }).click();
  await expect(runRow).toBeHidden();
  await type.getByRole('button', { name: 'Options' }).click();
  await type.getByRole('button', { name: 'Stock-ETF' }).click();
  await expect(runRow).toBeVisible();
  await expect(page.getByRole('group', { name: 'Quick filters' })).toHaveCount(0);
  await bar.getByRole('button', { name: 'Clear all' }).click();
  await expect(page).not.toHaveURL(/type=/);

  // The cards stay one click away, and the choice is remembered (N304).
  await page.getByRole('button', { name: 'Cards' }).click();
  await page.reload();
  await expect(page.getByRole('button', { name: 'Cards' })).toHaveAttribute('aria-pressed', 'true');
  // The card names the strategy with its own S number (N246); its status sits
  // left-aligned on its own line under the name (N247).
  const card = page.getByRole('listitem', {
    name: /^S\d{5,}-[A-Z]{2} Paper buyer, just started$/,
  });
  await expect(card).toBeVisible();
  // Its number opens the strategy's execution page, its name Strategy Lab (N615).
  const name = card.getByRole('link', { name: /^S\d{5,}-[A-Z]{2}$/ });
  await expect(name).toHaveAttribute('href', `/execution/strategy/${buyer.id}`);
  await expect(card.getByRole('link', { name: 'Paper buyer', exact: true })).toHaveAttribute(
    'href',
    `/strategy-lab/${buyer.id}`,
  );
  const running = card.getByText('Running', { exact: true });
  const [nameBox, badgeBox] = [await name.boundingBox(), await running.boundingBox()];
  expect(badgeBox!.y).toBeGreaterThanOrEqual(nameBox!.y + nameBox!.height - 1);
  expect(Math.abs(badgeBox!.x - nameBox!.x)).toBeLessThan(2);
  await expect(page.getByRole('status').filter({ hasText: 'Live updates On' })).toBeVisible();

  // The Entry order appears and fills without a reload; the tab counts follow (§3.1).
  await toTab('Orders');
  const buyRow = orderRow(page, 'Buy A');
  await expect(buyRow.getByText('Filled', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(buyRow).toContainText('Paper');
  await expect(buyRow).toContainText('20 / 20');
  await expect(tabsNav.getByRole('link', { name: /^Positions/ })).toHaveText(/1 held/);
  await expect(tabsNav.getByRole('link', { name: /^Strategies/ })).toHaveText(/1 running/);
  await toTab('Positions');
  const positions = page.getByRole('table', { name: 'Positions' });
  await expect(positions.getByRole('row', { name: /Paper buyer.*DEMO-A.*Long 20/ })).toBeVisible();

  // Double-clicking a figure in the list lists the orders it counts (N305).
  await toTab('Strategies');
  await page.getByRole('button', { name: 'List', exact: true }).click();
  const active = runs.getByRole('row', { name: /Paper buyer/ }).getByRole('button', {
    name: '1: list the orders',
  });
  await expect(active.first()).toBeVisible({ timeout: 30_000 });
  // A figure opens on a single click; a double-click on it never drills into the row.
  await active.first().click();
  const figureDetail = page.getByRole('dialog', { name: /Paper buyer · (Active|Completed)/ });
  await expect(figureDetail.getByRole('button', { name: 'Buy A details' })).toBeVisible();
  await expect(figureDetail.locator('tbody').getByText('Filled', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(figureDetail).toBeHidden();
  const strategiesUrl = page.url();
  await active.first().dblclick();
  await expect(figureDetail).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page).toHaveURL(strategiesUrl);

  // Double-click on the row drills into this run's orders at all dates (brief v0.3 §3.3):
  // the Strategy dropdown names the strategy. Orders has no chips or Clear all (N494).
  await runs
    .getByRole('row', { name: /Paper buyer/ })
    .getByRole('cell')
    // The Type cell: the Number and Strategy cells are links (N615).
    .nth(2)
    .dblclick();
  await expect(page).toHaveURL(/\/execution\/orders\?.*runtime=/);
  await expect(page).not.toHaveURL(/from=/);
  await expect(bar.getByRole('list', { name: 'Active filters' })).toHaveCount(0);
  await expect(bar.getByLabel('Strategy')).toHaveValue(buyer.id);
  await expect(orderRow(page, 'Buy A')).toBeVisible();
  // A fresh load of the drill-in lands the same.
  await page.reload();
  await expect(bar.getByLabel('Strategy')).toHaveValue(buyer.id);
  await expect(orderRow(page, 'Buy A')).toBeVisible();
  // A fresh load of the 24h default, a rolling window, has the order placed minutes ago
  // (N502); Back then returns to the drill-in.
  await page.goto('/execution/orders');
  await expect(page).toHaveURL(/\?date=24h$/);
  await expect(orderRow(page, 'Buy A')).toBeVisible();
  await page.goBack();
  await expect(bar.getByLabel('Strategy')).toHaveValue(buyer.id);
  // Back returns to Strategies; Forward to the drill-in.
  await page.goBack();
  await expect(page).toHaveURL(/\/execution\/strategies/);
  await page.goForward();
  await expect(bar.getByLabel('Strategy')).toHaveValue(buyer.id);
  // Any strategy shows every run again, without a reload.
  await bar.getByLabel('Strategy').selectOption('');
  await expect(page).not.toHaveURL(/runtime=/);
  // The Positions row action: this strategy's positions.
  await toTab('Strategies');
  await runs
    .getByRole('button', { name: /^Show the positions of .*Paper buyer$/ })
    .first()
    .click();
  await expect(page).toHaveURL(new RegExp(`/execution/positions\\?.*strategy=${buyer.id}`));
  await expect(
    page
      .getByRole('table', { name: 'Positions' })
      .getByRole('row', { name: /Paper buyer.*DEMO-A/ }),
  ).toBeVisible();
  await expectNoPageSideScroll(page);
  // Its number opens the strategy's execution page (N615): what it holds, results, cycles.
  await toTab('Strategies');
  await runs
    .getByRole('row', { name: /Paper buyer/ })
    .first()
    .getByRole('link', { name: /^S\d+/ })
    .click();
  await expect(page).toHaveURL(new RegExp(`/execution/strategy/${buyer.id}$`));
  await expect(page.getByRole('heading', { name: 'Results' })).toBeVisible();
  await expect(page.locator('section#positions')).toContainText('DEMO-A');
  await page.goBack();
  await expect(page).toHaveURL(/\/execution\/strategies/);
  // Its Orders button does what the double-click does.
  await toTab('Strategies');
  await runs
    .getByRole('button', { name: /^Show the orders of .*Paper buyer$/ })
    .first()
    .click();
  await expect(page).toHaveURL(/\/execution\/orders\?.*runtime=/);
  // Orders has no Kill switch or Clear all (N494); Any strategy lifts the drill-in.
  await expect(page.getByRole('button', { name: 'Pause all trading' })).toHaveCount(0);
  await bar.getByLabel('Strategy').selectOption('');

  // Its detail drawer shows the source rule and the full event timeline.
  await toTab('Orders');
  await buyRow.getByRole('button', { name: 'Buy A details' }).click();
  const drawer = page.getByRole('dialog', { name: 'Buy A · DEMO-A' });
  await expect(drawer.getByText('Placed by strategy', { exact: false })).toBeVisible();
  const rule = drawer.getByRole('region', { name: 'Source rule' });
  await expect(rule.getByText('Buy 20 DEMO-A', { exact: false })).toBeVisible();
  const timeline = drawer.getByRole('region', { name: 'Timeline' });
  for (const step of ['Risk check passed', 'Sent to the paper broker', 'Accepted by the broker']) {
    await expect(timeline.getByText(step)).toBeVisible();
  }
  await expect(timeline.getByText(/^Filled 20 at /)).toBeVisible();
  await expect(drawer.getByRole('button', { name: 'Cancel order' })).toHaveCount(0);
  await drawer.getByRole('button', { name: 'Close details' }).click();
  await expect(drawer).toBeHidden();

  // A resting limit order shows up as working and can be canceled by hand (§14.3).
  const bid = await createStrategyWithRules(page, baseURL!, 'Resting bid', (ids, account) => ({
    ...enterOnly('DEMO-B', () => [
      {
        ...leg('bid-b', 'Low bid', ids['DEMO-B']!, account, 'buy'),
        orderType: 'limit',
        limitPrice: { kind: 'constant', id: 'lp', value: '1' },
        timeInForce: 'gtc',
      },
    ])(ids, account),
  }));
  // The far-away limit needs a wide price collar to pass the risk check.
  const detail = await (await page.request.get(`/api/v1/strategies/${bid.id}`)).json();
  const widened = await page.request.patch(`/api/v1/strategies/${bid.id}`, {
    headers: { origin: baseURL! },
    data: {
      rowVersion: detail.rowVersion,
      definition: {
        ...detail.definition,
        risk: { ...detail.definition.risk, priceCollarPct: '100' },
      },
    },
  });
  expect(widened.status()).toBe(200);
  const { rowVersion } = await widened.json();
  // Back on Orders before it starts, so the new order arrives live.
  await page.goto('/execution/orders');
  await expect(page.getByRole('status').filter({ hasText: 'Live updates On' })).toBeVisible();
  await startByApi(page, baseURL!, bid.id, rowVersion);

  const bidRow = orderRow(page, 'Low bid');
  await expect(bidRow.getByText('Working', { exact: true })).toBeVisible({ timeout: 30_000 });
  await page.getByLabel('Status', { exact: true }).selectOption('working');
  await expect(orderRow(page, 'Buy A')).toHaveCount(0);
  await bidRow.getByRole('button', { name: 'Low bid details' }).click();
  const bidDrawer = page.getByRole('dialog', { name: 'Low bid · DEMO-B' });
  await bidDrawer.getByRole('button', { name: 'Cancel order' }).click();
  await bidDrawer.getByRole('button', { name: 'Yes, cancel order' }).click();
  await expect(bidDrawer.getByText('Canceled', { exact: true }).first()).toBeVisible({
    timeout: 30_000,
  });
  await expect(bidDrawer.getByRole('region', { name: 'Timeline' })).toContainText(
    'Cancel requested (Canceled by you)',
  );
  await bidDrawer.getByRole('button', { name: 'Close details' }).click();
  await page.getByLabel('Status', { exact: true }).selectOption('all');

  // Orders' header filters run on the server over every order, not one page (list
  // layouts brief v0.2 §8 check 8, N594): a column's values come from all of them.
  const onePage = await (await page.request.get('/api/v1/orders?limit=1')).json();
  expect(onePage.orders).toHaveLength(1);
  const statuses = await (await page.request.get('/api/v1/orders/values?column=status')).json();
  expect(statuses.values.map((v: { value: string }) => v.value).sort()).toEqual([
    'canceled',
    'filled',
  ]);
  // The Status funnel lists them in words; ticking one narrows the list on the server.
  await page.getByRole('button', { name: 'Filter by Status' }).click();
  const statusFilter = page.getByRole('dialog', { name: 'Filter by Status' });
  await expect(statusFilter.getByRole('checkbox', { name: /^Canceled/ })).toBeVisible();
  await statusFilter.getByRole('checkbox', { name: /^Filled/ }).check();
  await statusFilter.getByRole('button', { name: 'Apply' }).click();
  await expect(page).toHaveURL(/[?&]or\.status=v(%3A|:)filled(&|$)/);
  await expect(orderRow(page, 'Low bid')).toHaveCount(0);
  await expect(orderRow(page, 'Buy A')).toBeVisible();
  await page.getByRole('button', { name: 'Clear column filters' }).click();
  await expect(orderRow(page, 'Low bid')).toBeVisible();

  const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
  expect(
    axe.violations
      .filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
  ).toEqual([]);

  // N828: a run holding positions names them in the Stop dialog, with the close choice
  // beside the list (unticked); the close is the person's order. On a phone sheet the
  // list and the choice show without scrolling.
  await page.goto(`/strategy-lab/${buyer.id}`);
  const stopButton = page
    .getByRole('region', { name: 'Execution', exact: true })
    .getByRole('button', { name: 'Stop execution' });
  const stop = page.getByRole('dialog', { name: 'Stop execution?' });
  const held = stop.getByTestId('stop-positions');
  const close = held.getByLabel('Sell to close now (market order)');
  await page.setViewportSize({ width: 390, height: 844 });
  await stopButton.click();
  await expect(held).toContainText('This strategy holds 1 open position');
  await expect(held).toContainText('Long 20 × DEMO-A');
  await expect(held).toContainText('nothing manages it');
  await expect(close).not.toBeChecked();
  await expect(close).toBeInViewport();
  await expect(stop.getByRole('button', { name: 'Stop, leave it open' })).toBeInViewport();
  await stop.getByRole('button', { name: 'Cancel' }).click();
  await page.setViewportSize({ width: 1280, height: 720 });
  await stopButton.click();
  await close.check();
  await stop.getByRole('button', { name: 'Stop and close' }).click();
  await expect(page.getByText('Status: Off')).toBeVisible();

  // A fresh load honours the link's filters (Execution brief Step 0): notifications and
  // "This strategy's orders" open filtered, and the address keeps them.
  // Old /orders links (stored notifications) redirect for good, keeping their filters.
  await page.goto(`/orders?strategy=${bid.id}&view=closed`);
  await expect(page).toHaveURL(/\/execution\/orders\?/);
  await expect(page.locator('select[name="strategy"]')).toHaveValue(bid.id);
  await expect(page.getByLabel('Status', { exact: true })).toHaveValue('closed');
  await expect(orderRow(page, 'Low bid')).toBeVisible();
  await expect(orderRow(page, 'Buy A')).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`[?&]strategy=${bid.id}(&|$)`));
  await expect(page).toHaveURL(/[?&]view=closed(&|$)/);

  await page.goto(`/execution/orders?strategy=${buyer.id}`);
  await expect(page.locator('select[name="strategy"]')).toHaveValue(buyer.id);
  await expect(orderRow(page, 'Low bid')).toHaveCount(0);
  const closeRow = orderRow(page, 'Close DEMO-A');
  await expect(closeRow).toContainText('(you)');
  await expect(closeRow.getByText('Filled', { exact: true })).toBeVisible({ timeout: 30_000 });
  await toTab('Positions');
  await expect(page.getByRole('row', { name: /Paper buyer.*DEMO-A.*Long 20/ })).toHaveCount(0);

  // Positions and Trades left the Strategy Lab page for the strategy's execution page (N615).
  await page.goto(`/strategy-lab/${buyer.id}`);
  await expect(page.getByRole('table', { name: 'Trades' })).toHaveCount(0);
  await expect(page.locator('section#positions')).toHaveCount(0);
  // A stopped strategy stays in Execution › Strategies with its status (N617), and its
  // number still opens its execution page.
  await page.goto('/execution/strategies');
  const stoppedRow = page
    .getByRole('table', { name: 'Strategies in execution' })
    .getByRole('row', { name: /Paper buyer/ });
  await expect(stoppedRow.getByText('Stopped', { exact: true })).toBeVisible({ timeout: 30_000 });
  await stoppedRow.getByRole('link', { name: /^S\d+/ }).click();
  await expect(page).toHaveURL(new RegExp(`/execution/strategy/${buyer.id}$`));
  await expect(page.getByRole('heading', { name: 'Current position' })).toBeVisible();
  // Its Cycles list has header filters and layouts of its own (N595).
  const trades = page.getByRole('table', { name: 'Cycles' });
  await expect(trades.getByRole('button', { name: 'Filter by Reason' })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByRole('button', { name: 'Layout', exact: true })).toBeVisible();

  // Each step was announced in-app (§16.3), unread until marked read.
  await page.getByRole('link', { name: /^Notifications/ }).click();
  await expect(page).toHaveURL(/\/notifications$/);
  const notices = page.getByRole('list', { name: 'Notifications' });
  // Strategy notices name the strategy with its S number first (N284).
  for (const title of [
    /^(S\S+ )?Paper buyer started on paper, unread$/,
    /^Buy A filled, unread$/,
    /^(S\S+ )?Paper buyer stopped, unread$/,
  ]) {
    await expect(notices.getByRole('listitem', { name: title })).toBeVisible();
  }
  await page.getByRole('button', { name: 'Mark all as read' }).click();
  await expect(notices.getByRole('listitem', { name: 'Buy A filled' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Mark all as read' })).toHaveCount(0);
});

/** The page is no wider than the window: a wide table scrolls inside its own box (N567). */
async function expectNoPageSideScroll(page: Page) {
  await expect
    .poll(() =>
      page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      ),
    )
    .toBeLessThanOrEqual(0);
}
