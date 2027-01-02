// Protein billing: test customer search, duplicate rules, and slow search order.
const { test, expect } = require('@playwright/test');
const {
  API_URL,
  readState,
  ownerAuthHeaders,
  loginOwnerUi,
  randomLetters,
  randomId,
  localDate,
} = require('./helpers');

function uniquePhoneSuffix() {
  return String((parseInt(randomId().slice(0, 6), 16) % 90000) + 10000);
}

async function openProteinBilling(page) {
  await page.getByRole('button', { name: 'Billing', exact: true }).click();
  await page.getByRole('button', { name: 'Protein', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Protein Billing' })).toBeVisible();
}

async function addProteinAndMakeDueBill(page, productName) {
  await page.getByPlaceholder(/Search by product name/).fill(productName);
  await page.getByRole('button', { name: new RegExp(productName) }).click();
  await page.locator('select[name="paymentStatus"]').selectOption('UNPAID');
  await page.getByTestId('billing-confirm-btn').click();
}

test('Protein billing links existing customers, separates new ones, and handles choice boxes', async ({ page, request }) => {
  const { shared } = readState();
  const auth = await ownerAuthHeaders(request, shared);
  const suffix = randomId().slice(0, 6);
  const productName = `E2E Whey ${suffix}`;

  // Create one protein product for this test.
  const proteinRes = await request.post(`${API_URL}/api/proteins`, {
    headers: auth,
    data: {
      Year: String(new Date().getFullYear()),
      Month: 'January',
      Brand: 'E2EBrand',
      ProductName: productName,
      Flavour: 'Vanilla',
      Weight: '1',
      Quantity: '50',
      MRPPrice: '600',
      LandingPrice: '350',
      SellingPrice: 500,
      TotalPrice: '17500.00',
      ProfitAmount: 150,
      ExpiryDate: null,
      Remark: '',
    },
  });
  expect(proteinRes.ok(), 'create protein product').toBeTruthy();

  // Create customer A with 200 due in Khata.
  const nameA = `Asha ${randomLetters(6)}`;
  const phoneA = `93000${uniquePhoneSuffix()}`;
  const custARes = await request.post(`${API_URL}/api/khata/customers`, {
    headers: auth,
    data: { name: nameA, phone: phoneA, notes: null },
  });
  expect(custARes.status()).toBe(201);
  const custAId = (await custARes.json()).id;

  const entryARes = await request.post(`${API_URL}/api/khata/customers/${custAId}/entries`, {
    headers: auth,
    data: {
      entryType: 'GAVE',
      amount: '200',
      entryDate: localDate(0),
      paymentMode: 'CASH',
      note: null,
      category: 'SUPPLEMENT',
    },
  });
  expect(entryARes.status()).toBe(201);

  // Create customer D with 100 due for the Same person test.
  const nameD = `Deepa ${randomLetters(6)}`;
  const phoneD = `94000${uniquePhoneSuffix()}`;
  const custDRes = await request.post(`${API_URL}/api/khata/customers`, {
    headers: auth,
    data: { name: nameD, phone: phoneD, notes: null },
  });
  expect(custDRes.status()).toBe(201);
  const custDId = (await custDRes.json()).id;

  const entryDRes = await request.post(`${API_URL}/api/khata/customers/${custDId}/entries`, {
    headers: auth,
    data: {
      entryType: 'GAVE',
      amount: '100',
      entryDate: localDate(0),
      paymentMode: 'CASH',
      note: null,
      category: 'SUPPLEMENT',
    },
  });
  expect(entryDRes.status()).toBe(201);

  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await loginOwnerUi(page, shared);
  await openProteinBilling(page);

  const nameInput = page.getByTestId('protein-customer-name');
  const phoneInput = page.getByTestId('protein-customer-phone');
  const searchList = page.getByTestId('customer-search-list');
  const customerStatus = page.getByTestId('customer-status');

  // 1. Select an existing customer and make a due bill.
  await nameInput.fill(nameA);
  await expect(searchList).toBeVisible();
  const optionA = page.getByTestId('customer-search-option').filter({ hasText: nameA }).first();
  await expect(optionA).toContainText(phoneA);
  await expect(optionA).toContainText('200');
  await optionA.click();

  await expect(searchList).toBeHidden();
  await expect(nameInput).toHaveValue(nameA);
  await expect(phoneInput).toHaveValue(phoneA);
  await expect(customerStatus).toContainText('Existing customer');
  await expect(customerStatus).toContainText('200');

  await addProteinAndMakeDueBill(page, productName);
  await expect(page.getByRole('heading', { name: 'Bill saved' })).toBeVisible();
  await page.getByTestId('billing-done-btn').click();

  // Verify the due went to the same Khata customer (200 + 500 = 700).
  const afterA = await (await request.get(`${API_URL}/api/khata/customers/${custAId}`, { headers: auth })).json();
  expect(Number(afterA.balance)).toBe(700);

  // 2. Same name with another number makes a new customer.
  const phoneB = `95000${uniquePhoneSuffix()}`;
  await nameInput.fill(nameA);
  await expect(searchList).toBeVisible();
  await nameInput.press('Escape');
  await expect(searchList).toBeHidden();
  await phoneInput.fill(phoneB);
  await expect(customerStatus).toHaveText('New customer');

  await addProteinAndMakeDueBill(page, productName);
  await expect(page.getByRole('heading', { name: 'Bill saved' })).toBeVisible();
  await page.getByTestId('billing-done-btn').click();

  const listSameName = await (await request.get(
    `${API_URL}/api/khata/customers?search=${encodeURIComponent(nameA)}&category=all`,
    { headers: auth }
  )).json();
  const sameNameRows = listSameName.data || [];
  const rowA = sameNameRows.find((r) => r.id === custAId);
  const rowB = sameNameRows.find((r) => r.id !== custAId && String(r.phone || '').endsWith(phoneB));
  expect(Number(rowA.balance)).toBe(700);
  expect(rowB).toBeTruthy();
  expect(Number(rowB.balance)).toBe(500);

  // 3. Same number with another name shows the box, and New customer makes a separate customer.
  const otherName = `Kiran ${randomLetters(6)}`;
  await nameInput.fill(otherName);
  await phoneInput.fill(phoneA);
  const choiceBox = page.getByTestId('customer-choice-box');
  await expect(choiceBox).toBeVisible();
  await expect(choiceBox).toContainText(`This number is saved for ${nameA}`);

  // Pending choice stops a due bill until the user picks an action.
  await addProteinAndMakeDueBill(page, productName);
  await expect(page.getByText('Choose Same person or New customer')).toBeVisible();

  await page.getByTestId('customer-choice-new').click();
  await expect(choiceBox).toBeHidden();
  await expect(customerStatus).toHaveText('New customer');

  await page.getByTestId('billing-confirm-btn').click();
  await expect(page.getByRole('heading', { name: 'Bill saved' })).toBeVisible();
  await page.getByTestId('billing-done-btn').click();

  const listOtherName = await (await request.get(
    `${API_URL}/api/khata/customers?search=${encodeURIComponent(otherName)}&category=all`,
    { headers: auth }
  )).json();
  const otherRow = (listOtherName.data || []).find((r) => r.name === otherName);
  expect(otherRow).toBeTruthy();
  expect(Number(otherRow.balance)).toBe(500);
  const checkA = await (await request.get(`${API_URL}/api/khata/customers/${custAId}`, { headers: auth })).json();
  expect(Number(checkA.balance)).toBe(700);

  // 4. Same person adds to the old customer.
  const aliasName = `Alias ${randomLetters(6)}`;
  await nameInput.fill(aliasName);
  await phoneInput.fill(phoneD);
  await expect(choiceBox).toBeVisible();
  await expect(choiceBox).toContainText(`This number is saved for ${nameD}`);

  await page.getByTestId('customer-choice-same').click();
  await expect(choiceBox).toBeHidden();
  await expect(nameInput).toHaveValue(nameD);
  await expect(customerStatus).toContainText('Existing customer');

  await addProteinAndMakeDueBill(page, productName);
  await expect(page.getByRole('heading', { name: 'Bill saved' })).toBeVisible();
  await page.getByTestId('billing-done-btn').click();

  const afterD = await (await request.get(`${API_URL}/api/khata/customers/${custDId}`, { headers: auth })).json();
  expect(Number(afterD.balance)).toBe(600);

  expect(pageErrors).toEqual([]);
});

test('Slow old answer does not replace a new one, keyboard selection works, and failed search does not block billing', async ({ page, request }) => {
  const { shared } = readState();
  const auth = await ownerAuthHeaders(request, shared);
  const suffix = randomId().slice(0, 6);
  const productName = `E2E Isolate ${suffix}`;

  const proteinRes = await request.post(`${API_URL}/api/proteins`, {
    headers: auth,
    data: {
      Year: String(new Date().getFullYear()),
      Month: 'January',
      Brand: 'E2EBrand',
      ProductName: productName,
      Flavour: 'Chocolate',
      Weight: '1',
      Quantity: '20',
      MRPPrice: '800',
      LandingPrice: '500',
      SellingPrice: 700,
      TotalPrice: '10000.00',
      ProfitAmount: 200,
      ExpiryDate: null,
      Remark: '',
    },
  });
  expect(proteinRes.ok(), 'create protein product').toBeTruthy();

  await page.route('**/api/khata/customer-search*', async (route) => {
    const url = new URL(route.request().url());
    const q = url.searchParams.get('q') || '';
    if (q === 'OldSlow') {
      await new Promise((r) => setTimeout(r, 1200));
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: [
            {
              khataCustomerId: null,
              memberId: null,
              name: 'Old Slow Person',
              phone: '+919000000001',
              due: 100,
              source: 'KHATA',
            },
          ],
        }),
      });
      return;
    }
    if (q === 'NewFast') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: [
            {
              khataCustomerId: null,
              memberId: 'mem-1',
              name: 'New Fast Person',
              phone: '+919000000002',
              due: 0,
              source: 'MEMBER',
            },
          ],
        }),
      });
      return;
    }
    if (q === 'Rao') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: [
            {
              khataCustomerId: '00000000-0000-0000-0000-000000000011',
              memberId: null,
              name: 'A. K. Rao-2',
              phone: '+14155551234',
              due: 0,
              source: 'KHATA',
            },
          ],
        }),
      });
      return;
    }
    if (q === 'Meena') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: [
            {
              khataCustomerId: '00000000-0000-0000-0000-000000000022',
              memberId: null,
              name: 'Meena',
              phone: null,
              due: 150,
              source: 'KHATA',
            },
          ],
        }),
      });
      return;
    }
    if (q === 'FailSearch') {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'Search down' }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ data: [] }),
    });
  });

  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await loginOwnerUi(page, shared);
  await openProteinBilling(page);

  const nameInput = page.getByTestId('protein-customer-name');
  const phoneInput = page.getByTestId('protein-customer-phone');
  const searchList = page.getByTestId('customer-search-list');

  // Trigger OldSlow search, then replace it with NewFast before OldSlow finishes.
  const slowReq = page.waitForRequest((req) => req.url().includes('q=OldSlow'));
  const slowRes = page.waitForResponse((res) => res.url().includes('q=OldSlow'));
  await nameInput.fill('OldSlow');
  await slowReq;

  await nameInput.fill('NewFast');
  await expect(searchList).toBeVisible();
  await expect(searchList).toContainText('New Fast Person');

  // Wait for the slow OldSlow answer and confirm it did not replace NewFast.
  await slowRes;
  await expect(searchList).toContainText('New Fast Person');
  await expect(searchList).not.toContainText('Old Slow Person');

  // Keyboard ArrowDown and Enter select the row without submitting the form.
  await nameInput.fill('Rao');
  await expect(searchList).toContainText('A. K. Rao-2');
  await nameInput.press('ArrowDown');
  await nameInput.press('Enter');
  await expect(searchList).toBeHidden();
  await expect(nameInput).toHaveValue('A. K. Rao-2');
  await expect(phoneInput).toHaveValue('');
  await expect(page.getByRole('heading', { name: 'Bill saved' })).toBeHidden();
  await expect(page.getByTestId('customer-status')).toContainText('Existing customer');

  // Khata customer with no number prompts to add the typed number.
  await nameInput.fill('Meena');
  await expect(searchList).toContainText('No phone');
  await nameInput.press('Escape');
  await phoneInput.fill('9876501234');
  const choiceBox = page.getByTestId('customer-choice-box');
  await expect(choiceBox).toContainText('Meena is saved with no number.');
  await page.getByTestId('customer-choice-same').click();
  await expect(choiceBox).toBeHidden();
  await expect(phoneInput).toHaveValue('9876501234');
  await expect(page.getByTestId('customer-status')).toContainText('Existing customer');
  await expect(page.getByTestId('customer-status')).toContainText('150');

  // Failed search shows no error toast and does not block a paid bill.
  const failRes = page.waitForResponse((res) => res.url().includes('q=FailSearch'));
  await nameInput.fill('FailSearch');
  await failRes;
  await expect(page.getByText('Search down')).toHaveCount(0);
  await expect(page.getByTestId('customer-status')).toHaveText('New customer');

  await page.getByPlaceholder(/Search by product name/).fill(productName);
  await page.getByRole('button', { name: new RegExp(productName) }).click();
  await page.getByTestId('billing-confirm-btn').click();
  await expect(page.getByRole('heading', { name: 'Bill saved' })).toBeVisible();
  await page.getByTestId('billing-done-btn').click();

  expect(pageErrors).toEqual([]);
});
