import { expect } from '@playwright/test';
import type { IncidentDetailDto, IncidentLogRowDto } from '@tm/contracts';
import { signUpAndVerify, test, uniqueEmail } from './fixtures';

/**
 * Execution › Incidents (error rules brief v0.2 §7, step 3; N610): open
 * incidents first, then history; header filters; a row's detail shows the
 * rule as sentences and its whole history; a Hard error's resolve is refused
 * while it holds, and the refusal shows the readings. The rule engine itself
 * is covered by the database tests; here the API answers are fixed.
 */

const base = {
  ruleId: null,
  ruleName: null,
  band: null,
  accountMode: 'paper',
  strategyId: null,
  category: null,
  resolvedAt: null,
  resolvedBy: null,
  resolution: null,
  readings: null,
  holdsEntries: false,
  pausedRuntimes: 0,
} as const;

const HARD: IncidentLogRowDto = {
  ...base,
  id: '00000000-0000-4000-8000-000000000001',
  kind: 'rule_alert',
  title: 'Books over the account',
  ruleId: '00000000-0000-4000-8000-0000000000aa',
  ruleName: 'Books over the account',
  band: 'hard',
  scope: 'account',
  scopeName: 'Alpaca paper ••••4BD4',
  accountId: '00000000-0000-4000-8000-0000000000cc',
  accountName: 'Alpaca paper ••••4BD4',
  runtimeId: null,
  openedAt: '2026-12-05T15:00:00Z',
  status: 'open',
  readings: '85% invested and 160% books',
  summary: 'Alpaca paper ••••4BD4: 85% invested and 160% books, past the hard-error line.',
  holdsEntries: true,
};

const OLD: IncidentLogRowDto = {
  ...base,
  id: '00000000-0000-4000-8000-000000000002',
  kind: 'account_oversubscribed',
  title: 'Strategies’ books are more than the account holds',
  scope: 'account',
  scopeName: 'Alpaca paper ••••4BD4',
  accountId: '00000000-0000-4000-8000-0000000000cc',
  accountName: 'Alpaca paper ••••4BD4',
  runtimeId: null,
  openedAt: '2026-12-05T04:12:02Z',
  status: 'closed_by_upgrade',
  resolvedAt: '2026-12-05T14:24:05Z',
  resolvedBy: 'system',
  summary: 'Books are 127% of the account.',
};

const DETAIL: IncidentDetailDto = {
  ...HARD,
  rule: {
    name: 'Books over the account',
    description: '',
    notify: 'invested is over 50% and books are over 200%',
    hard: 'invested is over 80% and books are over 150%',
    consequence: 'A hard error holds new starts and new entries on the account.',
    autoClose: false,
  },
  events: [
    {
      id: 'e1',
      kind: 'opened',
      actor: 'system',
      at: '2026-12-05T15:00:00Z',
      readings: '85% invested and 160% books',
      note: null,
      derived: false,
    },
  ],
};

test('Incidents lists open ones first, opens a detail with its history, and shows a refused resolve', async ({
  page,
}) => {
  await signUpAndVerify(page, uniqueEmail('incidents'));
  // Newest first would put OLD's history after HARD anyway; the server's order is kept.
  await page.route('**/api/v1/execution/incidents', (route) =>
    route.fulfill({ json: { incidents: [HARD, OLD], total: 2 } }),
  );
  let refused = false;
  await page.route(`**/api/v1/execution/incidents/${HARD.id}`, (route) =>
    route.fulfill({
      json: refused
        ? {
            ...DETAIL,
            events: [
              ...DETAIL.events,
              {
                id: 'e2',
                kind: 'resolve_refused',
                actor: 'user',
                at: '2026-12-05T15:05:00Z',
                readings: '85% invested and 160% books',
                note: 'Still 85% invested and 160% books',
                derived: false,
              },
            ],
          }
        : DETAIL,
    }),
  );
  await page.route(`**/api/v1/execution/incidents/${HARD.id}/resolve`, (route) => {
    refused = true;
    return route.fulfill({
      status: 409,
      json: {
        error: {
          code: 'invalid_state',
          message:
            'Still 85% invested and 160% books, past the hard-error line (invested is over 80% and books are over 150%). Close positions or stop runs first, then resolve it.',
        },
      },
    });
  });

  await page.goto('/execution/incidents');
  await expect(page.getByRole('link', { name: 'Incidents' })).toHaveAttribute(
    'aria-current',
    'page',
  );
  const table = page.getByRole('table', { name: 'Incidents' });
  const rows = table.locator('tbody tr');
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('Books over the account');
  await expect(rows.first()).toContainText('Hard error');
  await expect(rows.first()).toContainText('Open');
  await expect(rows.nth(1)).toContainText('Closed by upgrade');

  // The detail: the rule in sentences, the history, and a refused resolve.
  await rows.first().getByRole('button', { name: 'Books over the account' }).click();
  const dialog = page.getByRole('dialog', { name: 'Books over the account' });
  await expect(dialog).toContainText(
    'Hard error when invested is over 80% and books are over 150%.',
  );
  await expect(dialog.getByRole('row')).toHaveCount(2);
  await dialog.getByLabel('What you found (optional)').fill('trying');
  await dialog.getByRole('button', { name: 'Mark resolved' }).click();
  // The refusal shows in the form; the history then holds it too.
  await expect(dialog.getByRole('alert')).toContainText('Still 85% invested and 160% books');
  await expect(dialog.getByRole('row')).toHaveCount(3);
  await expect(dialog).toContainText('Resolve refused');
});
