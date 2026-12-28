// Settings > Branch Details: signatory name and signature image are saved, then used in the invoice PDF.
// The invoice PDF must show who created the bill (createdBy from the API).
const fs = require('fs');
const { test, expect } = require('@playwright/test');
const { API_URL, readState, ownerAuthHeaders, loginOwnerUi, randomLetters } = require('./helpers');

test('signature settings are saved and the invoice PDF shows the creator and the signatory', async ({ page, request }, testInfo) => {
  const { shared } = readState();
  const auth = await ownerAuthHeaders(request, shared);
  const branchUrl = `${API_URL}/api/branch-details`;
  const signatory = `Signer ${randomLetters(6)}`;
  const memberName = `Sign ${randomLetters(7)}`;

  try {
    await loginOwnerUi(page, shared);

    // Make a wide test image. The app must reduce it to 480 px or less.
    const pngBase64 = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 960;
      canvas.height = 300;
      const ctx = canvas.getContext('2d');
      ctx.lineWidth = 10;
      ctx.moveTo(40, 200);
      ctx.lineTo(400, 60);
      ctx.lineTo(900, 220);
      ctx.stroke();
      return canvas.toDataURL('image/png').split(',')[1];
    });

    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'Branch Details', exact: true }).click();
    await page.getByRole('button', { name: 'Edit Details' }).first().click();
    await page.getByLabel('Authorized Signatory Name').fill(signatory);
    const upload = page.getByLabel('Signature Image Upload');
    const preview = page.getByLabel('Signature Image Preview');
    const file = { name: 'signature.png', mimeType: 'image/png', buffer: Buffer.from(pngBase64, 'base64') };

    await upload.setInputFiles(file);
    await expect(preview).toBeVisible();
    await page.getByLabel('Remove Signature Image').click();
    await expect(preview).toHaveCount(0);

    await upload.setInputFiles(file);
    await expect(preview).toBeVisible();
    expect(await preview.evaluate((img) => img.naturalWidth)).toBe(480);

    const [saved] = await Promise.all([
      page.waitForResponse((r) => r.url().startsWith(branchUrl) && r.request().method() === 'PUT'),
      page.getByRole('button', { name: 'Save Branch Details' }).click(),
    ]);
    expect(saved.status()).toBe(200);

    const stored = await (await request.get(branchUrl, { headers: auth })).json();
    expect(stored.authorizedSignatory).toBe(signatory);
    expect(stored.signatureImage).toMatch(/^data:image\/png;base64,/);

    // Make a bill through the API, then download its PDF from the Invoices page.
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
    expect((await created.json()).latestInvoiceCreatedBy).toBe(shared.username);

    await page.reload();
    await page.getByRole('button', { name: 'Finance', exact: true }).first().click();
    await page.getByRole('button', { name: 'Invoices', exact: true }).first().click();
    await page.getByRole('row').filter({ hasText: memberName }).first().click();
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Bill', exact: true }).click(),
    ]);
    const pdfPath = testInfo.outputPath('invoice.pdf');
    await download.saveAs(pdfPath);
    // jsPDF writes page text uncompressed, so the text is readable in the file.
    const pdf = fs.readFileSync(pdfPath, 'latin1');
    expect(pdf).toContain(`Bill created by: ${shared.username}`);
    expect(pdf).toContain(signatory);
    expect(pdf).toContain('Authorized Signatory');
  } finally {
    await request.put(branchUrl, { headers: auth, data: { authorizedSignatory: null, signatureImage: null } });
  }
});
