// Check (e): superadmin sets a gym's trial end to a past date -> gym app shows the red read-only
// banner and writes are rejected; "Activate 1 month" restores writes. Uses its own gym.
const { test, expect } = require('@playwright/test');
const {
  API_URL,
  createOwner,
  ownerAuthHeaders,
  readState,
  injectSuperadmin,
  loginOwnerUi,
  localDate,
} = require('./helpers');

let owner = null;

/** Superadmin gym detail page for this owner's gym, reached via the Gyms list search. */
async function openGymDetailUi(page) {
  await page.goto('/superadmin/gyms');
  await page.getByPlaceholder('Search gym name, owner email, or username...').fill(owner.gymName);
  await page.getByRole('link', { name: owner.gymName }).click();
  await expect(page).toHaveURL(/\/superadmin\/gym\?id=/);
  await expect(page.getByRole('heading', { name: owner.gymName, level: 1 })).toBeVisible();
}

/** Fill the Add Expense form on the Expenses page and submit it. */
async function fillAndSubmitExpenseUi(page, description, amount) {
  await page.goto('/webapp?page=Expenses');
  await page.getByRole('button', { name: 'Add Expense' }).first().click();
  await page.locator('form').getByRole('textbox').first().fill(description);
  await page.locator('form input[type=number]').first().fill(String(amount));
  return page.locator('form').getByRole('button', { name: 'Add Expense' });
}

test.describe.serial('gym trial ended -> read-only -> activate', () => {
  test.beforeAll(async ({ request }) => {
    owner = await createOwner(request, 'trial');
  });

  test('trial end in the past makes the gym read-only and writes are rejected', async ({ browser, page, request }) => {
    const { saToken } = readState();
    const saContext = await browser.newContext();
    const saPage = await saContext.newPage();
    try {
      await injectSuperadmin(saPage, saToken);
      await openGymDetailUi(saPage);

      await saPage.locator('input[type=date]').first().fill(localDate(-2));
      await saPage.getByRole('button', { name: 'Save Subscription' }).click();
      await expect(saPage.getByText('Subscription updated.')).toBeVisible();
    } finally {
      await saContext.close();
    }

    await loginOwnerUi(page, owner);
    await expect(page.getByTestId('access-banner-trial_ended')).toContainText('Your free trial has ended');
    await expect(page.getByTestId('access-banner-trial_ended')).toContainText('read-only');

    const submit = await fillAndSubmitExpenseUi(page, 'E2E write during trial end', 99);
    const [postRequest] = await Promise.all([
      page.waitForRequest((r) => r.url().includes('/api/expenses/') && r.method() === 'POST'),
      submit.click(),
    ]);
    expect(postRequest).toBeTruthy();

    // The page cannot read the 423 reply (see the test.fail below); verify it against the API.
    const headers = await ownerAuthHeaders(request, owner);
    const blocked = await request.post(`${API_URL}/api/expenses/`, {
      headers,
      data: { description: 'E2E blocked via API', amount: 1, category: 'Other', date: localDate(0), paymentMode: 'cash' },
    });
    expect(blocked.status()).toBe(423);
    expect(await blocked.json()).toMatchObject({ code: 'READ_ONLY' });
    await expect(page).toHaveURL(/\/webapp/);
  });

  test('a write blocked by the trial end shows the read-only message to the user', async ({ page }) => {
    await loginOwnerUi(page, owner);
    await expect(page.getByTestId('access-banner-trial_ended')).toBeVisible();

    const submit = await fillAndSubmitExpenseUi(page, 'E2E write message check', 10);
    await submit.click();

    await expect(page.locator('.bg-red-600', { hasText: 'free trial has ended' })).toBeVisible({ timeout: 8_000 });
  });

  test('Activate 1 month restores writes for the gym', async ({ browser, page }) => {
    const { saToken } = readState();
    const saContext = await browser.newContext();
    const saPage = await saContext.newPage();
    try {
      await injectSuperadmin(saPage, saToken);
      await openGymDetailUi(saPage);

      await saPage.getByRole('button', { name: 'Activate 1 month' }).click();
      await expect(saPage.getByText('Activated subscription for 1 month.')).toBeVisible();
    } finally {
      await saContext.close();
    }

    await loginOwnerUi(page, owner);
    await expect(page.getByTestId('access-banner-trial_ended')).toHaveCount(0);

    const submit = await fillAndSubmitExpenseUi(page, 'E2E write after activation', 120);
    const [response] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/expenses/') && r.request().method() === 'POST'),
      submit.click(),
    ]);
    expect(response.status()).toBe(201);
  });
});
