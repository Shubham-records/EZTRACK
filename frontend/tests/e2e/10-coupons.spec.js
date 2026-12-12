// Phase 2: superadmin creates a 100% coupon in the UI; a gym owner whose trial has ended
// (read-only) renews through the Subscription page; read-only lifts and the redemption is listed.
const { test, expect } = require('@playwright/test');
const {
  API_URL,
  createOwner,
  readState,
  injectSuperadmin,
  loginOwnerUi,
  findGymId,
  randomId,
} = require('./helpers');

let owner = null;
const CODE = `E2E${randomId().toUpperCase()}`;

test.describe.serial('coupon checkout lifts read-only', () => {
  test.beforeAll(async ({ request }) => {
    owner = await createOwner(request, 'coupon');
  });

  test('superadmin creates a 100% coupon', async ({ page }) => {
    const { saToken } = readState();
    await injectSuperadmin(page, saToken);
    await page.goto('/superadmin/coupons');
    await expect(page.getByRole('heading', { name: 'Coupons' })).toBeVisible();
    await page.getByTestId('coupon-create-open').click();
    await page.getByTestId('coupon-code').fill(CODE);
    await page.getByTestId('coupon-type').selectOption('percent');
    await page.getByTestId('coupon-value').fill('100');
    await page.getByTestId('coupon-save').click();
    await expect(page.getByTestId('coupons-banner')).toContainText('Coupon created');
    await expect(page.getByTestId(`coupon-row-${CODE}`)).toBeVisible();
  });

  test('owner with an ended trial redeems the coupon and regains write access', async ({ page, request }) => {
    const { saToken } = readState();
    const auth = { Authorization: `Bearer ${saToken}` };
    const gymId = await findGymId(request, saToken, owner.gymName);
    const past = new Date(Date.now() - 2 * 86400_000).toISOString();
    const patch = await request.patch(`${API_URL}/api/superadmin/gyms/${gymId}/subscription`, {
      headers: auth,
      data: { status: 'trial', trialEndsAt: past },
    });
    expect(patch.status()).toBe(200);

    await loginOwnerUi(page, owner);
    await expect(page.getByTestId('access-banner-trial_ended')).toBeVisible();
    await page.getByTestId('access-banner-subscribe').click();
    await expect(page.getByTestId('subscription-page')).toBeVisible();

    await page.getByTestId('coupon-input').fill('NOPE-INVALID');
    await page.getByTestId('coupon-apply').click();
    await expect(page.getByTestId('coupon-error')).toContainText('Invalid coupon');

    await page.getByTestId('coupon-input').fill(CODE);
    await page.getByTestId('coupon-apply').click();
    await expect(page.getByTestId('quote-final')).toContainText('0');
    await page.getByTestId('subscription-activate').click();
    await expect(page.getByText('Plan activated')).toBeVisible();

    await expect(page.getByTestId('subscription-status')).toHaveText('active');
    await expect(page.getByTestId('access-banner-trial_ended')).toBeHidden({ timeout: 30_000 });

    // Superadmin sees the redemption.
    const coupons = await (await request.get(`${API_URL}/api/superadmin/coupons`, { headers: auth })).json();
    const coupon = coupons.find((c) => c.code === CODE);
    expect(coupon.redeemedCount).toBe(1);
    const reds = await (await request.get(`${API_URL}/api/superadmin/coupons/${coupon.id}/redemptions`, { headers: auth })).json();
    expect(reds).toHaveLength(1);
    expect(reds[0].gymName).toBe(owner.gymName);
  });
});
