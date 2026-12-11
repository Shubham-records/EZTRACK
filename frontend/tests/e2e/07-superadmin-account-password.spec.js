// Check (g): superadmin changes its password on the Account page; logout; login with the new
// password works; the old (env bootstrap) password no longer works. The original password is
// restored through the API in finally so the suite is re-runnable.
const { test, expect } = require('@playwright/test');
const { API_URL, SA_PASSWORD, SA_USERNAME, randomId, loginSuperadminUi } = require('./helpers');

async function changePasswordApi(request, currentPassword, newPassword) {
  const login = await request.post(`${API_URL}/api/superadmin/login`, {
    data: { username: SA_USERNAME, password: currentPassword },
  });
  if (login.status() !== 200) return false;
  const { access_token: token } = await login.json();
  const res = await request.post(`${API_URL}/api/superadmin/change-password`, {
    headers: { Authorization: `Bearer ${token}` },
    data: { currentPassword, newPassword },
  });
  return res.status() === 200;
}

test('superadmin password change takes effect and the env password stops working', async ({ page, request }) => {
  const newPassword = `E2eNewPass_${randomId()}1`;
  try {
    await loginSuperadminUi(page, SA_PASSWORD);

    await page.getByRole('link', { name: 'Account', exact: true }).click();
    await expect(page).toHaveURL(/\/superadmin\/account/);
    // Change Password form: current, new, confirm (inputs carry no accessible labels).
    const passwordInputs = page.locator('input[type=password]');
    await passwordInputs.nth(0).fill(SA_PASSWORD);
    await passwordInputs.nth(1).fill(newPassword);
    await passwordInputs.nth(2).fill(newPassword);
    await page.getByRole('button', { name: 'Update Password' }).click();
    await expect(page.getByText('Password updated successfully')).toBeVisible();

    await page.getByRole('button', { name: 'Logout' }).click();
    await expect(page).toHaveURL(/\/superadmin\/login/);

    // New password works in the UI.
    await loginSuperadminUi(page, newPassword);

    // Old env bootstrap password is rejected by the API.
    const oldRes = await request.post(`${API_URL}/api/superadmin/login`, {
      data: { username: SA_USERNAME, password: SA_PASSWORD },
    });
    expect(oldRes.status()).toBe(401);
  } finally {
    // Restore the original password for later runs. Prefer the token of the session that is
    // already logged in with the new password (a fresh login may be rate limited).
    const sessionToken = await page.evaluate(() => window.sessionStorage.getItem('ezt_sa_token')).catch(() => null);
    if (sessionToken) {
      await request.post(`${API_URL}/api/superadmin/change-password`, {
        headers: { Authorization: `Bearer ${sessionToken}` },
        data: { currentPassword: newPassword, newPassword: SA_PASSWORD },
      });
    } else {
      await changePasswordApi(request, newPassword, SA_PASSWORD);
    }
  }
});
