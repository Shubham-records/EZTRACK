// Renewal and Re-admission: dates from the API (dd/MM/yyyy), +91 phones, one lookup from the ID
// field, and the re-admission fee. Members and prices are set through the API. The bills go through the UI.
const { test, expect } = require('@playwright/test');
const {
  API_URL,
  readState,
  ownerAuthHeaders,
  loginOwnerUi,
  randomLetters,
  localDate,
} = require('./helpers');

const PLAN = `E2E Renew ${randomLetters(6)}`;
const PERIOD = 'Monthly';
const PRICE = 1000;
const OLD_PAYMENT = 777;

const dmy = (iso) => iso.split('-').reverse().join('/');

// Due date of a Monthly plan: one month after the start date, minus one day.
function monthEnd(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const date = new Date(Date.UTC(y, m, d));
  // The start day does not exist in the next month: use the last day of that month.
  if (date.getUTCDate() !== d) date.setUTCDate(0);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

const addDays = (iso, days) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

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

async function createMember(request, extra) {
  const res = await request.post(`${API_URL}/api/members`, {
    headers: auth,
    data: {
      Name: `Rina ${randomLetters(7)}`,
      Gender: 'Female',
      Age: 30,
      Mobile: '9876500001',
      Whatsapp: '9876500002',
      PlanType: PLAN,
      PlanPeriod: PERIOD,
      DateOfJoining: dmy(localDate(-30)),
      LastPaymentAmount: OLD_PAYMENT,
      ...extra,
    },
  });
  expect(res.status(), `create member: ${await res.text()}`).toBe(201);
  const member = await res.json();
  expect(member.Mobile).toBe('+919876500001');
  return member;
}

async function readMember(request, member) {
  const res = await request.get(`${API_URL}/api/members/client/${member.MembershipReceiptnumber}`, { headers: auth });
  expect(res.status()).toBe(200);
  return res.json();
}

async function openBilling(page, tab) {
  await page.goto('/webapp?page=Billing');
  await page.getByRole('button', { name: tab }).first().click();
}

const idField = (page) => page.getByPlaceholder('Enter Client ID and press Tab or Enter');
const total = (page) => page.locator('input[name="LastPaymentAmount"]');
const paid = (page) => page.locator('input[name="paidAmount"]');

async function lookUp(page, member) {
  await idField(page).fill(String(member.MembershipReceiptnumber));
  await idField(page).press('Enter');
  await expect(page.getByText(`✓ ${member.Name}`)).toBeVisible();
}

/** Leave the ID field again. A wrong second lookup needs a moment to change the form. */
async function blurIdField(page) {
  await idField(page).focus();
  await idField(page).press('Tab');
  await page.waitForTimeout(1500);
}

async function confirm(page, path) {
  await page.locator('#agreeTerms').check();
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url().includes(path) && r.request().method() === 'POST'),
    page.getByTestId('billing-confirm-btn').click(),
  ]);
  expect(response.status(), await response.text()).toBe(200);
  await expect(page.getByRole('heading', { name: 'Bill saved' })).toBeVisible();
  return response.request().postDataJSON();
}

test('renewal reads dd/MM/yyyy due dates, looks up one time and saves a member with +91 phones', async ({ page, request }) => {
  await putSettings(request, { dateFormat: 'DD/MM/YYYY' });
  const late = await createMember(request, { NextDuedate: '25/03/2026' });
  const early = await createMember(request, { NextDuedate: '05/03/2026' });

  await loginOwnerUi(page, readState().shared);
  await openBilling(page, /^renewal$/i);
  const lastExpiry = page.locator('label:text-is("Last Expiry Date") + input');
  // The ID field stays disabled until the prices load.
  await expect(idField(page)).toBeEnabled();

  // Day 12 or less: the day and the month must not change places.
  await lookUp(page, early);
  await expect(lastExpiry).toHaveValue('05/03/2026');

  let lookups = 0;
  page.on('request', (r) => {
    if (r.url().endsWith(`/api/members/client/${late.MembershipReceiptnumber}`) && r.method() === 'GET') lookups += 1;
  });
  await idField(page).fill(String(late.MembershipReceiptnumber));
  await idField(page).press('Enter');
  await idField(page).press('Tab');
  await expect(page.getByText(`✓ ${late.Name}`)).toBeVisible();
  await expect(lastExpiry).toHaveValue('25/03/2026');
  // The bill uses the plan price, not the old payment of the member.
  await expect(total(page)).toHaveValue(String(PRICE));
  await expect(paid(page)).toHaveValue(String(PRICE));
  await blurIdField(page);
  expect(lookups, 'lookups for Enter and blur').toBe(1);

  // A date after today: the new bill is then the latest bill of the member.
  const renewalDate = localDate(1);
  await page.locator('input[name="DateOfRenewal"]').fill(renewalDate);
  await total(page).fill('850');
  await paid(page).fill('500');
  await blurIdField(page);
  await expect(page.locator('input[name="DateOfRenewal"]')).toHaveValue(renewalDate);
  await expect(total(page)).toHaveValue('850');
  await expect(paid(page)).toHaveValue('500');
  expect(lookups, 'lookups after a second blur').toBe(1);

  await confirm(page, '/api/members/renewal');
  const saved = await readMember(request, late);
  expect(saved.NextDuedate).toBe(dmy(monthEnd(renewalDate)));
  expect(saved.Mobile).toBe('+919876500001');
  expect(saved.Whatsapp).toBe('+919876500002');
  expect(Number(saved.LastPaymentAmount)).toBe(850);
});

test('re-admission gives the discount fee and a new due date for each member', async ({ page, request }) => {
  await putSettings(request, { admissionFee: 600, reAdmissionFee: 900, readmissionDiscount: 30, admissionExpiryDays: 365 });
  const first = await createMember(request, { NextDuedate: '25/03/2026' });
  const second = await createMember(request, { NextDuedate: '05/03/2026' });
  const fee = 420; // 600 - 30%
  const due = monthEnd(localDate(0));

  await loginOwnerUi(page, readState().shared);
  await openBilling(page, /re-admission/i);

  await lookUp(page, first);
  await expect(page.getByText('Active: ₹600 − 30%')).toBeVisible();
  await expect(page.locator('input[name="admissionPrice"]')).toHaveValue(String(fee));
  await expect(total(page)).toHaveValue(String(PRICE + fee));
  await expect(paid(page)).toHaveValue(String(PRICE + fee));
  await expect(page.locator('input[name="MembershipExpiryDate"]')).toHaveValue(addDays(due, 365));

  await total(page).fill('1300');
  await paid(page).fill('1000');
  await blurIdField(page);
  await expect(total(page)).toHaveValue('1300');
  await expect(paid(page)).toHaveValue('1000');

  // Member B has the same plan and period as member A.
  await lookUp(page, second);
  await expect(total(page)).toHaveValue(String(PRICE + fee));
  await expect(paid(page)).toHaveValue(String(PRICE + fee));
  await expect(page.locator('input[name="MembershipExpiryDate"]')).toHaveValue(addDays(due, 365));

  const payload = await confirm(page, '/api/members/re-admission');
  expect(payload.NextDuedate).toBe(due);
  expect(payload.Mobile).toBe('9876500001');
  expect(payload.Whatsapp).toBe('9876500002');
  const saved = await readMember(request, second);
  expect(saved.NextDuedate).toBe(dmy(due));
  expect(saved.Mobile).toBe('+919876500001');
  expect(saved.Whatsapp).toBe('+919876500002');
  expect(Number(saved.LastPaymentAmount)).toBe(PRICE + fee);
});

test('a saved re-admission discount of 0% stays 0 and the fee is not below 0', async ({ page, request }) => {
  await putSettings(request, { admissionFee: 600, readmissionDiscount: 0, admissionExpiryDays: 365 });
  const member = await createMember(request, { NextDuedate: '25/03/2026' });

  await loginOwnerUi(page, readState().shared);
  await openBilling(page, /re-admission/i);
  await lookUp(page, member);
  await expect(page.getByText('Active: ₹600 − 0%')).toBeVisible();
  await expect(page.locator('input[name="admissionPrice"]')).toHaveValue('600');
  await expect(total(page)).toHaveValue(String(PRICE + 600));

  // The settings page shows the saved 0, not the default 50.
  await page.goto('/webapp?page=Settings');
  await page.getByRole('button', { name: 'General', exact: true }).click();
  await expect(page.locator('input[name="readmissionDiscount"]')).toHaveValue('0');

  // A discount above 100 is not permitted. A discount of 100 makes the fee 0.
  const tooHigh = await request.put(`${API_URL}/api/settings`, { headers: auth, data: { ...settingsBefore, readmissionDiscount: 150 } });
  expect(tooHigh.status(), 'discount of 150').toBe(422);
  await putSettings(request, { admissionFee: 600, readmissionDiscount: 100, admissionExpiryDays: 365 });
  // The app keeps the settings in the session storage. Remove them to read the new discount.
  await page.evaluate(() => Object.keys(sessionStorage)
    .filter((key) => key.startsWith('ezt_cache_'))
    .forEach((key) => sessionStorage.removeItem(key)));
  await openBilling(page, /re-admission/i);
  await lookUp(page, member);
  await expect(page.locator('input[name="admissionPrice"]')).toHaveValue('0');
  await expect(total(page)).toHaveValue(String(PRICE));
});
