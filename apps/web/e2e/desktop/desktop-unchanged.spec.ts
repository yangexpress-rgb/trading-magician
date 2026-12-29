import { expect, type Page } from '@playwright/test';
import { createStrategyWithRules, group, leg, series } from '../backtest-fixtures';
import { signUpAndVerify, test, uniqueEmail } from '../fixtures';

/**
 * Mobile cockpit brief v0.2 §4, check 6: the desktop does not change.
 *
 * At 1280 × 800, each main page is compared with a screenshot taken from main
 * before any phone work (the PNGs beside this file), and with its accessibility
 * role tree (names and text removed, so live figures don't matter). Phone-only
 * parts carry `data-phone` and must not be on a desktop page at all.
 *
 * The data is made the same way every run: one paper strategy that buys 20
 * DEMO-A and holds, and one empty strategy. What changes from run to run (the
 * email, dates and times, prices, amounts, S numbers) is masked: a mask keeps
 * the element's box, so the layout is still compared. The browser's clock is
 * stopped at the start, so "3 s ago" style text does not tick.
 *
 * The screenshots are made in CI only (fonts differ elsewhere): when a page
 * changes on purpose, take the new PNG from the failed run's report.
 */

const comparison = (id: string, instrumentId: string, operator: 'gt' | 'lt') => ({
  kind: 'comparison',
  id,
  operator,
  left: { kind: 'market', id: `${id}-px`, ...series(instrumentId) },
  right: { kind: 'constant', id: `${id}-k`, value: '1' },
});
const whileTrue = { mode: 'while_true', cooldownBars: 0, confirmationBars: 0 };

/** Pages compared, by name. `{id}` is the paper strategy. */
const PAGES: readonly {
  name: string;
  path: string;
  ready: (page: Page) => Promise<void>;
  /** Pixels a page may differ by, where masked live text can move a column by a pixel. */
  maxDiffPixels?: number;
}[] = [
  {
    name: 'strategy-lab',
    path: '/strategy-lab',
    ready: (p) => expect(p.getByRole('link', { name: 'Baseline buyer' }).first()).toBeVisible(),
  },
  {
    name: 'strategy',
    path: '/strategy-lab/{id}',
    ready: (p) => expect(p.getByRole('region', { name: 'Execution', exact: true })).toBeVisible(),
  },
  {
    name: 'execution-strategies',
    path: '/execution/strategies',
    ready: (p) =>
      expect(p.getByRole('table', { name: 'Strategies in execution' })).toContainText(
        'Baseline buyer',
      ),
  },
  {
    name: 'execution-orders',
    path: '/execution/orders?date=all',
    ready: (p) => expect(p.getByRole('table', { name: 'Orders' })).toContainText('Buy A'),
  },
  {
    name: 'execution-positions',
    path: '/execution/positions',
    ready: (p) => expect(p.locator('main table').first()).toContainText('DEMO-A'),
    // The masked Last fill time's width varies run to run and shifts the header by 1 px.
    maxDiffPixels: 800,
  },
  {
    name: 'performance',
    path: '/performance',
    // Contributions appear after the worker's first valuation (every 10 s in tests).
    ready: (p) =>
      expect(async () => {
        await p.reload();
        await expect(p.getByRole('table', { name: 'Contribution by strategy' })).toContainText(
          'Baseline buyer',
          { timeout: 2000 },
        );
      }).toPass({ timeout: 60_000 }),
  },
  {
    name: 'performance-accounts',
    path: '/performance/accounts',
    ready: (p) => expect(p.locator('main h1, main h2').first()).toBeVisible(),
  },
  {
    name: 'notifications',
    path: '/notifications',
    ready: (p) => expect(p.locator('main h1').first()).toBeVisible(),
  },
  {
    name: 'settings',
    path: '/settings',
    ready: (p) => expect(p.locator('main h1').first()).toBeVisible(),
  },
];

/** What changes between runs; masked by box. */
const VOLATILE = [
  'time',
  'main td',
  'main dd',
  'main [class*="tabular-nums"]',
  'main [class*="font-mono"]',
  'aside p[title]',
  'main [role="status"]',
  // The sidebar's indices show an estimate in session and "Close" after it (N688).
  '[data-testid="sidebar-indices"]',
  // The guide video's buffered-range bar fills at its own pace.
  'main video',
];

/**
 * Writes the test email as person@example.test, every number on the page as 0, every month or weekday as "Mon"
 * and every PM as AM (a run after noon New York would otherwise differ from a morning baseline),
 * and drops the sign before a number, just before a screenshot. Amounts, dates
 * and S numbers then take the same room every run and every day ("Dec 2" and
 * "Jan 12" both become "Mon 0"), so a masked box keeps the same size and only
 * a real layout change shows up.
 */
async function steadyText(page: Page) {
  await page.evaluate(() => {
    const names =
      /\b(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|Mon|Tue|Wed|Thu|Fri|Sat|Sun)\b/g;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const text = n.nodeValue ?? '';
      const next = text
        // The test's email is made up fresh each run.
        .replace(/[\w.+-]+@example\.test/g, 'person@example.test')
        .replace(/[-+\u2212](?=\$?\d)/g, '')
        .replace(/\d+/g, '0')
        .replace(names, 'Mon')
        .replace(/\b(AM|PM)\b/g, 'AM');
      if (next !== text) n.nodeValue = next;
    }
  });
}

const DATED = /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2}\b|\d{1,2}:\d{2}/;

/** The role tree without names or text: what is on the page, not what it says. */
async function roleTree(page: Page): Promise<string> {
  const snapshot = await page.locator('body').ariaSnapshot();
  return snapshot
    .split('\n')
    .map((line) =>
      line
        // YAML-quoted entries: `- 'row "S00001 ...": x'` -> `- row`.
        .replace(/^(\s*- )'([a-z]+)\b.*$/, '$1$2')
        // Quoted or bare names after a role: `- link "Baseline buyer"` -> `- link`.
        .replace(/^(\s*- [a-z]+)(?: (?:"(?:[^"\\]|\\.)*"|\/.*\/))?/, '$1')
        // Attributes such as [level=1] stay; text after a colon goes.
        .replace(/:\s.*$/, ':')
        // Bare text lines: `- text: ...` -> `- text`; option lists (other tests' data) go below.
        .replace(/^(\s*- text).*$/, '$1'),
    )
    .filter((line) => !/^\s*- option\b/.test(line))
    .join('\n');
}

/**
 * With TM_PRINT_SCREENSHOTS=1, writes each page's screenshot to the log as
 * base64 between markers, so a CI run's images can be taken from its log when
 * its artifacts can't be downloaded (docs/ci.md).
 */
function printScreenshot(name: string, png: Buffer) {
  const b64 = png.toString('base64');
  const size = 8000;
  process.stdout.write(`TM-SCREENSHOT-BEGIN ${name} ${Math.ceil(b64.length / size)}\n`);
  for (let i = 0; i < b64.length; i += size)
    process.stdout.write(`TM-SCREENSHOT ${name} ${i / size} ${b64.slice(i, i + size)}\n`);
  process.stdout.write(`TM-SCREENSHOT-END ${name}\n`);
}

test.describe.configure({ mode: 'serial' });

test('main pages look as they did before the phone work, at 1280 px', async ({ page, baseURL }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  await signUpAndVerify(page, uniqueEmail('desktop-baseline'), 'Baseline Trader');
  const headers = { origin: baseURL! };

  const buyer = await createStrategyWithRules(page, baseURL!, 'Baseline buyer', (ids, account) => {
    const a = ids['DEMO-A']!;
    return {
      entry: {
        condition: group('eg', comparison('in', a, 'gt')),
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
  await page.request.post('/api/v1/strategies', { data: { name: 'Baseline idle' }, headers });

  const validation = await (
    await page.request.post(`/api/v1/strategies/${buyer.id}/validate`, { headers })
  ).json();
  expect(validation.errors).toEqual([]);
  const started = await page.request.post(`/api/v1/strategies/${buyer.id}/start`, {
    headers,
    data: {
      rowVersion: buyer.rowVersion,
      mode: 'paper',
      confirmed: true,
      acknowledgedWarnings: [...new Set(validation.warnings.map((w: { code: string }) => w.code))],
    },
  });
  expect(started.status()).toBe(200);
  // Entry filled: the run holds its 20 DEMO-A.
  await expect
    .poll(
      async () =>
        (await page.request.get('/api/v1/positions').then((r) => r.json())).positions.length,
      { timeout: 60_000 },
    )
    .toBe(1);

  // Stop the browser's clock, so relative times don't tick between screenshots.
  await page.clock.setFixedTime(new Date());

  for (const p of PAGES) {
    await page.goto(p.path.replace('{id}', buyer.id));
    await p.ready(page);
    await page.waitForLoadState('networkidle');
    await steadyText(page);
    // Phone-only parts are absent on the desktop, not hidden (brief v0.2 §3).
    await expect(page.locator('[data-phone]'), `phone parts on ${p.name}`).toHaveCount(0);
    // Soft, so one run reports (and attaches) every page that differs.
    const shot = {
      fullPage: true,
      animations: 'disabled' as const,
      caret: 'hide' as const,
      ...(p.maxDiffPixels ? { maxDiffPixels: p.maxDiffPixels } : {}),
      mask: [
        ...VOLATILE.map((s) => page.locator(s)),
        // Dates and times written into text, such as "Created · Dec 2, 2026, 5:43 AM".
        page.locator('main').getByText(DATED),
        page.locator('main input[type="date"]'),
      ],
    };
    await expect.soft(page, `${p.name} at 1280 px`).toHaveScreenshot(`${p.name}.png`, shot);
    if (process.env.TM_PRINT_SCREENSHOTS === '1') {
      printScreenshot(p.name, await page.screenshot(shot));
      printScreenshot(`${p.name}-roles`, Buffer.from(await roleTree(page)));
    }
    expect.soft(await roleTree(page), `${p.name} role tree`).toMatchSnapshot(`${p.name}.roles.txt`);
  }
});
