// Automatic WhatsApp bill: the "Bill saved" window and the send mode setting.
// The three WhatsApp routes are route mocks. No message goes to a provider.
const { test, expect } = require('@playwright/test');
const {
  API_URL,
  OWNER_PASSWORD,
  readState,
  randomId,
  ownerAuthHeaders,
  loginOwnerUi,
  randomLetters,
  localDate,
} = require('./helpers');

const json = (route, body) =>
  route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });

const AMPLE = { balance: 500, lowBalance: false, lowBalanceLimit: 50 };
const LOW = { balance: 32, lowBalance: true, lowBalanceLimit: 50 };

// Mock the three routes. Returns the counts of the calls.
// hold: a promise that the auto-status answer waits for. sendStatus: the HTTP status of the send.
async function mockWhatsApp(
  page,
  { mode = 'AUTO', ready = true, balance = AMPLE, send = {}, sendStatus = 200, hold = null } = {}
) {
  const calls = { auto: 0, post: 0, status: 0 };
  await page.route('**/api/whatsapp/auto-status', async (route) => {
    calls.auto += 1;
    await hold;
    return json(route, {
      mode,
      ready,
      missing: ready ? [] : ['Connect your WhatsApp account in Settings > WhatsApp.'],
      approvedUses: ready ? ['PROTEIN'] : [],
      ...balance,
    });
  });
  await page.route('**/api/whatsapp/bills/*/send', (route) => {
    calls.post += 1;
    if (sendStatus !== 200) {
      return route.fulfill({
        status: sendStatus,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'The image is too large' }),
      });
    }
    return json(route, { status: 'QUEUED', message: 'WhatsApp: sending.', messageId: 'm1', ...balance, ...send });
  });
  await page.route('**/api/whatsapp/bills/*/status', (route) => {
    calls.status += 1;
    return json(route, { status: 'DELIVERED', message: 'WhatsApp: delivered.', ...balance });
  });
  return calls;
}

// Create a protein product through the API. Returns its name.
async function createProduct(request) {
  const { shared } = readState();
  const auth = await ownerAuthHeaders(request, shared);
  const productName = `E2E Auto Whey ${randomLetters(6)}`;
  const product = await request.post(`${API_URL}/api/proteins`, {
    headers: auth,
    data: { Brand: 'E2E', ProductName: productName, Quantity: 5, SellingPrice: 300, MRPPrice: 300, LandingPrice: 200 },
  });
  expect(product.status(), 'create product').toBe(201);
  return productName;
}

// Make a protein bill in the UI. The "Bill saved" window stays open.
// productName: a product made before the page loaded its product list (see the second-bill test).
async function makeBill(page, request, { login = true, productName = null } = {}) {
  const { shared } = readState();
  const name = productName || (await createProduct(request));
  if (login) await loginOwnerUi(page, shared);
  await page.getByRole('button', { name: 'Billing', exact: true }).click();
  await page.getByRole('button', { name: /^protein$/i }).click();
  await page.locator('input[name="customerName"]').fill('Auto Buyer');
  await page.locator('input[name="customerWhatsapp"]').fill('9876543210');
  await page.getByPlaceholder(/Search by product name/).fill(name);
  await page.getByText(name).first().click();
  await page.getByTestId('billing-confirm-btn').click();
  await expect(page.getByRole('heading', { name: 'Bill saved' })).toBeVisible();
}

test('manual mode: no status row and no send', async ({ page, request }) => {
  const calls = await mockWhatsApp(page, { mode: 'MANUAL' });
  await makeBill(page, request);
  await expect.poll(() => calls.auto).toBeGreaterThan(0);
  await page.waitForTimeout(2000);
  await expect(page.getByTestId('bill-wa-status')).toHaveCount(0);
  await expect(page.getByTestId('bill-wa-low-balance')).toHaveCount(0);
  await expect(page.getByTestId('billing-whatsapp-btn')).toHaveText('WhatsApp');
  expect(calls.post).toBe(0);
});

test('auto mode: one send, then Delivered', async ({ page, request }) => {
  const calls = await mockWhatsApp(page);
  await makeBill(page, request);
  await expect(page.getByTestId('bill-wa-status')).toHaveText('Delivered on WhatsApp');
  await expect(page.getByTestId('bill-wa-status')).toHaveAttribute('data-tone', 'green');
  await expect(page.getByTestId('billing-whatsapp-btn')).toHaveText('Share from phone');
  await expect(page.getByTestId('billing-download-btn')).toBeEnabled();
  await expect(page.getByTestId('bill-wa-low-balance')).toHaveCount(0);
  expect(calls.post).toBe(1);
});

test('auto mode: low balance banner', async ({ page, request }) => {
  await mockWhatsApp(page, { balance: LOW });
  await makeBill(page, request);
  await expect(page.getByTestId('bill-wa-low-balance')).toHaveText(
    'Low WhatsApp balance: Rs 32. Recharge at Fast2SMS.'
  );
});

test('LOW_CREDITS: red banner and the phone share', async ({ page, request }) => {
  const message = 'WhatsApp credits are low. Recharge at Fast2SMS.';
  const calls = await mockWhatsApp(page, {
    balance: LOW,
    send: { status: 'NOT_SENT', reasonCode: 'LOW_CREDITS', message },
  });
  await makeBill(page, request);
  await expect(page.getByTestId('bill-wa-status')).toHaveText(`Not sent on WhatsApp: ${message} Share from phone.`);
  await expect(page.getByTestId('bill-wa-status')).toHaveAttribute('data-tone', 'red');
  await expect(page.getByTestId('bill-wa-low-balance')).toHaveText(
    'Bill not sent on WhatsApp. Balance is too low. Share from phone.'
  );
  await expect(page.getByTestId('billing-whatsapp-btn')).toHaveText('Share from phone');
  await expect(page.getByTestId('billing-whatsapp-btn')).toBeEnabled();
  expect(calls.status).toBe(0);
});

test('Automatic cannot be selected when WhatsApp is not ready', async ({ page }) => {
  const { shared } = readState();
  await mockWhatsApp(page, { mode: 'MANUAL', ready: false });
  await loginOwnerUi(page, shared);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const section = page.getByTestId('whatsapp-send-mode');
  await expect(section.getByText('Connect your WhatsApp account in Settings > WhatsApp.')).toBeVisible();
  await expect(section.getByRole('radio', { name: 'Automatic' })).toBeDisabled();
  await expect(section.getByRole('radio', { name: 'Manual' })).toBeChecked();
  await expect(page.getByTestId('whatsapp-low-balance')).toBeVisible();
});

test('a second bill directly after the first is also sent', async ({ page, request }) => {
  const calls = await mockWhatsApp(page);
  // Make the second product before the first login, so the product list of the page has it.
  const second = await createProduct(request);
  await makeBill(page, request);
  await expect(page.getByTestId('bill-wa-status')).toHaveText('Delivered on WhatsApp');
  await page.getByTestId('billing-done-btn').click();
  await makeBill(page, request, { login: false, productName: second });
  await expect(page.getByTestId('bill-wa-status')).toHaveText('Delivered on WhatsApp');
  expect(calls.post).toBe(2);
});

test('the window is closed before the send: the bill still goes', async ({ page, request }) => {
  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  const calls = await mockWhatsApp(page, { hold });
  await makeBill(page, request);
  await expect.poll(() => calls.auto).toBeGreaterThan(0);
  await page.getByTestId('billing-done-btn').click();
  release();
  await expect.poll(() => calls.post, { timeout: 30_000 }).toBe(1);
});

test('a failed POST shows Not sent', async ({ page, request }) => {
  const calls = await mockWhatsApp(page, { sendStatus: 400 });
  await makeBill(page, request);
  await expect(page.getByTestId('bill-wa-status')).toHaveText(
    'Not sent on WhatsApp: The image is too large. Share from phone.'
  );
  await expect(page.getByTestId('billing-whatsapp-btn')).toBeEnabled();
  expect(calls.post).toBe(1);
});

// Make a renewal in the UI. change() edits the server reply. Gives the counts of the calls.
async function renewWithReply(page, request, change, check) {
  const { shared } = readState();
  const auth = await ownerAuthHeaders(request, shared);
  const plan = `E2E Auto ${randomLetters(6)}`;
  const pricing = await request.post(`${API_URL}/api/settings/pricing/member-matrix/bulk`, {
    headers: auth,
    data: { matrix: { [plan]: { Monthly: 1000 } } },
  });
  expect(pricing.status(), 'set member price').toBe(200);
  try {
    const created = await request.post(`${API_URL}/api/members`, {
      headers: auth,
      data: {
        Name: `Nila ${randomLetters(7)}`,
        Gender: 'Female',
        Age: 30,
        Mobile: '9876500001',
        PlanType: plan,
        PlanPeriod: 'Monthly',
        DateOfJoining: localDate(-30).split('-').reverse().join('/'),
        LastPaymentAmount: 777,
      },
    });
    expect(created.status(), 'create member').toBe(201);
    const member = await created.json();

    const calls = await mockWhatsApp(page);
    await page.route('**/api/members/renewal', async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      await route.fulfill({ response, json: change(body) });
    });
    await loginOwnerUi(page, shared);
    await page.goto('/webapp?page=Billing');
    await page.getByRole('button', { name: /^renewal$/i }).first().click();
    const idField = page.getByPlaceholder('Enter Client ID and press Tab or Enter');
    await expect(idField).toBeEnabled();
    await idField.fill(String(member.MembershipReceiptnumber));
    await idField.press('Enter');
    await expect(page.getByText(`✓ ${member.Name}`)).toBeVisible();
    // The lookup clears the renewal date. The form needs one (as in spec 16).
    await page.locator('input[name="DateOfRenewal"]').fill(localDate(0));
    await page.locator('#agreeTerms').check();
    await page.getByTestId('billing-confirm-btn').click();
    await expect(page.getByRole('heading', { name: /^(Bill|Member) saved$/ })).toBeVisible();
    await page.waitForTimeout(3000);
    await expect(page.getByTestId('bill-wa-status')).toHaveCount(0);
    expect(calls.post).toBe(0);
    await check();
  } finally {
    await request.delete(`${API_URL}/api/settings/pricing/member-matrix/${encodeURIComponent(plan)}`, { headers: auth });
  }
}

test('createdInvoiceId null: no bill, no send and no share', async ({ page, request }) => {
  await renewWithReply(page, request, (body) => ({ ...body, createdInvoiceId: null }), async () => {
    await expect(page.getByTestId('billing-no-bill')).toHaveText(
      'Saved. No bill was made, because the total is Rs 0.'
    );
    await expect(page.getByTestId('billing-download-btn')).toHaveCount(0);
    await expect(page.getByTestId('billing-whatsapp-btn')).toHaveCount(0);
    await expect(page.getByTestId('billing-done-btn')).toBeVisible();
  });
});

test('old server without createdInvoiceId: Download and share stay', async ({ page, request }) => {
  const drop = ({ createdInvoiceId, ...body }) => body;
  await renewWithReply(page, request, drop, async () => {
    await expect(page.getByTestId('billing-no-bill')).toHaveCount(0);
    await expect(page.getByTestId('billing-download-btn')).toBeVisible();
    await expect(page.getByTestId('billing-whatsapp-btn')).toHaveText('WhatsApp');
  });
});

// The General tab: wait for the save request and give its body.
async function saveSettings(page) {
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/api/settings') && r.request().method() === 'PUT'),
    page.getByRole('button', { name: 'Save Changes', exact: true }).click(),
  ]);
  expect(response.status()).toBe(200);
  return response.request().postDataJSON();
}

test('an owner selects Automatic and saves', async ({ page, request }) => {
  const { shared } = readState();
  const auth = await ownerAuthHeaders(request, shared);
  const current = await (await request.get(`${API_URL}/api/settings`, { headers: auth })).json();
  await mockWhatsApp(page, { mode: 'MANUAL' });
  // The test gym has no provider account, so the server would refuse AUTO. Mock only the save.
  await page.route('**/api/settings', (route) =>
    route.request().method() === 'PUT'
      ? json(route, { ...current, whatsappSendMode: 'AUTO' })
      : route.fallback()
  );
  await loginOwnerUi(page, shared);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const section = page.getByTestId('whatsapp-send-mode');
  await section.getByRole('radio', { name: 'Automatic' }).check();
  const body = await saveSettings(page);
  expect(body.whatsappSendMode).toBe('AUTO');
  await expect(section.getByRole('radio', { name: 'Automatic' })).toBeChecked();
});

test('a manager saves General without the owner settings', async ({ page, request }) => {
  const { shared } = readState();
  const auth = await ownerAuthHeaders(request, shared);
  const before = await (await request.get(`${API_URL}/api/settings`, { headers: auth })).json();
  const branches = await (await request.get(`${API_URL}/api/branch-details/all`, { headers: auth })).json();
  const manager = { username: `e2e_mgr_${randomId()}`.toLowerCase(), password: OWNER_PASSWORD };
  const created = await request.post(`${API_URL}/api/staff`, {
    headers: auth,
    data: { ...manager, role: 'MANAGER', permissions: [], branchIds: branches.length ? [branches[0].id] : [] },
  });
  expect(created.status(), `create manager: ${await created.text()}`).toBe(201);
  try {
    await mockWhatsApp(page, { mode: 'MANUAL' });
    await loginOwnerUi(page, manager, manager.password);
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const section = page.getByTestId('whatsapp-send-mode');
    await expect(section.getByRole('radio', { name: 'Automatic' })).toBeDisabled();
    const field = page.locator('input[name="expiryRange"]');
    await field.fill(String(Number(before.expiryRange || 7) + 1));
    const body = await saveSettings(page);
    expect(body).not.toHaveProperty('whatsappSendMode');
    expect(body).not.toHaveProperty('whatsappLowBalance');
  } finally {
    const owner = await ownerAuthHeaders(request, shared);
    await request.put(`${API_URL}/api/settings`, { headers: owner, data: before });
  }
});
