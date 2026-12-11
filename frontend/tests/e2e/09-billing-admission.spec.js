// Check (i): New Admission with payment -> single Confirm -> "Bill saved" modal (Download / WhatsApp /
// Done) -> Done resets the form -> member detail shows Last Payment Date and Amount.
// The plan price is set through the member-pricing API (setup), everything else goes through the UI.
const fs = require('fs');
const path = require('path');
const { test, expect } = require('@playwright/test');
const {
  API_URL,
  readState,
  ownerAuthHeaders,
  loginOwnerUi,
  randomLetters,
  randomId,
} = require('./helpers');

const PLAN = 'E2E Monthly';
const PERIOD = 'Daily';
const PRICE = 1000;

test('new admission with payment shows the bill modal, downloads the invoice and fills member payment fields', async ({ page, request }, testInfo) => {
  const { shared } = readState();
  const auth = await ownerAuthHeaders(request, shared);

  const pricing = await request.post(`${API_URL}/api/settings/pricing/member-matrix/bulk`, {
    headers: auth,
    data: { matrix: { [PLAN]: { [PERIOD]: PRICE } } },
  });
  expect(pricing.status(), 'set member price').toBe(200);

  const memberName = `Ella ${randomLetters(7)}`;
  await loginOwnerUi(page, shared);
  await page.getByRole('button', { name: 'Billing', exact: true }).click();
  await page.getByRole('button', { name: 'NEW ADMISSION' }).click();

  await page.getByRole('textbox', { name: /Name must contain/ }).fill(memberName);
  await page.locator('select[name="Gender"]').selectOption('Male');
  await page.locator('input[name="Age"]').fill('30');
  await page.locator('input[name="height"]').fill('5.8'); // feet, max 10
  await page.locator('input[name="weight"]').fill('70');
  await page.getByPlaceholder('Enter address...').fill(`${randomId()} E2E Street`);
  await page.getByRole('textbox', { name: /Mobile must be exactly 10/ }).fill('9876543210');
  await page.getByRole('textbox', { name: /WhatsApp must be exactly 10/ }).fill('9876543210');
  await page.locator('select[name="PlanType"]').selectOption(PLAN);
  await page.locator('select[name="PlanPeriod"]').selectOption(PERIOD);
  await expect(page.locator('input[name="LastPaymentAmount"]')).toHaveValue(String(PRICE));
  await expect(page.locator('input[name="paidAmount"]')).toHaveValue(String(PRICE));
  await page.locator('select[name="paymentMode"]').selectOption({ label: 'Cash' });

  // Single Confirm button creates the admission and payment.
  await expect(page.getByTestId('billing-confirm-btn')).toHaveCount(1);
  await page.getByTestId('billing-confirm-btn').click();
  await expect(page.getByRole('heading', { name: 'Bill saved' })).toBeVisible();
  await expect(page.getByTestId('billing-download-btn')).toBeVisible();
  await expect(page.getByTestId('billing-whatsapp-btn')).toBeVisible();
  await expect(page.getByTestId('billing-done-btn')).toBeVisible();

  // Download produces an invoice PDF.
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('billing-download-btn').click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/^Invoice_.*\.pdf$/);
  const savedPath = testInfo.outputPath(download.suggestedFilename());
  await download.saveAs(savedPath);
  expect(fs.statSync(savedPath).size).toBeGreaterThan(1000);
  expect(fs.readFileSync(path.resolve(savedPath)).subarray(0, 4).toString()).toBe('%PDF');

  // Done closes the modal and resets the form.
  await page.getByTestId('billing-done-btn').click();
  await expect(page.getByTestId('billing-done-btn')).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: /Name must contain/ })).toHaveValue('');
  await expect(page.locator('select[name="PlanType"]')).toHaveValue('');

  // Regression: the Members list UI must show the newly admitted member (not "Showing 0 to 0 of 0").
  await page.getByRole('button', { name: 'Members', exact: true }).first().click();
  await expect(page.getByText(memberName).first()).toBeVisible();
  await expect(page.getByText(/Showing 0 to 0 of 0/)).toHaveCount(0);

  // Member record carries the payment.
  const search = await request.get(`${API_URL}/api/members?page=1&page_size=30`, { headers: auth });
  expect(search.status()).toBe(200);
  const member = (await search.json()).data.find((m) => m.Name === memberName);
  expect(member, 'admitted member listed by API').toBeTruthy();
  expect(Number(member.LastPaymentAmount)).toBe(PRICE);
  expect(member.LastPaymentDate).toMatch(/^\d{2}\/\d{2}\/\d{4}$/);
});
