// Single login and shared session checks for superadmin and gym owners.
// Uses only one superadmin login to stay well below the 5-in-60s limit.
const { test, expect } = require('@playwright/test');
const {
  SA_USERNAME,
  SA_PASSWORD,
  readState,
  loginOwnerUi,
  expireAccessToken,
} = require('./helpers');

test('unified login, redirects, refresh, and logout work for superadmin', async ({ context, page }) => {
  // Without a session, /superadmin opens the one login page.
  await page.goto('/superadmin');
  await expect(page).toHaveURL(/\/login$/);

  // Superadmin logs in from /login and opens /superadmin.
  await page.getByPlaceholder('admin or you@example.com').fill(SA_USERNAME);
  await page.getByPlaceholder('••••••••').fill(SA_PASSWORD);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/\/superadmin$/, { timeout: 60_000 });
  await expect(page.getByRole('heading', { name: 'Platform Dashboard' })).toBeVisible();

  // A new tab in the same browser context works with the shared session.
  const tab2 = await context.newPage();
  await tab2.goto('/superadmin/gyms');
  await expect(tab2).toHaveURL(/\/superadmin\/gyms$/);
  await expect(tab2.getByRole('heading', { name: 'Gyms' })).toBeVisible();

  // /webapp sends a superadmin to /superadmin without logging out.
  await tab2.goto('/webapp');
  await expect(tab2).toHaveURL(/\/superadmin$/);
  await expect(tab2.getByRole('heading', { name: 'Platform Dashboard' })).toBeVisible();

  // Expired access token with a good refresh token continues without a login.
  const expiredToken = await expireAccessToken(tab2);

  const [refreshRes] = await Promise.all([
    tab2.waitForResponse(
      (r) => r.url().includes('/api/auth/refresh') && r.request().method() === 'POST'
    ),
    tab2.goto('/superadmin/plans'),
  ]);
  expect(refreshRes.status()).toBe(200);
  await expect(tab2).toHaveURL(/\/superadmin\/plans$/);
  await expect(tab2.getByRole('heading', { name: 'Subscription Plans' })).toBeVisible();
  const refreshedToken = await tab2.evaluate(() => window.localStorage.getItem('ezt_access_token'));
  expect(refreshedToken).toBeTruthy();
  expect(refreshedToken).not.toBe(expiredToken);

  // A network fault during the refresh does not log the superadmin out.
  const refreshUrl = '**/api/auth/refresh';
  await expireAccessToken(tab2);
  await context.route(refreshUrl, (route) => route.abort());
  const failedRefresh = tab2.waitForEvent('requestfailed', (r) => r.url().includes('/api/auth/refresh'));
  await tab2.goto('/superadmin/plans');
  await failedRefresh;
  await expect(tab2.getByText('No answer from the server. Try again.').first()).toBeVisible();
  await expect(tab2).toHaveURL(/\/superadmin\/plans$/);
  await context.unroute(refreshUrl);

  // Two tabs that refresh at the same time both stay logged in.
  await page.bringToFront();
  await Promise.all([page.goto('/superadmin/gyms'), tab2.goto('/superadmin/plans')]);
  await expect(page.getByRole('heading', { name: 'Gyms' })).toBeVisible();
  await expect(tab2.getByRole('heading', { name: 'Subscription Plans' })).toBeVisible();
  await page.goto('/superadmin');
  await expect(page.getByRole('heading', { name: 'Platform Dashboard' })).toBeVisible();
  await tab2.reload();
  await expect(tab2).toHaveURL(/\/superadmin\/plans$/);

  // Logout in one tab sends both tabs to /login, and /superadmin redirects to /login.
  await tab2.getByTestId('sa-nav-logout').click();
  await expect(tab2).toHaveURL(/\/login$/);
  await expect(page).toHaveURL(/\/login$/);

  await page.goto('/superadmin');
  await expect(page).toHaveURL(/\/login$/);
  await tab2.close();
});

test('/superadmin sends an owner to /webapp and the owner stays logged in', async ({ page }) => {
  const { shared } = readState();
  await loginOwnerUi(page, shared);

  await page.goto('/superadmin');
  await expect(page).toHaveURL(/\/webapp$/);
  await expect(page.locator('aside').getByRole('button', { name: 'Log Out' })).toBeVisible();

  await page.reload();
  await expect(page).toHaveURL(/\/webapp$/);
  await expect(page.locator('aside').getByRole('button', { name: 'Log Out' })).toBeVisible();
});
