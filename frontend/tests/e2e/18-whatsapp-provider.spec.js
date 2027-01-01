// Release 1a WhatsApp provider flows: superadmin template validation & publishing,
// owner connection with FakeProvider, verification status, test send, old editor, and disconnect.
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

    // Open TEST template (edit draft or start new version if already published).
    const testStatus = (await page.getByTestId('sa-wa-tpl-status-TEST').textContent())?.trim();
    if (testStatus === 'Published') {
      await page.getByTestId('sa-wa-new-version-TEST').click();
    } else {
      await page.getByTestId('sa-wa-edit-TEST').click();
    }
    await expect(page.getByTestId('sa-wa-editor')).toBeVisible();

    // A variable at the end of the text blocks Publish.
    const bodyInput = page.getByTestId('sa-wa-editor-body');
    await bodyInput.fill('Hello {customerName}, welcome to {gymName}');
    await expect(page.getByTestId('sa-wa-editor-errors')).toContainText(
      'cannot end with a variable'
    );
    await expect(page.getByTestId('sa-wa-editor-publish')).toBeDisabled();

    // Fix text so validation passes and publish.
    await bodyInput.fill(
      'Hello {customerName}, this is a test message from {gymName}. No action needed.'
    );
    await expect(page.getByTestId('sa-wa-editor-errors')).toBeHidden();
    await expect(page.getByTestId('sa-wa-editor-preview')).toContainText('Rahul Sharma');
    await expect(page.getByTestId('sa-wa-editor-publish')).toBeEnabled();

    await page.getByTestId('sa-wa-editor-publish').click();
    await expect(page.getByTestId('sa-wa-publish-confirm-modal')).toContainText(
      'Gym owners can then send this template for verification. You cannot edit it after this.'
    );
    await page.getByTestId('sa-wa-publish-confirm').click();
    await expect(page.getByTestId('sa-wa-tpl-status-TEST')).toHaveText('Published');

    // Publish any remaining draft uses so the owner sees all templates.
    for (const use of ['BILL', 'BILL_TEXT', 'PLAN_BEFORE', 'PLAN_EXPIRY', 'PLAN_GRACE']) {
      const status = (await page.getByTestId(`sa-wa-tpl-status-${use}`).textContent())?.trim();
      if (status === 'Draft') {
        await page.getByTestId(`sa-wa-edit-${use}`).click();
        await expect(page.getByTestId('sa-wa-editor-publish')).toBeEnabled();
        await page.getByTestId('sa-wa-editor-publish').click();
        await page.getByTestId('sa-wa-publish-confirm').click();
        await expect(page.getByTestId(`sa-wa-tpl-status-${use}`)).toHaveText('Published');
      }
    }
  });

  test('owner connects, verifies, sends test, uses old editor, and disconnects', async ({
    page,
    request,
  }) => {
    const { saToken } = readState();
    const gymId = await findGymId(request, saToken, owner.gymName);
    const auth = await ownerAuthHeaders(request, owner);
    const oldTplUrl = `${API_URL}/api/whatsapp-templates/${encodeURIComponent('Membership Expiring')}`;
    const origOldRes = await request.get(oldTplUrl, { headers: auth });
    expect(origOldRes.status()).toBe(200);
    const origOldText = (await origOldRes.json()).messageTemplate;

    try {
      await loginOwnerUi(page, owner);
      await page.getByRole('button', { name: 'Settings', exact: true }).click();
      await page.getByRole('button', { name: 'WhatsApp', exact: true }).click();

      await expect(page.getByTestId('wa-connection-card')).toBeVisible();
      await expect(page.getByRole('heading', { name: 'WhatsApp Message Templates' })).toBeVisible();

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

      // Send templates for verification.
      await page.getByTestId('wa-submit-templates-btn').click();
      await expect(page.getByTestId('wa-submit-confirm-modal')).toBeVisible();
      await page.getByTestId('wa-submit-confirm').click();
      await expect(page.getByTestId('wa-tpl-status-TEST')).toHaveText('In review');

      // Real refresh while FakeProvider still holds PENDING stays In review.
      await page.getByTestId('wa-refresh-templates-btn').click();
      await expect(page.getByTestId('wa-tpl-status-TEST')).toHaveText('In review');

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
      await expect(page.getByTestId('wa-tpl-status-TEST')).toHaveText('Verified');
      await page.unroute('**/api/whatsapp/templates/refresh');

      // Send one test message and watch status update.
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

      // Old phone-share editor still works.
      await page.getByRole('button', { name: 'Membership Expiring' }).click();
      const oldTextarea = page.getByPlaceholder('Type your WhatsApp message template here...');
      const editedOld = `E2E old editor ${randomId()}: {customerName} expires on {expiryDate}`;
      await oldTextarea.fill(editedOld);
      await page.getByRole('button', { name: 'Save Template' }).click();
      await expect(page.getByText('Template saved successfully')).toBeVisible();

      // Disconnect returns to the not-connected form.
      await page.getByTestId('wa-disconnect-btn').click();
      await expect(page.getByTestId('wa-disconnect-confirm-modal')).toBeVisible();
      await page.getByTestId('wa-disconnect-confirm').click();
      await expect(page.getByTestId('wa-api-key-input')).toBeVisible();
      expect(await page.content()).not.toContain(FAKE_KEY);
    } finally {
      await request.put(oldTplUrl, {
        headers: auth,
        data: { messageTemplate: origOldText },
      });
    }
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
      await expect(page.getByTestId('wa-tpl-status-TEST')).toHaveText('In review');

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
      await expect(page.getByTestId('wa-tpl-status-TEST')).toHaveText('Verified');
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
