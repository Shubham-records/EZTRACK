// WhatsApp share of a bill: image + text, never a PDF.
// window.open, navigator.share and the clipboard are stubs. The spec does not open web.whatsapp.com.
const fs = require('fs');
const { test, expect } = require('@playwright/test');
const { API_URL, readState, ownerAuthHeaders, loginOwnerUi, randomLetters } = require('./helpers');

const PHONE_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36';

async function stubBrowser(page, { phone = false, imageFails = false } = {}) {
  await page.addInitScript(({ phone, imageFails }) => {
    window.__opened = [];
    window.__copies = [];
    window.__shares = [];
    window.open = (address) => {
      window.__opened.push({ address: String(address), copiesBefore: window.__copies.length });
      return {};
    };
    window.ClipboardItem = class {
      constructor(items) { this.items = items; }
    };
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        write: async ([item]) => {
          const inClick = navigator.userActivation.isActive;
          const blob = await item.items['image/png'];
          window.__copies.push({ types: Object.keys(item.items), blob, inClick });
        },
      },
    });
    if (phone) {
      navigator.canShare = () => true;
      navigator.share = async (data) => { window.__shares.push(data); };
    }
    const toBlob = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function stubToBlob(done, type) {
      if (imageFails) done(null);
      // A slow image: the test releases it.
      else if (window.__holdImage) window.__release = () => toBlob.call(this, done, type);
      else toBlob.call(this, done, type);
    };
    // A hung image step: a PDF worker that gives no answer.
    const RealWorker = window.Worker;
    window.Worker = function StubWorker(url, options) {
      if (!window.__hangWorker || !String(url).includes('pdf.worker')) return new RealWorker(url, options);
      window.__hungWorkers = (window.__hungWorkers || 0) + 1;
      return {
        addEventListener() {},
        removeEventListener() {},
        postMessage() {},
        terminate() { window.__terminated = true; },
      };
    };
  }, { phone, imageFails });
}

// Make a bill through the API and open it on the Invoices page.
async function openNewInvoice(page, request) {
  const { shared } = readState();
  const auth = await ownerAuthHeaders(request, shared);
  const memberName = `Image ${randomLetters(7)}`;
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
  await loginOwnerUi(page, shared);
  await page.getByRole('button', { name: 'Finance', exact: true }).first().click();
  await page.getByRole('button', { name: 'Invoices', exact: true }).first().click();
  await page.getByRole('row').filter({ hasText: memberName }).first().click();
  // The modal grows when the member record arrives, and the buttons move. Wait for it,
  // or a click can miss its button.
  await expect(page.getByText('Personal Information')).toBeVisible();
}

// Read a blob from the page, check that it is a PNG of the bill and save it.
async function checkPng(page, testInfo, getBlob) {
  const handle = await page.evaluateHandle(getBlob);
  const png = await handle.evaluate(async (blob) => ({
    type: blob.type,
    data: await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(',')[1]);
      reader.readAsDataURL(blob);
    }),
  }));
  expect(png.type).toBe('image/png');
  const bytes = Buffer.from(png.data, 'base64');
  expect(bytes.subarray(1, 4).toString()).toBe('PNG');
  expect(bytes.readUInt32BE(16), 'image width').toBe(1600);
  expect(bytes.length).toBeGreaterThan(20_000);
  fs.writeFileSync(testInfo.outputPath('bill.png'), bytes);
  if (process.env.E2E_BILL_PNG) fs.writeFileSync(process.env.E2E_BILL_PNG, bytes);
}

test('computer: the bill image is copied, then WhatsApp Web opens with the text', async ({ page, request }, testInfo) => {
  const downloads = [];
  page.on('download', (d) => downloads.push(d.suggestedFilename()));
  await stubBrowser(page);
  await openNewInvoice(page, request);
  await page.getByTestId('invoice-whatsapp-btn').click();

  await expect(page.getByTestId('wa-share-notice')).toHaveText(
    'The bill image is copied. Press Ctrl+V in the chat to add it.'
  );
  const result = await page.evaluate(() => ({
    opened: window.__opened,
    copies: window.__copies.map((c) => ({ types: c.types, inClick: c.inClick })),
  }));
  expect(result.copies).toEqual([{ types: ['image/png'], inClick: true }]);
  expect(result.opened).toHaveLength(1);
  expect(result.opened[0].copiesBefore, 'the copy is complete before the tab opens').toBe(1);
  expect(result.opened[0].address).toMatch(/^https:\/\/web\.whatsapp\.com\/send\?phone=919876543210&text=.+/);
  expect(downloads).toEqual([]);
  await checkPng(page, testInfo, () => window.__copies[0].blob);
});

test.describe('phone browser', () => {
  test.use({ userAgent: PHONE_UA });

  test('shares a PNG file and the text', async ({ page, request }, testInfo) => {
    const downloads = [];
    page.on('download', (d) => downloads.push(d.suggestedFilename()));
    await stubBrowser(page, { phone: true });
    await openNewInvoice(page, request);
    await page.getByTestId('invoice-whatsapp-btn').click();
    await page.waitForFunction(() => window.__shares.length === 1);

    const share = await page.evaluate(() => ({
      text: window.__shares[0].text,
      files: window.__shares[0].files.map((f) => ({ name: f.name, type: f.type })),
    }));
    expect(share.text.length).toBeGreaterThan(10);
    expect(share.files).toHaveLength(1);
    expect(share.files[0].type).toBe('image/png');
    expect(share.files[0].name).toMatch(/^Invoice_.*\.png$/);
    expect(await page.evaluate(() => [window.__opened.length, window.__copies.length])).toEqual([0, 0]);
    expect(downloads).toEqual([]);
    await expect(page.getByTestId('wa-share-notice')).toHaveCount(0);
    await checkPng(page, testInfo, () => window.__shares[0].files[0]);
  });
});

test('image failure: only the text goes to WhatsApp, with no PDF', async ({ page, request }) => {
  const downloads = [];
  page.on('download', (d) => downloads.push(d.suggestedFilename()));
  await stubBrowser(page, { imageFails: true });
  await openNewInvoice(page, request);
  await page.getByTestId('invoice-whatsapp-btn').click();

  await expect(page.getByTestId('wa-share-notice')).toHaveText(
    'The bill image could not be made. The WhatsApp message has the text only.'
  );
  expect(await page.evaluate(() => [window.__opened.length, window.__copies.length])).toEqual([1, 0]);
  expect(downloads).toEqual([]);
});

test('a closed bill does nothing later, and the next bill is free', async ({ page, request }) => {
  const { shared } = readState();
  const auth = await ownerAuthHeaders(request, shared);
  const productName = `E2E Image Whey ${randomLetters(6)}`;
  const product = await request.post(`${API_URL}/api/proteins`, {
    headers: auth,
    data: { Brand: 'E2E', ProductName: productName, Quantity: 5, SellingPrice: 300, MRPPrice: 300, LandingPrice: 200 },
  });
  expect(product.status(), 'create product').toBe(201);
  await stubBrowser(page);
  await loginOwnerUi(page, shared);
  await page.getByRole('button', { name: 'Billing', exact: true }).click();
  await page.getByRole('button', { name: /^protein$/i }).click();
  const makeBill = async (buyer) => {
    await page.locator('input[name="customerName"]').fill(buyer);
    await page.locator('input[name="customerWhatsapp"]').fill('9876543210');
    await page.getByPlaceholder(/Search by product name/).fill(productName);
    await page.getByText(productName).first().click();
    await page.getByTestId('billing-confirm-btn').click();
    await expect(page.getByRole('heading', { name: 'Bill saved' })).toBeVisible();
  };

  await makeBill('First Buyer');
  await page.evaluate(() => { window.__holdImage = true; });
  await page.getByTestId('billing-whatsapp-btn').click();
  await page.waitForFunction(() => window.__release);
  await page.getByTestId('billing-done-btn').click();

  await makeBill('Second Buyer');
  await expect(page.getByTestId('billing-whatsapp-btn')).toBeEnabled();
  await expect(page.getByTestId('billing-download-btn')).toBeEnabled();
  await page.evaluate(() => { window.__holdImage = false; window.__release(); });
  await page.waitForTimeout(1000);
  await expect(page.getByTestId('wa-share-notice')).toHaveCount(0);
  expect(await page.evaluate(() => [window.__opened.length, window.__copies.length])).toEqual([0, 0]);
});

test('a hung image step ends with text only, and the next try works', async ({ page, request }) => {
  await page.clock.install();
  await stubBrowser(page);
  await openNewInvoice(page, request);
  await page.evaluate(() => { window.__hangWorker = true; });
  await page.getByTestId('invoice-whatsapp-btn').click();
  await page.waitForFunction(() => window.__hungWorkers === 1);
  await expect(page.getByTestId('invoice-whatsapp-btn')).toBeDisabled();
  await page.clock.fastForward(21_000);

  await expect(page.getByTestId('wa-share-notice')).toHaveText(
    'The bill image could not be made. The WhatsApp message has the text only.'
  );
  await expect(page.getByTestId('invoice-whatsapp-btn')).toBeEnabled();
  expect(await page.evaluate(() => [window.__terminated, window.__opened.length, window.__copies.length]))
    .toEqual([true, 1, 0]);

  await page.evaluate(() => { window.__hangWorker = false; });
  await page.getByTestId('invoice-whatsapp-btn').click();
  await expect(page.getByTestId('wa-share-notice')).toHaveText(
    'The bill image is copied. Press Ctrl+V in the chat to add it.'
  );
});
