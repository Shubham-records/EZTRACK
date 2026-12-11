// Check (f): superadmin resets the owner password -> a temporary password is shown once ->
// the owner logs in with it and the old password is rejected.
const { test, expect } = require('@playwright/test');
const { API_URL, createOwner, readState, injectSuperadmin, loginOwnerUi, OWNER_PASSWORD } = require('./helpers');

test('owner password reset shows a temporary password that logs the owner in', async ({ page, request }) => {
  const owner = await createOwner(request, 'reset');
  const { saToken } = readState();
  await injectSuperadmin(page, saToken);

  await page.goto('/superadmin/gyms');
  await page.getByPlaceholder('Search gym name, owner email, or username...').fill(owner.gymName);
  await page.getByRole('link', { name: owner.gymName }).click();
  await expect(page).toHaveURL(/\/superadmin\/gym\?id=/);

  await page.getByRole('button', { name: 'Reset Owner Password' }).click();
  await page.getByRole('textbox', { name: owner.gymName }).fill(owner.gymName);
  await page.getByRole('button', { name: 'Confirm Reset' }).click();

  await expect(page.getByText('Temporary Owner Password', { exact: false })).toBeVisible();
  const bodyText = await page.locator('body').innerText();
  const match = bodyText.match(/copy now\)\s*\n+\s*Dismiss\s*\n\s*(\S+)/);
  expect(match, 'temporary password shown once').toBeTruthy();
  const tempPassword = match[1];
  expect(tempPassword).not.toBe(OWNER_PASSWORD);

  await page.getByRole('button', { name: 'Dismiss' }).click();

  // Owner logs in with the temporary password (new browser context: no superadmin session).
  await page.context().clearCookies();
  await loginOwnerUi(page, owner, tempPassword);

  // Old password no longer works.
  const oldRes = await request.post(`${API_URL}/api/auth/login`, {
    data: { identifier: owner.username, password: OWNER_PASSWORD },
  });
  expect(oldRes.status()).toBe(401);
});
