import { expect, type Page } from '@playwright/test';
import { createDb, openIncident, resolveIncident } from '@tm/db';
import { createStrategyWithRules, group, leg, series } from '../backtest-fixtures';

/**
 * Data for the phone checks (mobile cockpit brief v0.2 §4): paper runs that
 * buy and hold, with long names, and things that wait on a decision.
 */

const comparison = (id: string, instrumentId: string, operator: 'gt' | 'lt') => ({
  kind: 'comparison',
  id,
  operator,
  left: { kind: 'market', id: `${id}-px`, ...series(instrumentId) },
  right: { kind: 'constant', id: `${id}-k`, value: '1' },
});
const whileTrue = { mode: 'while_true', cooldownBars: 0, confirmationBars: 0 };

/**
 * Starts a paper strategy that buys 20 of `symbol` at once and holds; with
 * `units` it buys that many instead (a large number is refused by a risk limit).
 */
export async function startHolder(
  page: Page,
  baseURL: string,
  name: string,
  symbol = 'DEMO-A',
  units?: string,
): Promise<{ strategyId: string }> {
  const headers = { origin: baseURL };
  // The rule builder is a desktop screen until PR 4 stacks it for phones, so
  // the fixture fills it at desktop width and puts the phone size back after.
  const phoneSize = page.viewportSize();
  await page.setViewportSize({ width: 1280, height: 900 });
  const s = await createStrategyWithRules(page, baseURL, name, (ids, account) => {
    const a = ids[symbol]!;
    return {
      entry: {
        condition: group('eg', comparison('in', a, 'gt')),
        trigger: whileTrue,
        orders: [
          {
            ...leg('buy', `Buy ${symbol}`, a, account, 'buy'),
            ...(units ? { quantity: { type: 'units', value: units, rounding: 'down' } } : {}),
          },
        ],
      },
      exit: {
        condition: group('xg', comparison('out', a, 'lt')),
        trigger: whileTrue,
        orders: [leg('close', `Close ${symbol}`, a, account, 'close')],
      },
    };
  });
  if (phoneSize) await page.setViewportSize(phoneSize);
  const validation = await (
    await page.request.post(`/api/v1/strategies/${s.id}/validate`, { headers })
  ).json();
  expect(validation.errors).toEqual([]);
  const res = await page.request.post(`/api/v1/strategies/${s.id}/start`, {
    headers,
    data: {
      rowVersion: s.rowVersion,
      mode: 'paper',
      confirmed: true,
      acknowledgedWarnings: [...new Set(validation.warnings.map((w: { code: string }) => w.code))],
    },
  });
  expect(res.status(), await res.text()).toBe(200);
  return { strategyId: s.id };
}

/** The person's runs, by strategy id, once each has started. */
export async function runIds(page: Page, strategyIds: string[]): Promise<string[]> {
  let ids: string[] = [];
  await expect
    .poll(
      async () => {
        const status = await (await page.request.get('/api/v1/execution')).json();
        const runs = status.runtimes as { id: string; strategyId: string }[];
        ids = strategyIds.map((s) => runs.find((r) => r.strategyId === s)?.id ?? '');
        return ids.every(Boolean);
      },
      { timeout: 30_000 },
    )
    .toBe(true);
  return ids;
}

/**
 * Three things that wait on the person: one safety close that paused two runs
 * (one row), one that paused a third, and a run paused on its own.
 */
export async function seedDecisions(
  page: Page,
  runs: [string, string, string, string],
): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  const owner = createDb(url, { max: 1 });
  try {
    const run = await owner.db.query.strategyRuntimes.findFirst({
      where: (r, { eq }) => eq(r.id, runs[0]),
    });
    const userId = run!.userId;
    await owner.db.transaction(async (tx) => {
      await openIncident(tx, {
        userId,
        kind: 'safety_close',
        runtimeId: runs[0],
        summary:
          'A safety close sold the positions of two strategies after their prices stopped coming in during the session.',
        pause: [runs[0], runs[1]],
        notify: 'never',
      });
      await openIncident(tx, {
        userId,
        kind: 'safety_close',
        runtimeId: runs[2],
        summary: 'A safety close sold this strategy’s positions.',
        pause: [runs[2]],
        notify: 'never',
      });
      // A run paused on its own: its incident is already dealt with, the run stays paused.
      const own = await openIncident(tx, {
        userId,
        kind: 'account_drift',
        runtimeId: runs[3],
        summary: 'Paused for a check before the open.',
        pause: [runs[3]],
        notify: 'never',
      });
      await resolveIncident(tx, { userId, incidentId: own.incidentId, by: 'user' });
    });
  } finally {
    await owner.close();
  }
}
