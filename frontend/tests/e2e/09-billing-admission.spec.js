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

async function findInvoice(request, auth, customerName, match = () => true) {
  const res = await request.get(`${API_URL}/api/invoices?page=1&page_size=30`, { headers: auth });
  expect(res.status()).toBe(200);
  const body = await res.json();
  const invoice = (body.data || body).find((i) => i.customerName === customerName && match(i));
  expect(invoice, `invoice of ${customerName}`).toBeTruthy();
  return invoice;
}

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

  // A discount is not a due. Use the same login.
  const discountName = `Dina ${randomLetters(7)}`;
  await page.getByRole('button', { name: 'Billing', exact: true }).click();
  await page.getByRole('button', { name: 'NEW ADMISSION' }).click();
  await page.getByRole('textbox', { name: /Name must contain/ }).fill(discountName);
  await page.locator('select[name="Gender"]').selectOption('Male');
  await page.locator('input[name="Age"]').fill('28');
  await page.locator('input[name="height"]').fill('5.6');
  await page.locator('input[name="weight"]').fill('68');
  await page.getByPlaceholder('Enter address...').fill(`${randomId()} E2E Street`);
  await page.getByRole('textbox', { name: /Mobile must be exactly 10/ }).fill('9876500011');
  await page.getByRole('textbox', { name: /WhatsApp must be exactly 10/ }).fill('9876500011');
  await page.locator('select[name="PlanType"]').selectOption(PLAN);
  await page.locator('select[name="PlanPeriod"]').selectOption(PERIOD);
  // A typed Paid amount stays when the discount changes the total.
  await page.locator('input[name="paidAmount"]').fill('500');
  await page.getByTestId('billing-discount').fill('100');
  await expect(page.locator('input[name="paidAmount"]')).toHaveValue('500');
  await expect(page.getByTestId('billing-due')).toHaveText('₹400');
  // Paid 0 gives a full due. An empty field gives no due and blocks the save.
  await page.locator('input[name="paidAmount"]').fill('0');
  await expect(page.getByTestId('billing-due')).toHaveText('₹900');
  await page.locator('input[name="paidAmount"]').fill('');
  await expect(page.getByTestId('billing-due')).toHaveText('—');
  await expect(page.getByTestId('billing-paid-error')).toContainText('Enter the paid amount');
  // An empty Paid field follows the total again.
  await page.getByTestId('billing-discount').fill('0');
  await page.getByTestId('billing-discount').fill('100');
  await expect(page.locator('input[name="LastPaymentAmount"]')).toHaveValue(String(PRICE - 100));
  await expect(page.locator('input[name="paidAmount"]')).toHaveValue(String(PRICE - 100));
  await expect(page.getByTestId('billing-due')).toHaveText('₹0');
  // The duplicate window can show, because the first member is similar.
  await page.getByTestId('billing-confirm-btn').click();
  const goOn = page.getByRole('button', { name: 'Continue Anyway' });
  const saved = page.getByRole('heading', { name: 'Bill saved' });
  await expect(goOn.or(saved).first()).toBeVisible();
  if (await goOn.isVisible()) await goOn.click();
  await expect(saved).toBeVisible();
  await page.getByTestId('billing-done-btn').click();

  const discounted = await findInvoice(request, auth, discountName);
  expect(Number(discounted.total)).toBe(PRICE - 100);
  expect(Number(discounted.discount)).toBe(100);
  expect(Number(discounted.paidAmount)).toBe(PRICE - 100);
  expect(discounted.status).toBe('PAID');

  // An additional amount on a protein bill is one more line.
  const productName = `E2E Whey ${randomLetters(5)}`;
  const product = await request.post(`${API_URL}/api/proteins`, {
    headers: auth,
    data: { Brand: 'E2E', ProductName: productName, Quantity: 5, SellingPrice: 300, MRPPrice: 300, LandingPrice: 200 },
  });
  expect(product.status(), 'create product').toBe(201);
  // Reload, so that the form reads the new product.
  await page.reload();
  await page.getByRole('button', { name: 'Billing', exact: true }).click();
  await page.getByRole('button', { name: /^protein$/i }).click();
  const buyer = `Pia ${randomLetters(7)}`;
  await page.locator('input[name="customerName"]').fill(buyer);
  await page.getByPlaceholder(/Search by product name/).fill(productName);
  await page.getByText(productName).first().click();
  await page.getByTestId('protein-additional-amount').fill('50');
  await page.getByTestId('billing-confirm-btn').click();
  await expect(saved).toBeVisible();

  const proteinBill = await findInvoice(request, auth, buyer);
  expect(Number(proteinBill.total)).toBe(350);
  expect(proteinBill.items.map((i) => i.description)).toContain('Additional amount');
  await page.getByTestId('billing-done-btn').click();

  // Renewal with personal training and a discount.
  const ptPricing = await request.post(`${API_URL}/api/settings/pricing/pt-matrix/bulk`, {
    headers: auth,
    data: { matrix: { 'E2E PT': { [PERIOD]: 500 } } },
  });
  expect(ptPricing.status(), 'set PT price').toBe(200);
  const settings = await (await request.get(`${API_URL}/api/settings`, { headers: auth })).json();
  const enablePt = await request.put(`${API_URL}/api/settings`, {
    headers: auth,
    data: { ...settings, enablePersonalTraining: true, admissionFee: 600, reAdmissionFee: 800, readmissionDiscount: 30 },
  });
  expect(enablePt.status(), 'enable personal training').toBe(200);
  try {
    await page.reload();
    await page.getByRole('button', { name: 'Billing', exact: true }).click();
    await page.getByRole('button', { name: /^renewal$/i }).click();
    const clientId = page.getByPlaceholder('Enter Client ID and press Tab or Enter');
    const lastExpiry = page.locator('label:text-is("Last Expiry Date") + input');
    // The API sends dd/MM/yyyy. A day of 12 or less must not change places with the month.
    const lookupUrl = `**/api/members/client/${member.MembershipReceiptnumber}`;
    await page.route(lookupUrl, async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...(await response.json()), NextDuedate: '05/03/2027' } });
    });
    await clientId.fill(String(member.MembershipReceiptnumber));
    await clientId.press('Enter');
    await expect(lastExpiry).toHaveValue('05/03/2027');
    await page.unroute(lookupUrl);
    // Start again with the real data.
    await page.reload();
    await page.getByRole('button', { name: 'Billing', exact: true }).click();
    await page.getByRole('button', { name: /^renewal$/i }).click();
    let lookups = 0;
    page.on('request', (r) => { if (r.url().includes('/api/members/client/')) lookups += 1; });
    await clientId.fill(String(member.MembershipReceiptnumber));
    await clientId.press('Enter');
    await expect(page.getByText('Client found').first()).toBeVisible();
    await expect(lastExpiry).toHaveValue(member.NextDuedate);
    await page.locator('input[name="DateOfRenewal"]').fill(new Date().toISOString().slice(0, 10));
    await page.locator('select[name="PlanType"]').selectOption(PLAN);
    await page.locator('select[name="PlanPeriod"]').selectOption(PERIOD);
    await page.locator('select').filter({ has: page.locator('option', { hasText: 'E2E PT' }) }).selectOption('E2E PT');
    await expect(page.locator('input[name="LastPaymentAmount"]')).toHaveValue(String(PRICE + 500));
    await page.getByTestId('billing-discount').fill('200');
    await expect(page.locator('input[name="LastPaymentAmount"]')).toHaveValue(String(PRICE + 300));
    // To leave the ID field must not read the member again and clear the form.
    expect(lookups).toBe(1);
    await expect(page.locator('input[name="DateOfRenewal"]')).not.toHaveValue('');
    await page.locator('#agreeTerms').check();
    await page.getByTestId('billing-confirm-btn').click();
    await expect(saved).toBeVisible();

    const renewal = await findInvoice(request, auth, memberName, (i) => Number(i.discount) === 200);
    expect(Number(renewal.total)).toBe(PRICE + 300);
    expect(renewal.items.some((i) => i.description.startsWith('Personal Training'))).toBeTruthy();
    await page.getByTestId('billing-done-btn').click();

    // Re-admission: the member joined today, so the fee is the admission fee less 30%.
    await page.getByRole('button', { name: /^re-admission$/i }).click();
    await clientId.fill(String(member.MembershipReceiptnumber));
    await clientId.press('Enter');
    await expect(page.locator('input[name="admissionPrice"]')).toHaveValue('420');
    await expect(page.getByText('Active: ₹600 − 30%')).toBeVisible();
    // The stored phone number (+91...) must not stop the save.
    await page.locator('#agreeTerms').check();
    await page.getByTestId('billing-confirm-btn').click();
    await expect(saved).toBeVisible();
    const after = await (await request.get(`${API_URL}/api/members/client/${member.MembershipReceiptnumber}`, { headers: auth })).json();
    expect(after.Mobile).toBe(member.Mobile);
    expect(after.Whatsapp).toBe(member.Whatsapp);
  } finally {
    await request.put(`${API_URL}/api/settings`, { headers: auth, data: settings });
  }
});
