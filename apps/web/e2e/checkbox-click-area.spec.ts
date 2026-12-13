import { expect } from '@playwright/test';
import { signUpAndVerify, test, uniqueEmail } from './fixtures';

/**
 * N721: a tick box changes only when its box or its own text is clicked. A
 * click in the empty space to the right of it on the same row does nothing,
 * because the label wrapping it hugs its content (globals.css).
 */
test('a tick box ignores clicks on the empty part of its row', async ({ page }) => {
  await signUpAndVerify(page, uniqueEmail('tickarea'));
  await page.goto('/settings/rules');

  await page
    .getByRole('region', { name: 'Books over the account' })
    .getByRole('button', { name: 'Edit' })
    .click();
  const hard = page
    .getByRole('region', { name: 'Edit Books over the account' })
    .getByRole('group', { name: 'Hard error' });
  const box = hard.getByRole('checkbox', { name: 'Use this band' });
  await expect(box).toBeChecked();

  const label = box.locator('xpath=ancestor::label[1]');
  const labelBox = (await label.boundingBox())!;
  const groupBox = (await hard.boundingBox())!;
  // The label is far narrower than its row.
  expect(labelBox.width).toBeLessThan(groupBox.width / 2);

  // Empty space on the same row, well right of the text: no change.
  await page.mouse.click(groupBox.x + groupBox.width - 20, labelBox.y + labelBox.height / 2);
  await expect(box).toBeChecked();

  // The text itself still ticks it, and so does the box.
  // Near the label's right edge, on the end of its text.
  await label.click({ position: { x: labelBox.width - 4, y: labelBox.height / 2 } });
  await expect(box).not.toBeChecked();
  await box.click();
  await expect(box).toBeChecked();
});
