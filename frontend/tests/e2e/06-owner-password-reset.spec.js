// Check (f): superadmin resets the owner password -> a temporary password is shown once ->
// the owner logs in with it and the old password is rejected.
const { test, expect } = require('@playwright/test');
const { API_URL, createOwner, readState, injectSuperadmin, loginOwnerUi, OWNER_PASSWORD } = require('./helpers');

test('owner password reset shows a temporary password that logs the owner in', async ({ browser, page, request }) => {
  const owner = await createOwner(request, 'reset');
  const { saToken } = readState();
  let tempPassword;

  const saContext = await browser.newContext();
  const saPage = await saContext.newPage();
  try {
    await injectSuperadmin(saPage, saToken);

    await saPage.goto('/superadmin/gyms');
    await saPage.getByPlaceholder('Search gym name, owner email, or username...').fill(owner.gymName);
    await saPage.getByRole('link', { name: owner.gymName }).click();
    await expect(saPage).toHaveURL(/\/superadmin\/gym\?id=/);

    await saPage.getByRole('button', { name: 'Reset Owner Password' }).click();
    await saPage.getByRole('textbox', { name: owner.gymName }).fill(owner.gymName);
    await saPage.getByRole('button', { name: 'Confirm Reset' }).click();

    await expect(saPage.getByText('Temporary Owner Password', { exact: false })).toBeVisible();
    const bodyText = await saPage.locator('body').innerText();
    const match = bodyText.match(/copy now\)\s*\n+\s*Dismiss\s*\n\s*(\S+)/);
    expect(match, 'temporary password shown once').toBeTruthy();
    tempPassword = match[1];
    expect(tempPassword).not.toBe(OWNER_PASSWORD);

    await saPage.getByRole('button', { name: 'Dismiss' }).click();
  } finally {
    await saContext.close();
  }

  // Owner logs in with the temporary password in a clean browser context.
  await loginOwnerUi(page, owner, tempPassword);

  // Old password no longer works.
  const oldRes = await request.post(`${API_URL}/api/auth/login`, {
    data: { identifier: owner.username, password: OWNER_PASSWORD },
  });
  expect(oldRes.status()).toBe(401);
});
