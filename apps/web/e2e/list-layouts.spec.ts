import { expect, type Locator } from '@playwright/test';
import type { PerformanceTradeDto } from '@tm/contracts';
import { signUpAndVerify, test, uniqueEmail } from './fixtures';

/**
 * The column-described table on Execution › Cycles (list layouts brief v0.2):
 * sorts and filters cover every cycle, not one page; a double-click on a
 * filterable header opens its filter and leaves the sort alone; column
 * filters live in the address.
 */

const REASONS = ['Take profit', 'Stop loss', 'Trailing stop (whole strategy)'];

/** 120 closed cycles; the best one is the very last, the only "Manual close" too. */
function trades(): PerformanceTradeDto[] {
  return Array.from({ length: 120 }, (_, i) => {
    const best = i === 119;
    const net = best ? 1811.35 : i - 60;
    const day = `2026-11-${String((i % 28) + 1).padStart(2, '0')}`;
    return {
      cycleId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      seq: i + 1,
      strategyId: '00000000-0000-4000-8000-aaaaaaaaaaaa',
      strategyName: 'Layout fixture',
      strategyNumber: 'S09999-SD',
      versionNo: 1,
      runtimeId: '00000000-0000-4000-8000-bbbbbbbbbbbb',
      runStartedAt: '2026-11-01T14:30:00Z',
      mode: 'paper',
      openedAt: `${day}T14:35:00Z`,
      closedAt: `${day}T19:55:00Z`,
      machine: false,
      gross: net.toFixed(2),
      fees: '0.00',
      net: net.toFixed(2),
      capital: '1000.00',
      returnPct: (net / 10).toFixed(2),
      daysHeld: 1,
      ending: {
        code: 'x',
        label: best ? 'Manual close' : REASONS[i % 3]!,
        detail: null,
      },
      option: null,
      campaigns: null,
      legs: [
        {
          legLabel: 'Buy SPY',
          accountId: '00000000-0000-4000-8000-cccccccccccc',
          accountName: 'Paper',
          instrumentId: '00000000-0000-4000-8000-dddddddddddd',
          symbol: 'SPY',
          side: 'long',
          opened: '1',
          closed: '1',
          averageOpen: '100',
          averageClose: String(100 + net),
          cost: '100',
          proceeds: String(100 + net),
          gross: net.toFixed(2),
          fees: '0',
          net: net.toFixed(2),
        },
      ],
    } satisfies PerformanceTradeDto;
  });
}

/** One column's cells on the shown page, top to bottom. */
async function column(table: Locator, id: string): Promise<string[]> {
  return table.locator(`tbody td[data-col="${id}"]`).allTextContents();
}

test('Cycles sorts and filters every cycle, and a double-click filters without re-sorting', async ({
  page,
}) => {
  await signUpAndVerify(page, uniqueEmail('layouts'));
  await page.route('**/api/v1/performance/trades**', (route) =>
    route.fulfill({ json: { currency: 'USD', trades: trades() } }),
  );
  await page.goto('/execution/cycles');
  const table = page.getByRole('table', { name: 'Cycles' });
  await expect(table.locator('tbody tr')).toHaveCount(50);
  await expect(page.getByText('Showing 1–50 of 120 cycles')).toBeVisible();

  // §8 check 5: Net P/L high to low puts the best of all 120 first, not of page 1.
  const net = table.getByRole('columnheader', { name: /^Net P\/L/ });
  const netLabel = net.getByRole('button', { name: /^Net P\/L/ });
  await netLabel.click();
  await expect(net).toHaveAttribute('aria-sort', 'ascending');
  await netLabel.click();
  await expect(net).toHaveAttribute('aria-sort', 'descending');
  expect((await column(table, 'net'))[0]).toContain('1,811.35');

  // §8 check 4: a double-click on Reason opens its filter; the sort stays Net P/L, high to low.
  const reason = table.getByRole('columnheader', { name: /^Reason/ });
  await reason.getByRole('button', { name: /^Reason/ }).dblclick();
  const panel = page.getByRole('dialog', { name: 'Filter by Reason' });
  await expect(panel).toBeVisible();
  await expect(net).toHaveAttribute('aria-sort', 'descending');
  await expect(reason).toHaveAttribute('aria-sort', 'none');
  // Values come from every cycle: "Manual close" exists only in the last one.
  await panel.getByRole('checkbox', { name: /Manual close/ }).check();
  await panel.getByRole('button', { name: 'Apply' }).click();
  await expect(table.locator('tbody tr')).toHaveCount(1);
  await expect(page).toHaveURL(/cy\.reason=v%3AManual/);
  await expect(reason.getByRole('button', { name: 'Filter by Reason' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(net).toHaveAttribute('aria-sort', 'descending');

  // The filter survives a reload; Clear brings every cycle back.
  await page.reload();
  await expect(table.locator('tbody tr')).toHaveCount(1);
  await page.getByRole('button', { name: 'Clear column filters' }).click();
  await expect(table.locator('tbody tr')).toHaveCount(50);
  await expect(page.getByText('Showing 1–50 of 120 cycles')).toBeVisible();

  // Gains on Net P/L, through the funnel (keyboard and touch): every page holds only gains.
  await net.getByRole('button', { name: 'Filter by Net P/L' }).click();
  const netPanel = page.getByRole('dialog', { name: 'Filter by Net P/L' });
  await netPanel.getByRole('button', { name: 'Gains' }).click();
  await netPanel.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Showing 1–50 of 59 cycles')).toBeVisible();
  for (const text of await column(table, 'net')) expect(text).toMatch(/^\+/);

  // A width handle drags the column wider.
  const strategy = table.getByRole('columnheader', { name: /^Strategy/ });
  const handle = strategy.getByRole('separator', { name: 'Width of Strategy' });
  await handle.scrollIntoViewIfNeeded();
  const before = (await strategy.boundingBox())!.width;
  const box = (await handle.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 120, box.y + box.height / 2, { steps: 4 });
  await page.mouse.up();
  expect((await strategy.boundingBox())!.width).toBeGreaterThan(before + 60);
});
