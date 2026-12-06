import { expect, type Page } from '@playwright/test';
import { instrumentIds } from './backtest-fixtures';
import { signUpAndVerify, test, uniqueEmail } from './fixtures';

/**
 * The production profile's acceptance (N636, N637; ADR 0170 A2 to A4). Runs only
 * with playwright.production.config.ts, where web and worker start with
 * DEPLOY_PROFILE=production and no Research database: the research surfaces are
 * absent, pairing is refused, the worker's job list holds no research loop, and a
 * price/volume state machine still runs end to end on paper.
 */

const WORKER = `http://localhost:${Number(process.env.E2E_PORT ?? 3100) + 1001}`;
const shots = process.env.TM_SHOTS;
const shot = async (page: Page, name: string) => {
  if (shots) await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true });
};

const RESEARCH_LOOPS = [
  'backtests',
  'options_recording',
  'live_chains',
  'events_recording',
  'short_interest',
  'fear_greed',
  'index_strip',
  'price_ranges',
  'group_membership',
  'ml_snapshots',
  'pattern_snapshots',
  'event_paths',
  'companion_inbox',
  'companion_fetch',
  'stock_screens',
  'price_charts',
  'watch_quotes',
  'company_reports',
  'uncovered_probe',
];

/** DEMO-A's close against its 20-day average picks the state (the worker test's machine). */
function priceVolumeMachine(a: string, b: string) {
  const g = (id: string, ...children: unknown[]) => ({
    kind: 'group',
    id,
    op: 'and',
    negate: false,
    children,
  });
  return {
    form: 'state_machine',
    machineVersion: 1,
    trade: { kind: 'signals', instrumentIds: [a] },
    machine: {
      states: [
        { id: 'INVESTED', name: 'Invested', targets: [{ instrumentId: a, weightPct: '50' }] },
        { id: 'DEFENSIVE', name: 'Defensive', targets: [{ instrumentId: b, weightPct: '30' }] },
      ],
      rows: [
        {
          id: 'r1',
          outcome: { kind: 'go', stateId: 'DEFENSIVE' },
          condition: g(
            'g1',
            {
              kind: 'comparison',
              id: 'c1',
              left: {
                kind: 'metric',
                id: 'm1',
                metric: 'ma_distance',
                params: { period: 20 },
                instrumentId: a,
              },
              operator: 'lte',
              right: { kind: 'constant', id: 'k1', value: '-0.5' },
            },
            {
              kind: 'comparison',
              id: 'c2',
              left: {
                kind: 'metric',
                id: 'm2',
                metric: 'relative_volume',
                params: {},
                instrumentId: a,
              },
              operator: 'gt',
              right: { kind: 'constant', id: 'k2', value: '100' },
            },
          ),
        },
        { id: 'r2', outcome: { kind: 'go', stateId: 'INVESTED' } },
      ],
    },
    execution: {
      legTimeoutSec: 60,
      onLegFailure: 'cancel_remaining',
      marketHoursPolicy: 'queue',
      holidayCalendar: 'NYSE',
      staleDataSec: 60,
    },
    risk: {},
  };
}

test('production profile: research absent, pairing refused, worker free of research loops, a price/volume state machine trades on paper', async ({
  page,
  baseURL,
}) => {
  test.setTimeout(240_000);
  const headers = { origin: baseURL! };
  await signUpAndVerify(page, uniqueEmail('prod'));

  // A3: no Quantitative Research in the navigation.
  const nav = page.getByRole('navigation', { name: 'Primary' });
  await expect(nav.getByRole('link', { name: 'Trading Strategy' })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Quantitative Research' })).toHaveCount(0);
  await shot(page, '01-strategy-lab-no-research-nav');

  // The research pages answer 404, as missing pages do.
  for (const path of [
    '/research/open',
    '/research/watch-list',
    '/research/patterns',
    '/research/screener',
    '/settings/research-storage',
  ]) {
    const res = await page.request.get(path);
    expect(res.status(), path).toBe(404);
  }
  await page.goto('/research/patterns');
  await shot(page, '02-research-patterns-404');
  await page.goto('/settings/profile');
  await expect(page.getByRole('link', { name: 'Local research storage' })).toHaveCount(0);
  await shot(page, '03-settings-no-research-storage');

  // A2: companion pairing refused; the companion API is absent.
  for (const path of ['/api/companion/v1/hello', '/api/companion/v1/pushes']) {
    const res = await page.request.post(path, { headers, data: {} });
    expect(res.status(), path).toBe(404);
  }

  // The worker's job list: the profile, and no research loop running.
  const health = await (await page.request.get(`${WORKER}/healthz`)).json();
  expect(health.profile).toBe('production');
  expect(health.loops).toEqual(
    expect.arrayContaining(['runtimes', 'valuations', 'broker_checks', 'feed_checks']),
  );
  for (const loop of RESEARCH_LOOPS) expect(health.loops).not.toContain(loop);
  test.info().annotations.push({ type: 'worker /healthz', description: JSON.stringify(health) });

  // A state machine reading price and volume only (ma_distance, relative_volume).
  const scratch = await (
    await page.request.post('/api/v1/strategies', { data: { name: 'Scratch' }, headers })
  ).json();
  const ids = await instrumentIds(page, scratch.id);
  const created = await page.request.post('/api/v1/strategies', {
    data: {
      name: 'Production profile machine',
      definition: priceVolumeMachine(ids['DEMO-A']!, ids['DEMO-B']!),
    },
    headers,
  });
  expect(created.status()).toBe(201);
  const machine = (await created.json()) as { id: string; rowVersion: number };
  const tested = await page.request.patch(`/api/v1/strategies/${machine.id}`, {
    data: { rowVersion: machine.rowVersion, status: 'under_testing' },
    headers,
  });
  expect(tested.status()).toBe(200);
  const { rowVersion } = (await tested.json()) as { rowVersion: number };

  // Back tests are absent: the API refuses them.
  const bt = await page.request.post(`/api/v1/strategies/${machine.id}/backtests`, {
    headers,
    data: {},
  });
  expect(bt.status()).toBe(404);

  // A4 readout: eligible; and no Back test section on the page.
  await page.goto(`/strategy-lab/${machine.id}`);
  const readout = page.getByTestId('live-eligibility');
  await expect(readout).toContainText('Eligible for live');
  await expect(page.getByRole('region', { name: 'Back test', exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Back test' })).toHaveCount(0);

  // Start on paper, confirm after the replay, and watch the Start rebalance fill.
  const validation = await (
    await page.request.post(`/api/v1/strategies/${machine.id}/validate`, { headers })
  ).json();
  expect(validation.errors).toEqual([]);
  const started = await page.request.post(`/api/v1/strategies/${machine.id}/start`, {
    headers,
    data: {
      rowVersion,
      mode: 'paper',
      confirmed: true,
      acknowledgedWarnings: [...new Set(validation.warnings.map((w: { code: string }) => w.code))],
    },
  });
  expect(started.status()).toBe(200);
  const detail = (await started.json()) as { run: { runtimeId: string } };
  const runtimeId = detail.run.runtimeId;
  await expect(async () => {
    const res = await page.request.post(
      `/api/v1/strategies/${machine.id}/runs/${runtimeId}/confirm-start`,
      { headers },
    );
    expect(res.status()).toBe(200);
  }).toPass({ timeout: 60_000, intervals: [1000] });
  await expect(async () => {
    const list = await (await page.request.get('/api/v1/orders?view=all')).json();
    const filled = (list.orders as { strategyId: string; state: string }[]).filter(
      (o) => o.strategyId === machine.id && o.state === 'filled',
    );
    expect(filled.length).toBeGreaterThan(0);
  }).toPass({ timeout: 120_000, intervals: [2000] });
  await page.goto(`/strategy-lab/${machine.id}`);
  await expect(page.getByTestId('live-eligibility')).toContainText('Eligible for live');
  await shot(page, '04-machine-strategy-page');
  await page.goto('/execution/orders?date=all');
  const orders = page.getByRole('table', { name: 'Orders' });
  await expect(orders).toContainText('Rebalance to Invested');
  await expect(orders).toContainText('Filled');
  await shot(page, '05-execution-orders-filled');

  // The ML-score fixture: the page says it is not eligible, and why.
  const ml = await page.request.post('/api/v1/strategies', { data: { name: 'ML score' }, headers });
  const mlBase = await (
    await page.request.get(`/api/v1/strategies/${(await ml.json()).id}`)
  ).json();
  const mlDef = {
    ...mlBase.definition,
    entry: {
      ...mlBase.definition.entry,
      condition: {
        kind: 'group',
        id: 'eg',
        op: 'and',
        negate: false,
        children: [
          {
            kind: 'comparison',
            id: 'ml',
            operator: 'gt',
            left: {
              kind: 'metric',
              id: 'mls',
              metric: 'ml.score',
              params: { modelKey: 'sp500-21d' },
              instrumentId: ids['DEMO-A'],
            },
            right: { kind: 'constant', id: 'mlk', value: '0.6' },
          },
        ],
      },
    },
  };
  const mlSaved = await page.request.patch(`/api/v1/strategies/${mlBase.id}`, {
    data: { rowVersion: mlBase.rowVersion, definition: mlDef },
    headers,
  });
  expect(mlSaved.status()).toBe(200);
  await page.goto(`/strategy-lab/${mlBase.id}`);
  await expect(page.getByTestId('live-eligibility')).toContainText(
    'Not eligible for live: it reads ML score',
  );
  await page.getByTestId('live-eligibility').scrollIntoViewIfNeeded();
  await shot(page, '06-ml-score-not-eligible');
});
