// Release 1a WhatsApp provider flows: superadmin template validation & publishing,
// owner connection with FakeProvider, verification status, test send, template filters and pages, share text, and disconnect.
const { execFileSync } = require('child_process');
const { test, expect } = require('@playwright/test');
const {
  API_URL,
  createOwner,
  ownerAuthHeaders,
  readState,
  injectSuperadmin,
  loginOwnerUi,
  findGymId,
  randomId,
} = require('./helpers');

const DATABASE_URL =
  process.env.E2E_DATABASE_URL || 'postgresql://ez:ez@localhost:5432/eztrack_e2e_sa';
const PSQL = process.env.E2E_PSQL || 'psql';

function runSql(sql) {
  execFileSync(PSQL, [DATABASE_URL, '-v', 'ON_ERROR_STOP=1', '-q', '-c', sql], {
    stdio: 'pipe',
  });
}

const USES = [
  'ADMISSION',
  'RE_ADMISSION',
  'RENEWAL',
  'PROTEIN',
  'PLAN_BEFORE',
  'PLAN_EXPIRY',
  'PLAN_GRACE',
];
const ADMISSION_BODY =
  'Hello {customerName}, this is a test message from {gymName}. No action needed.';

let owner = null;
const FAKE_KEY = `fake_e2e_key_${randomId()}9876`;

test.describe.serial('WhatsApp provider (FakeProvider)', () => {
  test.beforeAll(async ({ request }) => {
    owner = await createOwner(request, 'waprov');
  });

  test('superadmin validates, edits, and publishes templates', async ({ page }) => {
    const { saToken } = readState();
    await injectSuperadmin(page, saToken);
    await page.goto('/superadmin/whatsapp');

    await expect(page.getByTestId('sa-whatsapp-page')).toBeVisible();
    await expect(page.getByTestId('sa-wa-templates-table')).toBeVisible();

    // All seven uses have a row. The retired uses have none.
    await expect(page.locator('[data-testid^="sa-wa-tpl-row-"]')).toHaveCount(USES.length);
    for (const use of ['TEST', 'BILL', 'BILL_TEXT']) {
      await expect(page.getByTestId(`sa-wa-tpl-row-${use}`)).toHaveCount(0);
    }

    // Open ADMISSION template (edit draft or start new version if already published).
    const firstStatus = (
      await page.getByTestId('sa-wa-tpl-status-ADMISSION').textContent()
    )?.trim();
    if (firstStatus === 'Published') {
      await page.getByTestId('sa-wa-new-version-ADMISSION').click();
    } else {
      await page.getByTestId('sa-wa-edit-ADMISSION').click();
    }
    await expect(page.getByTestId('sa-wa-editor')).toBeVisible();
    await expect(page.getByTestId('sa-wa-editor-header-type')).toHaveValue('IMAGE');
    await expect(page.getByTestId('sa-wa-editor-category-note')).toHaveText(
      'WhatsApp can change the category to Marketing. A marketing message costs more.'
    );
    for (const name of ['planType', 'planPeriod', 'date', 'paymentMode', 'branchName']) {
      await expect(page.getByTestId(`sa-wa-var-${name}`)).toBeVisible();
    }

    // A variable at the end of the text blocks Publish.
    const bodyInput = page.getByTestId('sa-wa-editor-body');
    await bodyInput.fill('Hello {customerName}, welcome to {gymName}');
    await expect(page.getByTestId('sa-wa-editor-errors')).toContainText(
      'cannot end with a variable'
    );
    await expect(page.getByTestId('sa-wa-editor-publish')).toBeDisabled();

    // Fix text so validation passes and publish.
    await bodyInput.fill(ADMISSION_BODY);
    await expect(page.getByTestId('sa-wa-editor-errors')).toBeHidden();
    await expect(page.getByTestId('sa-wa-editor-preview')).toContainText('Rahul Sharma');
    await expect(page.getByTestId('sa-wa-editor-publish')).toBeEnabled();

    await page.getByTestId('sa-wa-editor-publish').click();
    await expect(page.getByTestId('sa-wa-publish-confirm-modal')).toContainText(
      'Gym owners can then send this template for verification. You cannot edit it after this.'
    );
    await page.getByTestId('sa-wa-publish-confirm').click();
    await expect(page.getByTestId('sa-wa-tpl-status-ADMISSION')).toHaveText('Published');

    // Publish any remaining draft uses so the owner sees all templates.
    for (const use of USES.slice(1)) {
      const status = (await page.getByTestId(`sa-wa-tpl-status-${use}`).textContent())?.trim();
      if (status === 'Draft') {
        await page.getByTestId(`sa-wa-edit-${use}`).click();
        await expect(page.getByTestId('sa-wa-editor-publish')).toBeEnabled();
        await page.getByTestId('sa-wa-editor-publish').click();
        await page.getByTestId('sa-wa-publish-confirm').click();
      }
      await expect(page.getByTestId(`sa-wa-tpl-status-${use}`)).toHaveText('Published');
    }
  });

  test('owner connects, verifies, sends test, keeps the share text, and disconnects', async ({
    page,
    request,
  }) => {
    const { saToken } = readState();
    const gymId = await findGymId(request, saToken, owner.gymName);
    const auth = await ownerAuthHeaders(request, owner);
    const shareUrl = `${API_URL}/api/whatsapp-templates/Admission`;

    await loginOwnerUi(page, owner);
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'WhatsApp', exact: true }).click();

    await expect(page.getByTestId('wa-connection-card')).toBeVisible();
    await expect(
      page.getByRole('heading', { name: 'Message Templates', exact: true })
    ).toBeVisible();
    await expect(page.getByRole('heading', { name: 'WhatsApp Message Templates' })).toHaveCount(0);

    // Wrong key (starts with bad) shows an error.
    await page.getByTestId('wa-api-key-input').fill('bad_key_1234');
    await page.getByTestId('wa-check-btn').click();
    await expect(page.getByTestId('wa-check-error')).toContainText('Wrong API key');

    // Valid fake key checks balance and numbers, then connects.
    await page.getByTestId('wa-api-key-input').fill(FAKE_KEY);
    await page.getByTestId('wa-check-btn').click();
    await expect(page.getByTestId('wa-check-balance')).toContainText('500.00');
    await expect(page.getByTestId('wa-number-option-pn_fake_1')).toBeVisible();

    await page.getByTestId('wa-connect-btn').click();
    await expect(page.getByTestId('wa-conn-display-name')).toHaveText('Fake Gym');
    await expect(page.getByTestId('wa-conn-number')).toHaveText('+919999999999');
    await expect(page.getByTestId('wa-conn-status')).toHaveText('CONNECTED');
    await expect(page.getByTestId('wa-conn-key-last4')).toContainText(FAKE_KEY.slice(-4));

    // API key is never on the page or in browser storage.
    expect(await page.content()).not.toContain(FAKE_KEY);
    const inStorage = await page.evaluate((key) => {
      const dump = [
        ...Object.values(window.localStorage),
        ...Object.values(window.sessionStorage),
      ].join('\n');
      return dump.includes(key);
    }, FAKE_KEY);
    expect(inStorage).toBe(false);

    // Send templates for verification. The server finishes, but the website gets a timeout.
    const submitUrl = '**/api/whatsapp/templates/submit';
    await page.route(submitUrl, async (route) => {
      const real = await route.fetch();
      expect(real.status()).toBe(200);
      await route.fulfill({ status: 504, contentType: 'application/json', body: '{"detail":"Timeout"}' });
    });
    await page.getByTestId('wa-submit-templates-btn').click();
    await expect(page.getByTestId('wa-submit-confirm-modal')).toBeVisible();
    await page.getByTestId('wa-submit-confirm').click();
    await expect(page.getByText('The server needs more time.')).toBeVisible();
    // The website loads the real status by itself.
    await expect(page.getByTestId('wa-tpl-status-ADMISSION')).toHaveText('Pending', { timeout: 20000 });
    await page.unroute(submitUrl);

    // Real refresh while FakeProvider still holds PENDING stays Pending.
    await page.getByTestId('wa-refresh-templates-btn').click();
    await expect(page.getByTestId('wa-tpl-status-ADMISSION')).toHaveText('Pending');

    // FakeProvider creates templates as PENDING and has no HTTP approval hook,
    // so mark the gym's rows APPROVED in DB and refresh the UI list.
    runSql(
      `UPDATE "WhatsAppApiTemplate" AS t SET status = 'APPROVED' ` +
        `FROM "WhatsAppConnection" AS c ` +
        `WHERE t."connectionId" = c.id AND c."gymId" = '${gymId}';`
    );
    await page.route('**/api/whatsapp/templates/refresh', async (route) => {
      const tplRes = await request.get(`${API_URL}/api/whatsapp/templates`, { headers: auth });
      const templates = await tplRes.json();
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ updated: templates.length, templates }),
      });
    });
    await page.getByTestId('wa-refresh-templates-btn').click();
    await expect(page.getByTestId('wa-tpl-status-ADMISSION')).toHaveText('Approved');
    await page.unroute('**/api/whatsapp/templates/refresh');

    // Send one test message and watch status update. The default is the first approved template.
    await expect(
      page.getByTestId('wa-test-template-select').locator('option:checked')
    ).toHaveText('Admission');
    await page.getByTestId('wa-test-phone').fill('9876543210');
    await page.getByTestId('wa-send-test-btn').click();
    await expect(page.getByTestId('wa-test-confirm-modal')).toContainText('9876543210');
    await expect(page.getByTestId('wa-test-confirm-modal')).toContainText('Rs 0.25');
    await page.getByTestId('wa-test-confirm').click();

    await expect(page.getByTestId('wa-test-status-box')).toBeVisible();
    // Background worker sends via FakeProvider -> ACCEPTED.
    await expect(page.getByTestId('wa-test-status')).toHaveText(/^(QUEUED|ACCEPTED|SENT|DELIVERED)$/);
    await expect(page.getByTestId('wa-test-status')).toHaveText(/^(ACCEPTED|SENT|DELIVERED)$/, {
      timeout: 20_000,
    });

    // Simulate delivery update and verify the 3-second poller picks up DELIVERED.
    runSql(
      `UPDATE "WhatsAppMessage" SET status = 'DELIVERED', "deliveredAt" = NOW() ` +
        `WHERE "gymId" = '${gymId}';`
    );
    await expect(page.getByTestId('wa-test-status')).toHaveText('DELIVERED', {
      timeout: 15_000,
    });
    await expect(page.getByTestId('wa-messages-table')).toContainText('********3210');
    await expect(page.getByTestId('wa-messages-table')).toContainText('DELIVERED');
    await expect(page.getByTestId('wa-messages-table')).toContainText('Admission');

    // The manual phone share uses the published superadmin text. The gym cannot replace it.
    const shareRes = await request.get(shareUrl, { headers: auth });
    expect(shareRes.status()).toBe(200);
    expect((await shareRes.json()).messageTemplate).toBe(ADMISSION_BODY);
    const refused = await request.put(shareUrl, {
      headers: auth,
      data: { messageTemplate: `E2E share text ${randomId()}: {customerName}` },
    });
    expect(refused.status()).toBe(409);

    // Disconnect returns to the not-connected form.
    await page.getByTestId('wa-disconnect-btn').click();
    await expect(page.getByTestId('wa-disconnect-confirm-modal')).toBeVisible();
    await page.getByTestId('wa-disconnect-confirm').click();
    await expect(page.getByTestId('wa-api-key-input')).toBeVisible();
    expect(await page.content()).not.toContain(FAKE_KEY);
  });

  test('superadmin rejects empty rate cost without sending PUT', async ({ page }) => {
    const { saToken } = readState();
    await injectSuperadmin(page, saToken);
    await page.goto('/superadmin/whatsapp');

    await expect(page.getByTestId('sa-wa-rates-table')).toBeVisible();
    let putSent = false;
    await page.route('**/api/superadmin/whatsapp/rates', async (route) => {
      if (route.request().method() === 'PUT') {
        putSent = true;
      }
      await route.continue();
    });

    try {
      const rateInput = page.locator('[data-testid^="sa-wa-rate-"]').first();
      await rateInput.fill('');
      await page.getByTestId('sa-wa-rates-save').click();

      await expect(page.getByTestId('sa-wa-banner')).toContainText('Enter valid non-negative costs.');
      expect(putSent).toBe(false);
    } finally {
      await page.unroute('**/api/superadmin/whatsapp/rates');
    }
  });

  test('failed template list request shows error and not No templates yet', async ({ page }) => {
    await page.route('**/api/whatsapp/templates', async (route) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ detail: 'Templates failed to load.' }),
        });
        return;
      }
      await route.continue();
    });

    try {
      await loginOwnerUi(page, owner);
      await page.getByRole('button', { name: 'Settings', exact: true }).click();
      await page.getByRole('button', { name: 'WhatsApp', exact: true }).click();

      await expect(page.getByTestId('wa-templates-card')).toBeVisible();
      await expect(page.getByTestId('wa-templates-error')).toContainText('Templates failed to load.');
      await expect(page.getByTestId('wa-no-templates')).toBeHidden();
    } finally {
      await page.unroute('**/api/whatsapp/templates');
    }
  });

  test('template list has filters, counts, pages and empty text', async ({ page }) => {
    // The fake provider cannot make mixed statuses, so the list is mocked.
    const makeTemplate = (use, status) => ({
      id: `tpl-${use}`,
      use,
      version: 1,
      cost: 0.25,
      body: `Hello {customerName}, this is ${use} from {gymName}. Thank you.`,
      preview: `Hello Rahul Sharma, this is ${use} from Sample Gym. Thank you.`,
      status,
      rejectReason: status === 'REJECTED' ? 'Bad text' : null,
      newVersionAvailable: false,
    });
    let list = [
      makeTemplate('ADMISSION', 'APPROVED'),
      makeTemplate('RE_ADMISSION', 'APPROVED'),
      makeTemplate('RENEWAL', 'REJECTED'),
      makeTemplate('PROTEIN', 'NOT_SENT'),
      makeTemplate('PLAN_BEFORE', 'NOT_SENT'),
      makeTemplate('PLAN_EXPIRY', 'PAUSED'),
      makeTemplate('PLAN_GRACE', 'DISABLED'),
    ];
    const listUrl = '**/api/whatsapp/templates';
    await page.route(listUrl, async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(list),
      });
    });

    try {
      await loginOwnerUi(page, owner);
      await page.getByRole('button', { name: 'Settings', exact: true }).click();
      await page.getByRole('button', { name: 'WhatsApp', exact: true }).click();

      const cards = page.locator('[data-testid^="wa-tpl-card-"]');
      await expect(page.getByTestId('wa-tpl-filter-all')).toHaveText('All (7)');
      await expect(page.getByTestId('wa-tpl-filter-all')).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByTestId('wa-tpl-filter-approved')).toHaveText('Approved (2)');
      await expect(page.getByTestId('wa-tpl-filter-pending')).toHaveText('Pending (0)');
      await expect(page.getByTestId('wa-tpl-filter-not-approved')).toHaveText('Not approved (5)');

      // The owner sees the template text with labelled blanks, not the sample values.
      await expect(page.getByTestId('wa-tpl-help')).toBeVisible();
      await expect(page.getByTestId('wa-tpl-body-ADMISSION')).toHaveText(
        'Hello Customer name, this is ADMISSION from Gym name. Thank you.'
      );
      await expect(page.getByTestId('wa-templates-card')).not.toContainText('Rahul Sharma');

      await expect(cards).toHaveCount(5);
      await expect(page.getByTestId('wa-tpl-page')).toHaveText('Page 1 of 2');
      await expect(page.getByTestId('wa-tpl-prev')).toBeDisabled();
      await page.getByTestId('wa-tpl-next').click();
      await expect(page.getByTestId('wa-tpl-page')).toHaveText('Page 2 of 2');
      await expect(cards).toHaveCount(2);
      await expect(page.getByTestId('wa-tpl-status-PLAN_GRACE')).toHaveText('Disabled');
      await expect(page.getByTestId('wa-tpl-next')).toBeDisabled();

      // A filter change goes to page 1. One page has no page controls.
      await page.getByTestId('wa-tpl-filter-not-approved').click();
      await expect(cards).toHaveCount(5);
      await expect(page.getByTestId('wa-tpl-page')).toHaveCount(0);
      await expect(page.getByTestId('wa-tpl-reject-reason-RENEWAL')).toContainText('Bad text');

      await page.getByTestId('wa-tpl-filter-pending').click();
      await expect(cards).toHaveCount(0);
      await expect(page.getByTestId('wa-tpl-filter-empty')).toHaveText('No pending templates.');

      await page.getByTestId('wa-tpl-filter-all').click();
      await expect(page.getByTestId('wa-tpl-page')).toHaveText('Page 1 of 2');
    } finally {
      await page.unroute(listUrl);
    }
  });

  test('aborted Send test request shows No answer from the server', async ({ page, request }) => {
    const { saToken } = readState();
    const gymId = await findGymId(request, saToken, owner.gymName);
    const auth = await ownerAuthHeaders(request, owner);

    try {
      await loginOwnerUi(page, owner);
      await page.getByRole('button', { name: 'Settings', exact: true }).click();
      await page.getByRole('button', { name: 'WhatsApp', exact: true }).click();

      await page.getByTestId('wa-api-key-input').fill(FAKE_KEY);
      await page.getByTestId('wa-check-btn').click();
      await expect(page.getByTestId('wa-number-option-pn_fake_1')).toBeVisible();
      await page.getByTestId('wa-connect-btn').click();
      await expect(page.getByTestId('wa-conn-status')).toHaveText('CONNECTED');

      await page.getByTestId('wa-submit-templates-btn').click();
      await page.getByTestId('wa-submit-confirm').click();
      await expect(page.getByTestId('wa-tpl-status-ADMISSION')).toHaveText('Pending');

      runSql(
        `UPDATE "WhatsAppApiTemplate" AS t SET status = 'APPROVED' ` +
          `FROM "WhatsAppConnection" AS c ` +
          `WHERE t."connectionId" = c.id AND c."gymId" = '${gymId}';`
      );
      await page.route('**/api/whatsapp/templates/refresh', async (route) => {
        const tplRes = await request.get(`${API_URL}/api/whatsapp/templates`, { headers: auth });
        const templates = await tplRes.json();
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ updated: templates.length, templates }),
        });
      });
      await page.getByTestId('wa-refresh-templates-btn').click();
      await expect(page.getByTestId('wa-tpl-status-ADMISSION')).toHaveText('Approved');
      await page.unroute('**/api/whatsapp/templates/refresh');

      await page.route('**/api/whatsapp/test', async (route) => {
        await route.abort();
      });
      await page.getByTestId('wa-test-phone').fill('9876543210');
      await page.getByTestId('wa-send-test-btn').click();
      await expect(page.getByTestId('wa-test-confirm-modal')).toBeVisible();
      await page.getByTestId('wa-test-confirm').click();

      await expect(page.getByTestId('wa-test-error')).toContainText(
        'No answer from the server. Check Recent Messages before you send again.'
      );
      // A second send is not possible until the user types the number again.
      await expect(page.getByTestId('wa-send-test-btn')).toBeDisabled();
    } finally {
      await page.unroute('**/api/whatsapp/test').catch(() => {});
      await page.unroute('**/api/whatsapp/templates/refresh').catch(() => {});
      await request.delete(`${API_URL}/api/whatsapp/connection`, { headers: auth }).catch(() => {});
    }
  });

  test('manual share message has the superadmin text and no placeholder', async ({
    page,
    request,
  }) => {
    const { saToken } = readState();
    const saAuth = { Authorization: `Bearer ${saToken}` };
    const saUrl = `${API_URL}/api/superadmin/whatsapp/templates`;
    const auth = await ownerAuthHeaders(request, owner);
    const marker = `E2E share ${randomId()}`;
    const names = [
      'customerName', 'gymName', 'receiptNumber', 'total', 'paidAmount', 'balance', 'expiryDate',
      'daysLeft', 'gymPhone', 'planType', 'planPeriod', 'date', 'paymentMode', 'branchName',
    ];
    const created = await request.post(saUrl, {
      headers: saAuth,
      data: {
        use: 'PROTEIN',
        headerType: 'IMAGE',
        body: `${marker}. ${names.map((n) => `${n} [{${n}}]`).join(', ')}. Thank you.`,
        samples: Object.fromEntries(names.map((n) => [n, 'Sample'])),
      },
    });
    expect(created.status(), await created.text()).toBe(201);
    const published = await request.post(`${saUrl}/${(await created.json()).id}/publish`, {
      headers: saAuth,
    });
    expect(published.status(), await published.text()).toBe(200);

    const productName = `E2E Share Whey ${randomId()}`;
    const product = await request.post(`${API_URL}/api/proteins`, {
      headers: auth,
      data: { Brand: 'E2E', ProductName: productName, Quantity: 5, SellingPrice: 300, MRPPrice: 300, LandingPrice: 200 },
    });
    expect(product.status(), 'create product').toBe(201);

    // Keep the share address. Do not open web.whatsapp.com.
    await page.addInitScript(() => {
      window.open = (address) => {
        window.__eztShareUrl = String(address);
        return null;
      };
    });
    await loginOwnerUi(page, owner);
    await page.getByRole('button', { name: 'Billing', exact: true }).click();
    await page.getByRole('button', { name: /^protein$/i }).click();
    await page.locator('input[name="customerName"]').fill('Share Buyer');
    await page.locator('input[name="customerWhatsapp"]').fill('9876543210');
    await page.getByPlaceholder(/Search by product name/).fill(productName);
    await page.getByText(productName).first().click();
    await page.getByTestId('billing-confirm-btn').click();
    await expect(page.getByRole('heading', { name: 'Bill saved' })).toBeVisible();
    await page.getByTestId('billing-whatsapp-btn').click();
    await page.waitForFunction(() => window.__eztShareUrl);
    const message = new URL(await page.evaluate(() => window.__eztShareUrl)).searchParams.get('text');

    expect(message).toContain(marker);
    expect(message).toContain('customerName [Share Buyer]');
    expect(message).toContain('total [300]');
    expect(message).toContain('balance [0]');
    expect(message).not.toContain('{');

    // The receipt number is the one on the invoice PDF.
    const settings = await (await request.get(`${API_URL}/api/settings`, { headers: auth })).json();
    const list = await (
      await request.get(`${API_URL}/api/invoices?page=1&page_size=30`, { headers: auth })
    ).json();
    const invoice = (list.data || list).find((i) => i.customerName === 'Share Buyer');
    expect(invoice, 'invoice of Share Buyer').toBeTruthy();
    const receipt = `${settings.invoicePrefix ?? ''}${String(invoice.id).slice(0, 8).toUpperCase()}`;
    expect(message).toContain(`receiptNumber [${receipt}]`);
  });

  test('emptied day field keeps stored value after Save', async ({ page, request }) => {
    const auth = await ownerAuthHeaders(request, owner);
    const setRes = await request.put(`${API_URL}/api/settings`, {
      headers: auth,
      data: { expiryRange: 5, postExpiryGraceDays: 7 },
    });
    expect(setRes.status()).toBe(200);

    try {
      await loginOwnerUi(page, owner);
      await page.getByRole('button', { name: 'Settings', exact: true }).click();

      const expiryInput = page.getByTestId('settings-expiry-range');
      const graceInput = page.getByTestId('settings-post-expiry-grace');
      await expect(expiryInput).toHaveValue('5');

      await expiryInput.fill('');
      await graceInput.fill('9');

      const savePromise = page.waitForResponse(
        (res) => res.url().includes('/api/settings') && res.request().method() === 'PUT'
      );
      await page.getByRole('button', { name: 'Save Changes' }).click();
      const saveRes = await savePromise;
      expect(saveRes.status()).toBe(200);

      await expect(page.getByText('All changes saved successfully')).toBeVisible();
      await expect(expiryInput).toHaveValue('5');

      const verifyRes = await request.get(`${API_URL}/api/settings`, { headers: auth });
      expect(verifyRes.status()).toBe(200);
      expect((await verifyRes.json()).expiryRange).toBe(5);
    } finally {
      await request.put(`${API_URL}/api/settings`, {
        headers: auth,
        data: { expiryRange: 7, postExpiryGraceDays: 7 },
      });
    }
  });

  test('failed settings request shows error with retry and no invented values', async ({ page, request }) => {
    const auth = await ownerAuthHeaders(request, owner);
    const storedRes = await request.get(`${API_URL}/api/settings`, { headers: auth });
    expect(storedRes.status()).toBe(200);
    const stored = await storedRes.json();
    const settingsUrl = /\/api\/settings\/?(\?.*)?$/;

    await page.route(settingsUrl, async (route) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ detail: 'Settings failed to load.' }),
        });
        return;
      }
      await route.continue();
    });

    try {
      await loginOwnerUi(page, owner);
      await page.getByRole('button', { name: 'Settings', exact: true }).click();

      const alert = page.getByRole('alert').filter({ hasText: 'Settings failed to load.' });
      await expect(alert).toBeVisible();
      await expect(alert.getByRole('button', { name: 'Try again' })).toBeVisible();
      await expect(page.getByTestId('settings-expiry-range')).toHaveCount(0);
      await expect(page.getByTestId('settings-post-expiry-grace')).toHaveCount(0);
      await expect(page.locator('input[type="number"]')).toHaveCount(0);

      await page.unroute(settingsUrl);
      await alert.getByRole('button', { name: 'Try again' }).click();

      await expect(page.getByTestId('settings-expiry-range')).toHaveValue(String(stored.expiryRange));
      await expect(page.getByTestId('settings-post-expiry-grace')).toHaveValue(
        String(stored.postExpiryGraceDays)
      );
    } finally {
      await page.unroute(settingsUrl).catch(() => {});
    }
  });
});
