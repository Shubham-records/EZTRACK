// Settings > GST & Tax: set the GST percent of each bill type, save, reload, and check the values.
// A bill made with GST on shows the GST that is included in the price.
const fs = require('fs');
const { test, expect } = require('@playwright/test');
const { API_URL, readState, ownerAuthHeaders, loginOwnerUi, randomLetters } = require('./helpers');

// [setting key, input label, test value]
const PERCENTS = [
  ['admissionGSTPercent', 'Admission GST %', 5],
  ['reAdmissionGSTPercent', 'Re-Admission GST %', 12],
  ['renewalGSTPercent', 'Renewal GST %', 2.5],
  ['proteinGSTPercent', 'Protein GST %', 28],
];
const KEYS = ['enableGST', 'showGSTBreakup', ...PERCENTS.map(([key]) => key)];
const pick = (settings) => Object.fromEntries(KEYS.map((key) => [key, settings[key]]));

// The label "Admission GST %" is also part of "Re-Admission GST %". Use an exact match.
const percentInput = (page, label) => page.getByLabel(label, { exact: true });

test('GST settings save a percent for each bill type', async ({ page, request }) => {
  const { shared } = readState();
  const auth = await ownerAuthHeaders(request, shared);
  const settingsUrl = `${API_URL}/api/settings`;

  const origRes = await request.get(settingsUrl, { headers: auth });
  expect(origRes.ok(), 'read original settings').toBeTruthy();
  const original = await origRes.json();

  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('dialog', (dialog) => dialog.accept());

  try {
    // Start from other values, so that the Save Changes button shows.
    const prepRes = await request.put(settingsUrl, {
      headers: auth,
      data: { enableGST: false, ...Object.fromEntries(PERCENTS.map(([key]) => [key, 0])) },
    });
    expect(prepRes.ok(), 'prepare initial GST state').toBeTruthy();

    await loginOwnerUi(page, shared);
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'GST & Tax', exact: true }).click();

    const gstToggle = page.getByLabel('Enable GST Calculation');
    await expect(gstToggle).toBeVisible();
    if (!(await gstToggle.isChecked())) {
      await gstToggle.check();
    }

    for (const [, label, value] of PERCENTS) {
      await percentInput(page, label).fill(String(value));
      await expect(percentInput(page, label)).toHaveValue(String(value));
    }

    const [saved] = await Promise.all([
      page.waitForResponse((r) => (r.url().startsWith(settingsUrl) || r.url().endsWith('/api/settings')) && r.request().method() === 'PUT'),
      page.getByRole('button', { name: 'Save Changes', exact: true }).click(),
    ]);
    expect(saved.status()).toBe(200);

    const storedRes = await request.get(settingsUrl, { headers: auth });
    expect(storedRes.ok(), 'read saved settings').toBeTruthy();
    const stored = await storedRes.json();
    expect(stored.enableGST).toBe(true);
    for (const [key, , value] of PERCENTS) expect(stored[key], key).toBe(value);

    await page.reload();
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'GST & Tax', exact: true }).click();
    for (const [, label, value] of PERCENTS) {
      await expect(percentInput(page, label)).toHaveValue(String(value));
    }
    expect(pageErrors).toEqual([]);
  } finally {
    const restoreRes = await request.put(settingsUrl, { headers: auth, data: pick(original) });
    expect(restoreRes.ok(), 'restore GST settings').toBeTruthy();
  }
});

test('a bill made with GST on shows the included GST', async ({ page, request }, testInfo) => {
  const { shared } = readState();
  const auth = await ownerAuthHeaders(request, shared);
  const settingsUrl = `${API_URL}/api/settings`;
  const original = await (await request.get(settingsUrl, { headers: auth })).json();
  const memberName = `Gst ${randomLetters(7)}`;

  try {
    const on = await request.put(settingsUrl, {
      headers: auth,
      data: { enableGST: true, showGSTBreakup: true, admissionGSTPercent: 18 },
    });
    expect(on.ok(), 'turn on GST').toBeTruthy();

    const created = await request.post(`${API_URL}/api/members`, {
      headers: auth,
      data: {
        Name: memberName, Mobile: '9876543210', Whatsapp: '9876543210', Gender: 'Male', Age: 30,
        Address: 'E2E Street', PlanType: 'Strength', PlanPeriod: 'Monthly', Billtype: 'Admission',
        DateOfJoining: '2026-12-28', NextDuedate: '2027-01-28', LastPaymentDate: '2026-12-28',
        LastPaymentAmount: 1000, paidAmount: 1000, paymentMode: 'CASH', agreeTerms: true,
      },
    });
    expect(created.ok(), 'create member').toBeTruthy();
    expect((await created.json()).latestInvoiceGstPercent).toBe(18);

    await loginOwnerUi(page, shared);
    await page.getByRole('button', { name: 'Finance', exact: true }).first().click();
    await page.getByRole('button', { name: 'Invoices', exact: true }).first().click();
    await page.getByRole('row').filter({ hasText: memberName }).first().click();
    await expect(page.getByTestId('invoice-detail-gst')).toContainText('Includes GST (18%)');
    await expect(page.getByText('Personal Information')).toBeVisible();
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Bill', exact: true }).click(),
    ]);
    const pdfPath = testInfo.outputPath('invoice.pdf');
    await download.saveAs(pdfPath);
    // jsPDF writes page text uncompressed. It puts a backslash before each bracket.
    const pdf = fs.readFileSync(pdfPath, 'latin1');
    expect(pdf).toContain('Includes GST \\(18%\\): Rs 152.54');
  } finally {
    const restoreRes = await request.put(settingsUrl, { headers: auth, data: pick(original) });
    expect(restoreRes.ok(), 'restore GST settings').toBeTruthy();
  }
});
