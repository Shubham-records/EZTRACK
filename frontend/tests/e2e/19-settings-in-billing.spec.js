// The billing pages use the saved gym settings. They do not use their own default numbers.
const { test, expect } = require('@playwright/test');
const {
  API_URL,
  readState,
  ownerAuthHeaders,
  loginOwnerUi,
  randomLetters,
  localDate,
} = require('./helpers');

const PLAN = `E2E Settings ${randomLetters(6)}`;
const PERIOD = 'Monthly';
const PRICE = 1000;
// GET /api/settings only. The pricing URLs have a longer path.
const SETTINGS_URL = /\/api\/settings\/?$/;

const dmy = (iso) => iso.split('-').reverse().join('/');

let auth;
let settingsBefore;

test.beforeAll(async ({ request }) => {
  auth = await ownerAuthHeaders(request, readState().shared);
  settingsBefore = await (await request.get(`${API_URL}/api/settings`, { headers: auth })).json();
  const pricing = await request.post(`${API_URL}/api/settings/pricing/member-matrix/bulk`, {
    headers: auth,
    data: { matrix: { [PLAN]: { [PERIOD]: PRICE } } },
  });
  expect(pricing.status(), 'set member price').toBe(200);
});

test.afterAll(async ({ request }) => {
  auth = await ownerAuthHeaders(request, readState().shared);
  const settings = await request.put(`${API_URL}/api/settings`, { headers: auth, data: settingsBefore });
  expect(settings.status(), 'restore settings').toBe(200);
  const plan = await request.delete(`${API_URL}/api/settings/pricing/member-matrix/${encodeURIComponent(PLAN)}`, { headers: auth });
  expect(plan.status(), 'remove the test plan').toBe(200);
});

async function putSettings(request, changes) {
  const res = await request.put(`${API_URL}/api/settings`, { headers: auth, data: { ...settingsBefore, ...changes } });
  expect(res.status(), 'set settings').toBe(200);
}

// A member who joined 30 days ago: the admission is still active.
async function createMember(request) {
  const res = await request.post(`${API_URL}/api/members`, {
    headers: auth,
    data: {
      Name: `Sana ${randomLetters(7)}`,
      Gender: 'Female',
      Age: 30,
      Mobile: '9876500003',
      Whatsapp: '9876500003',
      PlanType: PLAN,
      PlanPeriod: PERIOD,
      DateOfJoining: dmy(localDate(-30)),
      LastPaymentAmount: PRICE,
    },
  });
  expect(res.status(), `create member: ${await res.text()}`).toBe(201);
  return res.json();
}

async function lookUpForReAdmission(page, member) {
  await page.goto('/webapp?page=Billing');
  await page.getByRole('button', { name: /^re-admission$/i }).first().click();
  const idField = page.getByPlaceholder('Enter Client ID and press Tab or Enter');
  await idField.fill(String(member.MembershipReceiptnumber));
  await idField.press('Enter');
  await expect(page.getByText(`✓ ${member.Name}`)).toBeVisible();
}

const fee = (page) => page.locator('input[name="admissionPrice"]');
const total = (page) => page.locator('input[name="LastPaymentAmount"]');

test('Settings rejects 0 in a field that needs 1 or more and sends nothing', async ({ page }) => {
  let puts = 0;
  page.on('request', (r) => { if (r.method() === 'PUT' && SETTINGS_URL.test(r.url())) puts += 1; });
  await loginOwnerUi(page, readState().shared);
  await page.goto('/webapp?page=Settings');
  await page.getByRole('button', { name: 'General', exact: true }).click();

  const range = page.getByTestId('settings-expiry-range');
  await expect(range).toHaveValue(/\d+/);
  await range.fill('0');
  await page.getByRole('button', { name: 'Save Changes', exact: true }).click();
  await expect(page.getByText('Plan Expiry Alert must be 1 or more.')).toBeVisible();
  await page.waitForTimeout(1000);
  expect(puts, 'settings PUT requests').toBe(0);
});

test('re-admission uses the saved fee and discount, and a discount of 0 gives no discount', async ({ page, request }) => {
  await putSettings(request, { admissionFee: 1000, reAdmissionFee: 900, readmissionDiscount: 20, admissionExpiryDays: 365 });
  const member = await createMember(request);

  await loginOwnerUi(page, readState().shared);
  await lookUpForReAdmission(page, member);
  await expect(page.getByText('Active: ₹1000 − 20%')).toBeVisible();
  await expect(fee(page)).toHaveValue('800'); // not 500: the discount is not 50%
  await expect(total(page)).toHaveValue(String(PRICE + 800));

  await putSettings(request, { admissionFee: 1000, reAdmissionFee: 900, readmissionDiscount: 0, admissionExpiryDays: 365 });
  // The API changed the settings. Remove the copy that the app keeps.
  await page.evaluate(() => Object.keys(sessionStorage)
    .filter((key) => key.startsWith('ezt_cache_'))
    .forEach((key) => sessionStorage.removeItem(key)));
  await lookUpForReAdmission(page, member);
  await expect(page.getByText('Active: ₹1000 − 0%')).toBeVisible();
  await expect(fee(page)).toHaveValue('1000');
  await expect(total(page)).toHaveValue(String(PRICE + 1000));
});

test('a failed settings load blocks the bill and Try again restores it', async ({ page, request }) => {
  await putSettings(request, { admissionFee: 650 });
  // Set the route before the login: a good answer must not go into the browser copy.
  await page.route(SETTINGS_URL, (route) => route.abort());
  await loginOwnerUi(page, readState().shared);
  await page.goto('/webapp?page=Billing');
  await page.getByRole('button', { name: 'NEW ADMISSION' }).click();

  const error = page.getByTestId('settings-load-error');
  await expect(error).toBeVisible();
  await expect(page.getByTestId('billing-confirm-btn')).toBeDisabled();
  const address = page.locator('textarea[name="Address"]');
  await address.fill('12 Test Road');

  await page.unroute(SETTINGS_URL);
  await error.getByRole('button', { name: 'Try again' }).click();
  await expect(error).toHaveCount(0);
  await expect(page.getByTestId('billing-confirm-btn')).toBeEnabled();
  await expect(fee(page)).toHaveValue('650');
  await expect(address).toHaveValue('12 Test Road');
});

test('a fee change in Settings shows on the admission page with no new login', async ({ page, request }) => {
  await putSettings(request, { admissionFee: 600 });
  await loginOwnerUi(page, readState().shared);

  const openAdmission = async () => {
    await page.getByRole('button', { name: 'Billing', exact: true }).click();
    await page.getByRole('button', { name: 'NEW ADMISSION' }).click();
  };
  await openAdmission();
  await expect(fee(page)).toHaveValue('600');

  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'General', exact: true }).click();
  const admissionFee = page.locator('input[name="admissionFee"]');
  await expect(admissionFee).toHaveValue('600');
  await admissionFee.fill('750');
  const [saved] = await Promise.all([
    page.waitForResponse((r) => SETTINGS_URL.test(r.url()) && r.request().method() === 'PUT'),
    page.getByRole('button', { name: 'Save Changes', exact: true }).click(),
  ]);
  expect(saved.status()).toBe(200);

  await openAdmission();
  await expect(fee(page)).toHaveValue('750');
});
