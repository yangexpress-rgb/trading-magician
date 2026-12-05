import { expect } from '@playwright/test';
import { signUpAndVerify, test, uniqueEmail } from './fixtures';

/**
 * Settings › Errors and notifications (error rules brief v0.2 §3, step 4;
 * N612): the person's rule reads as sentences, an edit to a threshold saves
 * and shows at once, and the built-ins are listed read-only. That the edit
 * changes the next evaluation, is audited and leaves open incidents as they
 * were is covered by the database tests (check 7).
 */
test('the rules page lists the rule in words, saves a threshold edit and lists the built-ins', async ({
  page,
}) => {
  await signUpAndVerify(page, uniqueEmail('rules'));
  await page.goto('/settings/rules');

  const card = page.getByRole('region', { name: 'Books over the account' });
  await expect(card).toContainText('Notify when invested is over 50% and books are over 200%.');
  await expect(card).toContainText('Hard error when invested is over 80% and books are over 150%.');

  await card.getByRole('button', { name: 'Edit' }).click();
  const editor = page.getByRole('region', { name: 'Edit Books over the account' });
  const hard = editor.getByRole('group', { name: 'Hard error' });
  await hard.getByLabel('Percent').first().fill('75');
  await expect(hard).toContainText('invested is over 75% and books are over 150%');
  await editor.getByRole('button', { name: 'Save rule' }).click();

  const saved = page.getByRole('region', { name: 'Books over the account' });
  await expect(saved).toContainText(
    'Hard error when invested is over 75% and books are over 150%.',
  );

  const builtIns = page.getByRole('region', { name: 'Built-in rules' });
  await expect(builtIns.getByText('Built-in', { exact: true })).toHaveCount(11);
  await expect(builtIns).toContainText('Paused after repeated rejected orders');
});
