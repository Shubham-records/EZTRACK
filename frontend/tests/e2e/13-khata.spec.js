// Khata: test ledger updates across reload, entry delete, customer delete, and phone validation.
const { test, expect } = require('@playwright/test');
const {
  API_URL,
  readState,
  ownerAuthHeaders,
  loginOwnerUi,
  randomLetters,
  randomId,
} = require('./helpers');

test('Khata customer ledger updates balance and totals across reload, then deletes entries and customer', async ({ page, request }) => {
  const { shared } = readState();
  const auth = await ownerAuthHeaders(request, shared);
  const khataUrl = `${API_URL}/api/khata/customers`;

  const initRes = await request.get(khataUrl, { headers: auth });
  expect(initRes.ok(), 'read initial Khata totals').toBeTruthy();
  const initBody = await initRes.json();
  const initGet = Number(initBody.youWillGet || 0);
  const initTotalText = `₹${initGet.toLocaleString('en-IN')}`;
  const expectedGetTotal = initGet + 600;
  const expectedTotalText = `₹${expectedGetTotal.toLocaleString('en-IN')}`;
  const expectedAfterDelGotText = `₹${(initGet + 1000).toLocaleString('en-IN')}`;

  const suffix = String((parseInt(randomId().slice(0, 6), 16) % 90000) + 10000);
  const customerName = `E2E Khata ${randomLetters(6)}`;
  const customerPhone = `90000${suffix}`;
  let customerId = null;

  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  try {
    await loginOwnerUi(page, shared);
    await page.getByRole('button', { name: 'Khata', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Khata', exact: true })).toBeVisible();

    await page.getByTestId('khata-add-customer-btn').click();
    await page.getByTestId('khata-customer-name-input').fill(customerName);
    await page.getByTestId('khata-customer-phone-input').fill(customerPhone);

    const [createdRes] = await Promise.all([
      page.waitForResponse(
        (r) =>
          (r.url().startsWith(khataUrl) || r.url().endsWith('/api/khata/customers')) &&
          r.request().method() === 'POST'
      ),
      page.getByTestId('khata-customer-submit').click(),
    ]);
    expect(createdRes.status()).toBe(201);
    customerId = (await createdRes.json()).id;

    const customerRow = page.getByTestId(`khata-customer-row-${customerId}`);
    await expect(customerRow).toBeVisible();
    await customerRow.click();
    await expect(page.getByTestId('khata-detail-view')).toBeVisible();

    // Add You gave 1000.
    await page.getByTestId('khata-gave-btn').click();
    await page.getByTestId('khata-entry-amount').fill('1000');
    const [gaveRes] = await Promise.all([
      page.waitForResponse(
        (r) =>
          r.url().includes(`/api/khata/customers/${customerId}/entries`) &&
          r.request().method() === 'POST'
      ),
      page.getByTestId('khata-entry-submit').click(),
    ]);
    expect(gaveRes.status()).toBe(201);
    const gaveEntryId = (await gaveRes.json()).id;
    await expect(page.getByTestId('khata-detail-balance')).toHaveText('₹1,000');

    // Add You got 400.
    await page.getByTestId('khata-got-btn').click();
    await page.getByTestId('khata-entry-amount').fill('400');
    const [gotRes] = await Promise.all([
      page.waitForResponse(
        (r) =>
          r.url().includes(`/api/khata/customers/${customerId}/entries`) &&
          r.request().method() === 'POST'
      ),
      page.getByTestId('khata-entry-submit').click(),
    ]);
    expect(gotRes.status()).toBe(201);
    const gotEntryId = (await gotRes.json()).id;

    await expect(page.getByTestId('khata-detail-balance')).toHaveText('₹600');
    await expect(page.getByTestId('khata-total-get')).toHaveText(expectedTotalText);

    await page.getByTestId('khata-back-btn').click();
    await expect(customerRow).toContainText('₹600');

    // Reload and verify persistence.
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Khata', exact: true })).toBeVisible();
    await expect(page.getByTestId('khata-total-get')).toHaveText(expectedTotalText);
    const reloadedRow = page.getByTestId(`khata-customer-row-${customerId}`);
    await expect(reloadedRow).toContainText('₹600');

    // Open customer and delete the You got 400 entry without a reload.
    await reloadedRow.click();
    await expect(page.getByTestId('khata-detail-view')).toBeVisible();
    await page.getByTestId(`khata-delete-entry-${gotEntryId}`).click();
    await expect(page.getByRole('heading', { name: 'Delete entry' })).toBeVisible();
    const [delGotRes] = await Promise.all([
      page.waitForResponse(
        (r) =>
          r.url().includes(`/api/khata/entries/${gotEntryId}`) &&
          r.request().method() === 'DELETE'
      ),
      page.getByRole('button', { name: 'Delete', exact: true }).click(),
    ]);
    expect(delGotRes.status()).toBe(204);
    await expect(page.getByRole('heading', { name: 'Delete entry' })).toBeHidden();
    await expect(page.getByTestId(`khata-entry-row-${gotEntryId}`)).toHaveCount(0);
    await expect(page.getByTestId(`khata-entry-row-${gaveEntryId}`)).toBeVisible();
    await expect(page.getByTestId('khata-detail-balance')).toHaveText('₹1,000');
    await expect(page.getByTestId('khata-total-get')).toHaveText(expectedAfterDelGotText);

    // Delete the second entry so balance reaches zero.
    await page.getByTestId(`khata-delete-entry-${gaveEntryId}`).click();
    const [delGaveRes] = await Promise.all([
      page.waitForResponse(
        (r) =>
          r.url().includes(`/api/khata/entries/${gaveEntryId}`) &&
          r.request().method() === 'DELETE'
      ),
      page.getByRole('button', { name: 'Delete', exact: true }).click(),
    ]);
    expect(delGaveRes.status()).toBe(204);
    await expect(page.getByTestId(`khata-entry-row-${gaveEntryId}`)).toHaveCount(0);
    await expect(page.getByTestId('khata-entries-empty')).toBeVisible();
    await expect(page.getByTestId('khata-detail-balance')).toHaveText('₹0');
    await expect(page.getByTestId('khata-total-get')).toHaveText(initTotalText);

    // Delete the settled customer and verify it leaves the list without a reload.
    await page.getByTestId('khata-delete-customer-btn').click();
    await expect(page.getByRole('heading', { name: 'Delete customer' })).toBeVisible();
    const [delCustRes] = await Promise.all([
      page.waitForResponse(
        (r) =>
          r.url().includes(`/api/khata/customers/${customerId}`) &&
          r.request().method() === 'DELETE'
      ),
      page.getByRole('button', { name: 'Delete', exact: true }).click(),
    ]);
    expect(delCustRes.ok()).toBeTruthy();
    await expect(page.getByRole('heading', { name: 'Delete customer' })).toBeHidden();
    await expect(page.getByTestId('khata-detail-view')).toBeHidden();
    await expect(page.getByTestId(`khata-customer-row-${customerId}`)).toHaveCount(0);
    customerId = null;

    expect(pageErrors).toEqual([]);
  } finally {
    if (customerId) {
      const entriesRes = await request.get(`${khataUrl}/${customerId}/entries?page=1&page_size=100`, {
        headers: auth,
      });
      if (entriesRes.ok()) {
        const entriesBody = await entriesRes.json();
        for (const entry of entriesBody.data || []) {
          const delEntryRes = await request.delete(`${API_URL}/api/khata/entries/${entry.id}`, {
            headers: auth,
          });
          expect(delEntryRes.ok(), `delete test entry ${entry.id}`).toBeTruthy();
        }
      }
      const delCustRes = await request.delete(`${khataUrl}/${customerId}`, { headers: auth });
      expect(delCustRes.ok(), `delete test customer ${customerId}`).toBeTruthy();
    }
  }
});

test('Khata customer form shows clean phone validation error without Value error prefix', async ({ page }) => {
  const { shared } = readState();
  const khataUrl = `${API_URL}/api/khata/customers`;

  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await loginOwnerUi(page, shared);
  await page.getByRole('button', { name: 'Khata', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Khata', exact: true })).toBeVisible();

  await page.getByTestId('khata-add-customer-btn').click();
  await page.getByTestId('khata-customer-name-input').fill(`E2E Bad Phone ${randomLetters(5)}`);
  await page.getByTestId('khata-customer-phone-input').fill('12345');

  const [badRes] = await Promise.all([
    page.waitForResponse(
      (r) =>
        (r.url().startsWith(khataUrl) || r.url().endsWith('/api/khata/customers')) &&
        r.request().method() === 'POST'
    ),
    page.getByTestId('khata-customer-submit').click(),
  ]);
  expect(badRes.status()).toBe(422);

  const errorBanner = page.getByTestId('khata-customer-form-error');
  await expect(errorBanner).toBeVisible();
  await expect(errorBanner).toContainText('Invalid phone number');
  await expect(errorBanner).not.toContainText('Value error');

  await page.getByRole('button', { name: 'Close modal' }).click();
  expect(pageErrors).toEqual([]);
});
