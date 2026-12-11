// Check (c): superadmin edits the Basic plan (features + highlighted); the public plans API and
// the website pricing section reflect it. Original values are restored through the API afterwards.
const { test, expect, request: playwrightRequest } = require('@playwright/test');
const { API_URL, readState, injectSuperadmin } = require('./helpers');

const NEW_FEATURE = 'E2E feature line';

test('editing a plan in superadmin changes the public plans API and website pricing', async ({ page, request }) => {
  test.setTimeout(240_000);
  const { saToken } = readState();
  const auth = { Authorization: `Bearer ${saToken}` };

  const plansRes = await request.get(`${API_URL}/api/superadmin/plans`, { headers: auth });
  expect(plansRes.status()).toBe(200);
  const basicBefore = (await plansRes.json()).find((p) => p.code === 'basic');
  expect(basicBefore, 'basic plan exists').toBeTruthy();
  const original = { features: basicBefore.features, isHighlighted: basicBefore.isHighlighted };

  try {
    await injectSuperadmin(page, saToken);
    await page.goto('/superadmin/plans');
    await expect(page.getByRole('heading', { name: 'Subscription Plans' })).toBeVisible();

    // Basic is the first card; its Edit button opens "Edit Plan: Basic".
    await page.getByRole('button', { name: 'Edit' }).first().click();
    await expect(page.getByRole('heading', { name: 'Edit Plan: Basic' })).toBeVisible();

    await page.locator('form textarea').first().fill(
      ['Unlimited invoices', 'WhatsApp automated reminders', NEW_FEATURE].join('\n'),
    );
    await page.getByRole('checkbox', { name: 'Highlighted' }).check();
    await page.getByRole('button', { name: 'Save Plan' }).click();
    await expect(page.getByRole('heading', { name: 'Edit Plan: Basic' })).toBeHidden();

    // Public API reflects the change.
    const publicRes = await request.get(`${API_URL}/api/public/plans`);
    expect(publicRes.status()).toBe(200);
    const publicBasic = (await publicRes.json()).plans.find((p) => p.code === 'basic');
    expect(publicBasic.features).toContain(NEW_FEATURE);
    expect(publicBasic.isHighlighted).toBe(true);

    // Website pricing section renders plans from the API.
    await page.goto('/#pricing', { waitUntil: 'domcontentloaded', timeout: 90_000 });
    await expect(page.getByText(NEW_FEATURE, { exact: false }).first()).toBeAttached({ timeout: 30_000 });
  } finally {
    // Fresh context: the test-scoped `request` may already be closed if the test timed out.
    const api = await playwrightRequest.newContext({ baseURL: API_URL });
    try {
      const current = (await (await api.get(`${API_URL}/api/superadmin/plans`, { headers: auth })).json())
        .find((p) => p.code === 'basic');
      await api.patch(`${API_URL}/api/superadmin/plans/${current.id}`, {
        headers: auth,
        data: { features: original.features, isHighlighted: original.isHighlighted },
      });
    } finally {
      await api.dispose();
    }
  }
});
