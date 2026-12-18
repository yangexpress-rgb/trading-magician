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
  await expect(card).toContainText(
    'Notify when invested is over 50.00% and books are over 200.00%.',
  );
  await expect(card).toContainText(
    'Hard error when invested is over 80.00% and books are over 150.00%.',
  );

  // Step 5 (N613): the group 1 conversions are rules too, each on its own readings.
  const sitOut = page.getByRole('region', { name: 'Options sat out as too wide to trade' });
  await expect(sitOut).toContainText('Watches each running options strategy.');
  await expect(sitOut).toContainText(
    'Notify when days sat out as too wide to trade are at least 3 days.',
  );
  await sitOut.getByRole('button', { name: 'Edit' }).click();
  const sitOutEditor = page.getByRole('region', {
    name: 'Edit Options sat out as too wide to trade',
  });
  await expect(sitOutEditor.getByLabel('Days')).toHaveValue('3');
  await expect(sitOutEditor.getByRole('group', { name: 'Hard error' })).toBeVisible();
  await sitOutEditor.getByRole('button', { name: 'Cancel' }).click();
  const down = page.getByRole('region', { name: 'Broker platform or data feed not responding' });
  await expect(down).toContainText('Notify when its health check fails.');

  // A safety pause judged by the app (group 2): always on, only its wait can change.
  const silent = page.getByRole('region', { name: 'Broker silent' });
  await expect(silent).toContainText('Safety pause');
  await expect(silent).toContainText('Resumes on its own once the cause has been clear for 30 s');
  await silent.getByRole('button', { name: 'Edit' }).click();
  const silentEditor = page.getByRole('region', { name: 'Edit Broker silent' });
  await expect(silentEditor.getByLabel('Held for at least (seconds)')).toHaveValue('60');
  await expect(silentEditor.getByRole('group', { name: 'Hard error' })).toHaveCount(0);
  await expect(silentEditor.getByRole('checkbox')).toHaveCount(0);
  await silentEditor.getByRole('button', { name: 'Cancel' }).click();

  await card.getByRole('button', { name: 'Edit' }).click();
  const editor = page.getByRole('region', { name: 'Edit Books over the account' });
  const hard = editor.getByRole('group', { name: 'Hard error' });
  await hard.getByLabel('Percent').first().fill('75');
  await expect(hard).toContainText('invested is over 75.00% and books are over 150.00%');
  await editor.getByRole('button', { name: 'Save rule' }).click();

  const saved = page.getByRole('region', { name: 'Books over the account' });
  await expect(saved).toContainText(
    'Hard error when invested is over 75.00% and books are over 150.00%.',
  );

  const builtIns = page.getByRole('region', { name: 'Built-in rules' });
  await expect(builtIns.getByText('Built-in', { exact: true })).toHaveCount(13);
  await expect(builtIns).toContainText('Paused after repeated rejected orders');
});
