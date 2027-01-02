// Check (g): superadmin changes its password on the Account page; logout; login with the new
// password works; the old (env bootstrap) password no longer works. The original password is
// restored through the API in finally so the suite is re-runnable.
const { test, expect } = require('@playwright/test');
const { API_URL, SA_PASSWORD, SA_USERNAME, randomId, loginSuperadminUi, expireAccessToken, readState, writeState } = require('./helpers');

async function changePasswordApi(request, currentPassword, newPassword) {
  const login = await request.post(`${API_URL}/api/auth/login`, {
    data: { identifier: SA_USERNAME, password: currentPassword, client: 'web' },
  });
  if (login.status() !== 200) return false;
  const { access_token: token } = await login.json();
  const res = await request.post(`${API_URL}/api/superadmin/change-password`, {
    headers: { Authorization: `Bearer ${token}` },
    data: { currentPassword, newPassword },
  });
  return keepSharedToken(res);
}

/** A password change stops all older tokens. Give the later specs the new one. */
async function keepSharedToken(res) {
  if (res.status() !== 200) return false;
  writeState({ ...readState(), saToken: (await res.json()).access_token });
  return true;
}

test('superadmin password change takes effect and the env password stops working', async ({ page, request }) => {
  const newPassword = `E2eNewPass_${randomId()}1`;
  try {
    await loginSuperadminUi(page, SA_PASSWORD);

    await page.getByRole('link', { name: 'Account', exact: true }).click();
    await expect(page).toHaveURL(/\/superadmin\/account/);

    const oldTokens = await page.evaluate(() => ({
      access: window.localStorage.getItem('ezt_access_token'),
      refresh: window.localStorage.getItem('ezt_refresh_token'),
    }));

    // Change Password form: current, new, confirm (inputs carry no accessible labels).
    const passwordInputs = page.locator('input[type=password]');
    await passwordInputs.nth(0).fill(SA_PASSWORD);
    await passwordInputs.nth(1).fill(newPassword);
    await passwordInputs.nth(2).fill(newPassword);

    const [changeRes] = await Promise.all([
      page.waitForResponse(
        (r) => r.url().includes('/api/superadmin/change-password') && r.request().method() === 'POST'
      ),
      page.getByRole('button', { name: 'Update Password' }).click(),
    ]);
    expect(changeRes.status()).toBe(200);
    const changeBody = await changeRes.json();
    expect(changeBody.access_token).toBeTruthy();
    expect(changeBody.refresh_token).toBeTruthy();
    expect(changeBody.csrf_token).toBeTruthy();
    await expect(page.getByText('Password updated successfully')).toBeVisible();

    const storedTokens = await page.evaluate(() => ({
      access: window.localStorage.getItem('ezt_access_token'),
      refresh: window.localStorage.getItem('ezt_refresh_token'),
    }));
    expect(storedTokens.access).toBe(changeBody.access_token);
    expect(storedTokens.refresh).toBe(changeBody.refresh_token);
    expect(storedTokens.access).not.toBe(oldTokens.access);
    expect(storedTokens.refresh).not.toBe(oldTokens.refresh);

    // Older refresh tokens stop after password change.
    const oldRefreshRes = await request.post(`${API_URL}/api/auth/refresh`, {
      data: { refresh_token: oldTokens.refresh },
    });
    expect(oldRefreshRes.status()).toBe(401);

    // The session continues after the next refresh: the old cookie must not stay.
    await expireAccessToken(page);
    const [refreshRes] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/auth/refresh') && r.request().method() === 'POST'),
      page.goto('/superadmin'),
    ]);
    expect(refreshRes.status()).toBe(200);
    await expect(page.getByRole('heading', { name: 'Platform Dashboard' })).toBeVisible();

    await page.getByRole('button', { name: 'Logout' }).click();
    await expect(page).toHaveURL(/\/login$/);

    // New password works in the UI.
    await loginSuperadminUi(page, newPassword);

    // Old env bootstrap password is rejected by the API.
    const oldRes = await request.post(`${API_URL}/api/auth/login`, {
      data: { identifier: SA_USERNAME, password: SA_PASSWORD, client: 'web' },
    });
    expect(oldRes.status()).toBe(401);
  } finally {
    // Restore the original password for later runs. Prefer the token of the session that is
    // already logged in with the new password (a fresh login may be rate limited).
    const sessionToken = await page.evaluate(() => window.localStorage.getItem('ezt_access_token')).catch(() => null);
    if (sessionToken) {
      const restored = await request.post(`${API_URL}/api/superadmin/change-password`, {
        headers: { Authorization: `Bearer ${sessionToken}` },
        data: { currentPassword: newPassword, newPassword: SA_PASSWORD },
      });
      await keepSharedToken(restored);
    } else {
      await changePasswordApi(request, newPassword, SA_PASSWORD);
    }
  }
});
