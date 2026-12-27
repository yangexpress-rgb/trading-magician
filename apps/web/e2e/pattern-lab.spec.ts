import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';
import { createDb, setPlatformAdmin, sql } from '@tm/db';
import { outlookReleaseAt, outlookShownDay } from '@tm/domain';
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

const summary = {
  version: 1,
  asOf: '2026-12-17',
  vixCarried: true,
  regime: {
    days: ['2026-12-16', '2026-12-17'],
    spyVsSma200: [-0.025, -0.0199],
    spyRet20: [-0.06, -0.0495],
    spyRet1: [-0.01, 0.0329],
    vix: [25.1, 23.77],
    vixVsMa20: [1.03, 0.9858],
    breadth200: [0.49, 0.504],
  },
  rules: [
    {
      rule: 'cap_strict',
      signals: 0,
      members: 503,
      rows: [
        {
          symbol: 'ORCL',
          sector: 'Information Technology',
          signal: false,
          met: 4,
          of: 5,
          missed: ['mkt_spy_ret_1'],
          ret1: -0.061,
          ret5: -0.08,
          ret60: -0.31,
          maDist200: null,
          rsi2: 3.2,
          relVolume: 2.4,
          rankValue: -0.22,
        },
      ],
    },
    { rule: 'cap_ndx', signals: 0, members: 101, rows: [] },
    { rule: 'pullback_v3b', signals: 0, members: 503, rows: [] },
  ],
};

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

/** One 9:10 AM snapshot of the index outlook (N794): baselines only, SPX with a setup. */
const outlookIndexes = (['spx', 'ndx'] as const).map((index) => ({
  index,
  predictions: [
    { label: 'cc', source: 'base', pUp: 0.54 },
    { label: 'cc', source: 'vix', pUp: 0.57 },
    { label: 'oc', source: 'base', pUp: 0.53 },
  ],
  setups: index === 'spx' ? [{ key: 'washout', name: 'Washout bounce' }] : [],
  vix: 20,
  impliedMove: null,
  coverage: null,
  rebuiltClose: false,
  // NDX carries members whose weight is not yet confirmed (reading 35).
  weightsEstimated: index === 'ndx' ? { members: ['ANT', 'SPCX'], weight: 0.081 } : null,
  // NDX's range from VIX scaled by realized volatility (VXN not yet out); SPX's snapshot is
  // shaped as before ranges were sent, so the card works it out from VIX.
  ...(index === 'ndx'
    ? { expectedRange: { move: 0.0174, source: 'vix_scaled', level: 20, ratio: 1.38 } }
    : {}),
}));

/** The overnight number made before the prior close (N811). */
const overnightIndexes = (['spx', 'ndx'] as const).map((index) => ({
  index,
  predictions: [{ label: 'co', source: 'base', pUp: 0.55 }],
  headline: [{ label: 'co', source: 'base' }],
  setups: [],
  vix: null,
  impliedMove: null,
  coverage: null,
  rebuiltClose: false,
}));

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
    // The daily summary (N791): 2026-12-17 as the ML host computed it, one near miss.
    await research.db.execute(sql`
      insert into lab_artifact (kind, connection_id, source, made_at, payload)
      values ('ml_summary', ${randomUUID()}::uuid, 'e2e', ${madeAt}::timestamptz,
              ${JSON.stringify(summary)}::text::jsonb)`);
  } finally {
    await research.close();
  }
  // The index outlook's frozen numbers for the session shown, and a finished session (N794).
  const shown = outlookShownDay(new Date());
  if (!shown) throw new Error('No session to show');
  const core = createDb(process.env.DATABASE_URL ?? '', { max: 1 });
  try {
    // Each run's numbers as if they came in when due: a number in after its period starts is missed.
    const runs = [
      ['preclose', outlookReleaseAt(shown, 'co'), overnightIndexes],
      ['preopen', outlookReleaseAt(shown, 'cc'), outlookIndexes],
    ] as const;
    for (const [snapshot, at, indexes] of runs)
      await core.db.execute(sql`
        insert into index_outlook_snapshot
          (day, snapshot, received_at, frozen_at, version, code_version, indexes)
        values (${shown}::date, ${snapshot}, ${at.toISOString()}::timestamptz,
                ${at.toISOString()}::timestamptz, 'baselines-e2e', 'index-outlook 1',
                ${JSON.stringify(indexes)}::text::jsonb)
        on conflict do nothing`);
    await core.db.execute(sql`
      insert into index_outlook_outcome
        (day, index_id, cc, co, oc, rebuilt_close, code_version, received_at)
      values ('2026-01-05', 'spx', -0.004, 0.001, -0.005, false, 'index-outlook 1', now())
      on conflict do nothing`);
  } finally {
    await core.close();
  }

  await signUpAndVerify(page, uniqueEmail('pattern-lab'));
  await page
    .getByRole('navigation', { name: 'Primary' })
    .getByRole('link', { name: 'Patterns' })
    .click();
  await expect(page).toHaveURL(/\/pattern-lab$/);
  // Patterns › Daily outlook: the tabs are the heading (N755; tabs spec v1).
  await expect(page.getByRole('heading', { level: 1, name: 'Patterns' })).toBeVisible();
  const tabs = page.getByRole('navigation', { name: 'Patterns' });
  await expect(tabs.getByRole('link', { name: 'Daily outlook' })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await expect(tabs.getByRole('link', { name: 'Discovery' })).not.toHaveAttribute(
    'aria-current',
    'page',
  );
  // Daily outlook holds no Data, Discovery runs or Advanced.
  await expect(page.getByTestId('lab-data-lines')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Discovery runs' })).toHaveCount(0);
  await expect(page.getByTestId('lab-advanced')).toHaveCount(0);

  // The index outlook card (N793): everyone sees it; only admins get the call form.
  const outlook = page.getByTestId('lab-outlook');
  await expect(outlook.getByRole('heading', { name: 'Index outlook' })).toBeVisible();
  await expect(outlook).toContainText('not a trading signal');
  await expect(outlook.getByTestId('outlook-call-form')).toHaveCount(0);
  // The frozen numbers (N794) as one table laid out like How it went (owner, 2026-12-23):
  // Overnight, Session, Whole day per index; each cell the benchmark and the ML model.
  await expect(outlook.getByRole('heading', { name: '1. The system’s outlook' })).toBeVisible();
  await expect(outlook.getByRole('heading', { name: '2. Your call (optional)' })).toBeVisible();
  const numbers = outlook.getByTestId('outlook-numbers');
  await expect(numbers.getByRole('table')).toBeVisible();
  await expect(numbers.getByRole('columnheader', { name: 'Whole day' })).toHaveCount(2);
  const spxCc = numbers.getByTestId('outlook-row-spx-cc');
  // The prior session's weekday depends on the day the test runs.
  await expect(spxCc).toHaveAttribute('title', /^Close above \w+'s close\./);
  await expect(spxCc).toContainText('Benchmark 57%');
  await expect(spxCc).toContainText('9:10 AM run');
  // Each row is released once, before its period: overnight from the run before the prior close.
  const spxCo = numbers.getByTestId('outlook-row-spx-co');
  await expect(spxCo).toContainText('Benchmark 55%');
  await expect(spxCo).toContainText(/(3:55|12:55) PM run/);
  // The range per index, named by its source (owner, 2026-12-18): NDX no longer shows SPX's.
  await expect(outlook.getByRole('region', { name: 'S&P 500 (SPX)' })).toContainText(
    'Typical one-day move: about ±1.26% (from the VIX at 20.00).',
  );
  await expect(outlook.getByRole('region', { name: 'Nasdaq-100 (NDX)' })).toContainText(
    'Typical one-day move: about ±1.74% (from the VIX at 20.00, scaled to the Nasdaq-100).',
  );
  await expect(outlook.getByTestId('outlook-setups-spx')).toContainText(
    'Washout bounce (not yet proven; 9:10 AM run)',
  );
  await expect(outlook.getByTestId('outlook-weights-estimated-ndx')).toContainText(
    'Weights estimated: ANT, SPCX (8.10% of the index)',
  );
  await expect(outlook.getByTestId('outlook-weights-estimated-spx')).toHaveCount(0);
  await expect(outlook).toContainText('No machine-learning model has passed its tests yet');
  await expect(outlook.getByTestId('outlook-received')).toContainText(
    /Overnight: released \w+, .+ (3:55|12:55) PM ET\. Session and whole day: released .+ 9:10 AM ET\./,
  );
  // How it went (owner, 2026-12-21): one table by date, closed until opened.
  const history = outlook.getByTestId('outlook-history');
  await expect(history.getByRole('table')).toBeHidden();
  await history.locator('summary').click();
  await expect(history.getByRole('table')).toBeVisible();
  const row = history.getByTestId('outlook-history-2026-01-05');
  await expect(row).toContainText('−0.40%');
  await expect(row).toContainText('−0.50%');

  // No computer is the ML host in this run, so the page says so (on both tabs).
  const host = page.getByTestId('lab-host-line');
  await expect(host).toHaveAttribute('data-state', /never|offline/);
  await expect(host).toContainText('Trading is unaffected');

  // Market regime and today's rule signals (UI spec v1 §2, §3; N791).
  const regime = page.getByTestId('lab-regime');
  await expect(regime).toContainText('as of the Dec 17, 2026 close');
  await expect(regime.locator('[data-tile="spy200"]')).toContainText('−1.99%');
  await expect(regime.locator('[data-tile="vix"]')).toContainText('23.77');
  // A carried VIX shows the note and no day change (it would read 0).
  await expect(regime.locator('[data-tile="vix"]')).toContainText(
    'Carried from the session before',
  );
  await expect(regime.locator('[data-tile="vix"]').getByTestId('tile-change')).toHaveCount(0);
  await expect(regime.locator('[data-tile="vix"]').getByTestId('tile-note')).toHaveCount(0);
  await expect(regime.locator('[data-gate="s00181"]')).toContainText('VIX from the session before');
  await expect(regime.locator('[data-tile="spy200"]').getByTestId('tile-change')).toHaveCount(1);
  await expect(regime.locator('[data-tile="breadth"]')).toContainText('50.40%');
  await expect(regime.locator('[data-gate]')).toHaveCount(3);
  await expect(regime.locator('[data-gate][data-on="false"]')).toHaveCount(3);
  const signals = page.getByTestId('lab-signals');
  await expect(signals.getByTestId('lab-rule-line')).toContainText('0 signals today');
  await expect(signals.locator('tr[data-signal="false"]')).toContainText(
    'missed: SPY not down on the day (+3.29%)',
  );
  await signals.getByRole('tab', { name: /S00402 pullback/ }).click();
  await expect(signals).toContainText('No stock met the conditions');

  // Patterns › Discovery (tabs spec v1): the host line, Data, runs and Advanced; no outlook,
  // regime or signals.
  await tabs.getByRole('link', { name: 'Discovery' }).click();
  await expect(page).toHaveURL(/\/pattern-lab\/discovery$/);
  await expect(tabs.getByRole('link', { name: 'Discovery' })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await expect(page.getByTestId('lab-host-line')).toHaveAttribute('data-state', /never|offline/);
  await expect(page.getByTestId('lab-outlook')).toHaveCount(0);
  await expect(page.getByTestId('lab-regime')).toHaveCount(0);
  await expect(page.getByTestId('lab-signals')).toHaveCount(0);
  const data = page.getByTestId('lab-data-lines');
  await expect(data).toContainText('781 of 812 members since Jan 4, 2016 priced');
  await expect(data).toContainText('all 1 point-in-time checks passed');

  // A click on the open tab reloads the page, as Cmd+R does (N908).
  await page.evaluate(() => {
    (window as unknown as { tmMarker?: number }).tmMarker = 1;
  });
  await Promise.all([
    page.waitForEvent('load'),
    tabs.getByRole('link', { name: 'Discovery' }).click(),
  ]);
  await expect(page).toHaveURL(/\/pattern-lab\/discovery$/);
  expect(
    await page.evaluate(() => (window as unknown as { tmMarker?: number }).tmMarker),
  ).toBeUndefined();

  const run = page.getByRole('button', { name: 'New discovery run' });
  await expect(run).toBeDisabled();
  // The button sits at the top of Discovery runs, above the list (N907).
  const runsSection = page.locator('[aria-labelledby="lab-runs-heading"]');
  await expect(
    runsSection
      .locator('#lab-runs-heading + div')
      .getByRole('button', { name: 'New discovery run' }),
  ).toBeVisible();
  // Only admins start discovery runs at first (O318, N744).
  await expect(page.locator('#lab-run-reason')).toContainText('Only admins can start');
  expect((await page.goto('/pattern-lab/new'))?.status()).toBe(404);
  await page.goto('/pattern-lab/discovery');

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
  await page.goto('/pattern-lab/discovery');
  // No computer is the ML host in this run: the button says why it is off (U6).
  await expect(page.getByRole('button', { name: 'New discovery run' })).toBeDisabled();
  await expect(page.locator('#lab-run-reason')).toContainText('Needs the ML host to be online');
  await page.goto('/pattern-lab');

  // The owner's pre-open call (N793): taken from the prior close until 09:30 New York, then
  // frozen. During a session the card says when calls open instead.
  const outlook = page.getByTestId('lab-outlook');
  const spx = outlook.getByLabel(/^S&P 500 (today|on )/);
  if (await spx.isVisible()) {
    // "How sure?" is greyed until a direction is picked (card wording spec v1).
    await expect(outlook.getByLabel('How sure, S&P 500?')).toBeDisabled();
    await spx.selectOption('up');
    await outlook.getByLabel('How sure, S&P 500?').selectOption('70');
    await outlook.getByLabel('Why? (optional)').fill('e2e call');
    await outlook.getByRole('button', { name: 'Save my call' }).click();
    const calls = outlook.getByTestId('outlook-calls');
    await expect(calls).toContainText('Your call: S&P 500 up, 70% sure.');
    await expect(calls).toContainText('e2e call');
    // Until the open a new entry replaces the call; the record says it was revised (N794).
    await outlook.getByLabel(/^S&P 500 (today|on )/).selectOption('down');
    await outlook.getByLabel('How sure, S&P 500?').selectOption('60');
    await outlook.getByRole('button', { name: 'Save my call' }).click();
    await expect(calls).toContainText('Your call: S&P 500 down, 60% sure.');
    await expect(calls).toContainText(/revised (once|\d+ times)/);
    await expect(calls).not.toContainText('up, 70%');
  } else if ((await outlook.getByTestId('outlook-calls').count()) === 0) {
    await expect(outlook.getByTestId('outlook-call-closed')).toContainText(
      'Calls for today closed at 9:30 AM',
    );
  }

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

test('a finished run shows its ranked cards and opens the lockbox once (N747, N748)', async ({
  page,
}) => {
  const coreUrl = process.env.DATABASE_URL;
  const researchUrl = process.env.RESEARCH_DATABASE_URL;
  if (!coreUrl || !researchUrl)
    throw new Error('DATABASE_URL and RESEARCH_DATABASE_URL are required');
  const core = createDb(coreUrl, { max: 1 });
  const research = createDb(researchUrl, { max: 1 });
  let runNo = 0;
  try {
    const [run] = await core.db.execute<{ id: string; run_no: number }>(sql`
      with o as (
        insert into lab_objective (definition, search_from, search_to, lockbox_from, lockbox_to)
        values (${JSON.stringify({
          universe: 'sp500',
          side: 'long',
          win: { kind: 'triple_barrier', targetPct: 6, stopPct: 4, sessions: 10 },
          costs: { slippageBps: 5 },
          searchFrom: '2016-01-04',
          searchTo: '2024-12-31',
        })}::text::jsonb, '2016-01-04', '2024-12-31', '2025-01-02', '2026-12-16')
        returning id)
      insert into lab_run (run_no, objective_id, seed, trial_cap, max_conditions, status, message,
                           started_at, finished_at)
      select coalesce((select max(run_no) from lab_run), 0) + 1, o.id, 42, 50000, 3, 'done',
             '1 of 1 combinations hold up (41,200 tries).', now() - interval '1 hour', now()
        from o returning id::text, run_no`);
    runNo = run!.run_no;
    const s = {
      events: 640,
      days: 410,
      sessions: 820,
      mean: 0.0021,
      sharpe: 0.21,
      t: 4.2,
      hitRate: 0.47,
    };
    const result = {
      runId: run!.id,
      engine: 'lab-engine 1',
      seed: 42,
      fingerprint: 'e2e0fingerprint',
      seconds: { load: 40, total: 2_400 },
      folds: [2017, 2018],
      trials: {
        total: 50_000,
        search: 41_200,
        control: 8_800,
        effective: 3_100,
        effectiveRatio: 0.075,
        perFold: 3_125,
      },
      features: [
        { col: 0, column: 'rsi:2', folds: 8, meanImportance: 0.01, stable: true, oneYear: false },
      ],
      screens: [{ testYear: 2017, aucTrees: 0.54, aucLogistic: 0.52, top: ['rsi:2'] }],
      candidates: [
        {
          key: '0:le:0.2',
          atoms: [{ col: 0, column: 'rsi:2', side: 'le', q: 0.2, level: 18.5 }],
          foldsChosen: 2,
          years: [
            { year: 2017, levels: [18], ...s },
            { year: 2018, levels: [19], ...s },
          ],
          ...s,
          dsrRaw: 0.97,
          dsrEffective: 0.99,
          yearsPositive: 2,
          bias: {
            missingEvents: 12,
            worstExcess: -0.06,
            worstMean: 0.0019,
            worstDsrEffective: 0.98,
            departedExcess: -0.001,
            averageMean: 0.002,
          },
          stability: { again: 4, shares: [1, 0.8, 0.7, 0.6, 0.2] },
          verdict: { code: 'holds_up', text: 'Holds up' },
        },
      ],
      stability: {
        provisional: true,
        ran: true,
        reruns: 5,
        need: 4,
        change: 0.000001,
        share: 0.5,
        heldUp: 1,
        passed: 1,
      },
      control: { candidates: 30, p95: 2.4, best: 2.9 },
      method: { days: 800, mean: 0.0015, t: 3.1, controlT: 0.4 },
      dataset: { rows: 1_100_000, days: 2_260, features: 84, unpricedByYear: { '2017': 9_000 } },
    };
    await research.db.execute(sql`
      insert into lab_artifact (kind, connection_id, source, made_at, payload)
      values ('run_result', ${randomUUID()}::uuid, 'e2e', now(),
              ${JSON.stringify({ runId: run!.id, madeAt: new Date().toISOString(), result })}::text::jsonb)`);
  } finally {
    await Promise.all([core.close(), research.close()]);
  }

  const email = uniqueEmail('pattern-lab-lockbox');
  await signUpAndVerify(page, email, 'Lockbox Admin');
  await makeAdmin(email);
  await page.goto(`/pattern-lab/runs/${runNo}`);
  const results = page.getByTestId('lab-run-results');
  await expect(results).toContainText('1 of 1 combinations hold up (41,200 tries).');
  await expect(results.getByTestId('lab-stability')).toContainText(
    'Provisional: only two planted rules were used to choose its numbers.',
  );
  const card = page.getByTestId('lab-candidate');
  await expect(card).toHaveAttribute('data-verdict', 'holds_up');
  await expect(card.getByTestId('lab-candidate-stability')).toContainText(
    'held up again in 4 of 5 slightly changed reruns; needs 4 (provisional)',
  );
  await expect(card).toContainText('≤ 18.50 (its 20th percentile)');
  await expect(card).toContainText('Score after correcting for the search: 99.00%, needs 95.00%');
  // Per trade: the all-days average over the days with a signal (0.21% × 820 / 410).
  await expect(card).toContainText('0.42% above the index average per trade');
  await expect(card.getByTestId('lab-candidate-years')).toContainText('Above average per trade');
  await expect(card.getByTestId('lab-candidate-years')).toContainText('2018');
  await card.getByRole('button', { name: 'Open the lockbox' }).click();
  await expect(card.getByTestId('lab-lockbox-result')).toContainText('waiting for the ML host');
  await expect(card.getByRole('button', { name: 'Open the lockbox' })).toHaveCount(0);

  // An admin can repeat the run as a benchmark once the ML host is online (N807). It is off here.
  await page.getByRole('button', { name: 'Run again as a benchmark' }).click();
  await expect(page.getByText('The ML host is offline, so a benchmark')).toBeVisible();

  // A finished benchmark says what it repeats, never offers the lockbox, and is listed apart.
  const again = createDb(coreUrl, { max: 1 });
  const artifacts = createDb(researchUrl, { max: 1 });
  let benchmarkNo = 0;
  try {
    const [benchmark] = await again.db.execute<{ id: string; run_no: number }>(sql`
      insert into lab_run (run_no, objective_id, seed, trial_cap, max_conditions, status, message,
                           started_at, finished_at, benchmark_of)
      select (select max(run_no) from lab_run) + 1, objective_id, seed, trial_cap, max_conditions,
             'done', message, now() - interval '12 minutes', now(), id
        from lab_run where run_no = ${runNo} returning id::text, run_no`);
    benchmarkNo = benchmark!.run_no;
    await artifacts.db.execute(sql`
      insert into lab_artifact (kind, connection_id, source, made_at, payload)
      select 'run_result', ${randomUUID()}::uuid, 'e2e', now(),
             jsonb_set(jsonb_set(a.payload, '{runId}', to_jsonb(${benchmark!.id}::text)),
                       '{result,runId}', to_jsonb(${benchmark!.id}::text))
        from lab_artifact a
       where a.kind = 'run_result' and a.source = 'e2e'
       order by a.made_at desc limit 1`);
  } finally {
    await Promise.all([again.close(), artifacts.close()]);
  }
  await page.goto(`/pattern-lab/runs/${benchmarkNo}`);
  await expect(
    page.getByRole('heading', {
      level: 1,
      name: `Benchmark run ${benchmarkNo}, repeating run ${runNo}`,
    }),
  ).toBeVisible();
  await expect(page.getByTestId('lab-benchmark-note')).toContainText('not a discovery attempt');
  await expect(page.getByTestId('lab-candidate')).toHaveAttribute('data-verdict', 'holds_up');
  await expect(page.getByRole('button', { name: 'Open the lockbox' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Run again as a benchmark' })).toHaveCount(0);
  await page.goto('/pattern-lab/discovery');
  await expect(page.getByTestId('lab-benchmarks')).toContainText(`Run ${benchmarkNo}`);
  await expect(page.getByTestId('lab-benchmarks')).toContainText(`Run ${runNo}`);
});

test('Patterns › Setup lists jobs, data and switches; a phone gets cards (N909)', async ({
  page,
}) => {
  const email = uniqueEmail('pattern-lab-setup');
  await signUpAndVerify(page, email, 'Setup Admin');
  // A member sees only that the tab is the owner's.
  await page.goto('/pattern-lab/setup');
  await expect(page.getByText('Only the owner sees Setup')).toBeVisible();
  await makeAdmin(email);
  await page.goto('/pattern-lab/setup');
  const tabs = page.getByRole('navigation', { name: 'Patterns' });
  await expect(tabs.getByRole('link', { name: 'Setup' })).toHaveAttribute('aria-current', 'page');
  for (const name of ['Where things run', 'Scheduled jobs', 'Data', 'Choices in force'])
    await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
  // Jobs, Data and Choices start closed, and so do the job groups (the owner, 2026-12-27).
  const jobs = page.getByRole('table', { name: 'Index outlook jobs' });
  await expect(jobs).toBeHidden();
  await page.locator('summary', { hasText: 'Scheduled jobs' }).click();
  await expect(jobs).toBeHidden();
  await page.locator('summary', { hasText: 'Index outlook' }).click();
  await expect(jobs).toContainText('Pre-open outlook');
  await expect(jobs).toContainText('Trading days, 9:10 AM');
  // No Studio has reported in this run.
  await expect(page.getByText('The Studio has not sent its setup report yet')).toBeVisible();
  await expect(page.locator('body')).not.toContainText('/Users/');

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole('table', { name: 'Index outlook jobs' })).toBeHidden();
  const cards = page.getByRole('list', { name: 'Index outlook jobs' });
  await expect(cards).toBeVisible();
  await expect(cards.getByText('Mac Studio · Trading days, 9:10 AM')).toBeVisible();
  // Nothing pans sideways on a phone.
  const wide = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(wide).toBe(false);
});
