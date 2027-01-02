// Check (d): superadmin Settings: expiry reminder days, maintenance notice (blue banner in the gym
// app and on the login page) and restrict operations (amber banner; writes rejected with 423 READ_ONLY).
// Platform-wide state is reset through the API after every test.
const { test, expect } = require('@playwright/test');
const {
  API_URL,
  INACTIVE_MAINTENANCE,
  ownerAuthHeaders,
  localDate,
  readState,
  injectSuperadmin,
  loginOwnerUi,
  getMaintenance,
  putMaintenance,
  localDateTime,
} = require('./helpers');

const NOTICE_MESSAGE = 'E2E maintenance notice: back soon';
const RESTRICT_MESSAGE = 'E2E read-only: database maintenance';

async function readReminderDays(request, token) {
  const res = await request.get(`${API_URL}/api/superadmin/settings`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(res.status()).toBe(200);
  // GET /api/superadmin/settings returns a flat { key: value } map.
  const body = await res.json();
  return body.expiry_reminder_days;
}

/** Fill the Settings > Maintenance form and save it. Times are browser-local now-based windows. */
async function saveMaintenanceUi(page, { notice, restrict }) {
  await page.goto('/superadmin/settings');
  await expect(page.getByRole('heading', { name: 'Platform Settings' })).toBeVisible();

  const noticeBox = page.getByRole('checkbox', { name: 'Active' }).nth(0);
  const restrictBox = page.getByRole('checkbox', { name: 'Active' }).nth(1);
  if (notice) {
    if (!(await noticeBox.isChecked())) await noticeBox.check();
    await page.getByPlaceholder('Scheduled maintenance on Sunday 2:00 AM IST...').fill(NOTICE_MESSAGE);
    await page.locator('input[type=datetime-local]').nth(0).fill(localDateTime(-10));
    await page.locator('input[type=datetime-local]').nth(1).fill(localDateTime(60));
  } else if (await noticeBox.isChecked()) {
    await noticeBox.uncheck();
  }
  if (restrict) {
    if (!(await restrictBox.isChecked())) await restrictBox.check();
    await page.getByPlaceholder('Platform is temporarily read-only for database maintenance...').fill(RESTRICT_MESSAGE);
    await page.locator('input[type=datetime-local]').nth(2).fill(localDateTime(-10));
    await page.locator('input[type=datetime-local]').nth(3).fill(localDateTime(60));
  } else if (await restrictBox.isChecked()) {
    await restrictBox.uncheck();
  }
  await page.getByRole('button', { name: 'Save Maintenance' }).click();
  await expect(page.getByText('Maintenance settings saved.')).toBeVisible();
}

test.describe.serial('superadmin settings: reminders, maintenance notice, restrict operations', () => {
  let reminderBefore = null;

  test.beforeAll(async ({ request }) => {
    const { saToken } = readState();
    reminderBefore = await readReminderDays(request, saToken);
  });

  test.afterEach(async ({ request }) => {
    const { saToken } = readState();
    await putMaintenance(request, saToken, INACTIVE_MAINTENANCE);
  });

  test.afterAll(async ({ request }) => {
    const { saToken } = readState();
    await putMaintenance(request, saToken, INACTIVE_MAINTENANCE);
    if (reminderBefore) {
      const res = await request.put(`${API_URL}/api/superadmin/settings/expiry_reminder_days`, {
        headers: { Authorization: `Bearer ${saToken}` },
        data: { value: reminderBefore },
      });
      expect(res.status()).toBe(200);
    }
  });

  test('expiry reminder days can be added and saved', async ({ page, request }) => {
    const { saToken } = readState();
    await injectSuperadmin(page, saToken);
    await page.goto('/superadmin/settings');
    await expect(page.getByRole('heading', { name: 'Expiry Reminders' })).toBeVisible();

    // The form allows at most 5 unique days: free a slot first when the list is full.
    const current = [...(reminderBefore || [])];
    let expected;
    if (current.length >= 5) {
      const removed = Math.min(...current);
      await page.getByRole('button', { name: `Remove ${removed} days` }).click();
      expected = current.filter((d) => d !== removed);
    } else {
      const newDay = [4, 5, 6, 8, 9, 10].find((d) => !current.includes(d));
      await page.getByRole('spinbutton', { name: 'Add days (1-60)' }).fill(String(newDay));
      await page.getByRole('button', { name: 'Add', exact: true }).click();
      expected = [...current, newDay];
    }
    await page.getByRole('button', { name: 'Save Reminders' }).click();
    await expect(page.getByText('Expiry reminder days saved.')).toBeVisible();

    const saved = await readReminderDays(request, saToken);
    expect([...saved].sort((a, b) => a - b)).toEqual([...expected].sort((a, b) => a - b));
  });

  test('maintenance notice shows as a blue banner in the gym app and on the login page', async ({ browser, page, request }) => {
    const { saToken, shared } = readState();
    const saContext = await browser.newContext();
    const saPage = await saContext.newPage();
    try {
      await injectSuperadmin(saPage, saToken);
      await saveMaintenanceUi(saPage, { notice: true, restrict: false });
    } finally {
      await saContext.close();
    }

    const maintenance = await getMaintenance(request);
    expect(maintenance.noticeVisible).toBe(true);
    expect(maintenance.restrictInEffect).toBe(false);

    // Login page (no session yet).
    await page.goto('/login');
    await expect(page.getByText(NOTICE_MESSAGE)).toBeVisible();

    // Gym app banner.
    await loginOwnerUi(page, shared);
    const banner = page.getByTestId('access-banner-maintenance-notice');
    await expect(banner).toContainText(NOTICE_MESSAGE);
    await expect(page.getByTestId('access-banner-maintenance-restrict')).toHaveCount(0);
  });

  test('restrict operations show the amber banner and reject writes with 423 READ_ONLY', async ({ browser, page, request }) => {
    const { saToken, shared } = readState();
    const saContext = await browser.newContext();
    const saPage = await saContext.newPage();
    try {
      await injectSuperadmin(saPage, saToken);
      await saveMaintenanceUi(saPage, { notice: false, restrict: true });
    } finally {
      await saContext.close();
    }
    expect((await getMaintenance(request)).restrictInEffect).toBe(true);

    await loginOwnerUi(page, shared);
    await expect(page.getByTestId('access-banner-maintenance-restrict')).toContainText(RESTRICT_MESSAGE);

    await page.goto('/webapp?page=Expenses');
    await page.getByRole('button', { name: 'Add Expense' }).first().click();
    await page.locator('form').getByRole('textbox').first().fill('E2E blocked expense');
    await page.locator('form input[type=number]').first().fill('150');
    // The browser sends the POST; the 423 reply is not readable by the page (see the test.fail below),
    // so the rejection itself is verified against the API with the same owner.
    const [postRequest] = await Promise.all([
      page.waitForRequest((r) => r.url().includes('/api/expenses/') && r.method() === 'POST'),
      page.locator('form').getByRole('button', { name: 'Add Expense' }).click(),
    ]);
    expect(postRequest).toBeTruthy();

    const headers = await ownerAuthHeaders(request, shared);
    const blocked = await request.post(`${API_URL}/api/expenses/`, {
      headers,
      data: { description: 'E2E blocked via API', amount: 1, category: 'Other', date: localDate(0), paymentMode: 'cash' },
    });
    expect(blocked.status()).toBe(423);
    expect(await blocked.json()).toMatchObject({ code: 'READ_ONLY', reason: 'maintenance' });

    // Not logged out: still on the gym app.
    await expect(page).toHaveURL(/\/webapp/);
  });

  test('a write blocked by restrict operations shows the restriction message to the user', async ({ browser, page }) => {
    const { saToken, shared } = readState();
    const saContext = await browser.newContext();
    const saPage = await saContext.newPage();
    try {
      await injectSuperadmin(saPage, saToken);
      await saveMaintenanceUi(saPage, { notice: false, restrict: true });
    } finally {
      await saContext.close();
    }

    await loginOwnerUi(page, shared);
    await page.goto('/webapp?page=Expenses');
    await page.getByRole('button', { name: 'Add Expense' }).first().click();
    await page.locator('form').getByRole('textbox').first().fill('E2E blocked expense 2');
    await page.locator('form input[type=number]').first().fill('75');
    await page.locator('form').getByRole('button', { name: 'Add Expense' }).click();

    await expect(page.locator('.bg-red-600', { hasText: RESTRICT_MESSAGE })).toBeVisible({ timeout: 8_000 });
  });
});
