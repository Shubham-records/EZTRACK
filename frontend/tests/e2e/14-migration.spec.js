// Migration: test owner menu, template download, wrong file 422, fixture upload,
// blocked import on balance mismatch, successful import, Khata display, undo, and MANAGER RBAC.
const fs = require('fs');
const os = require('os');
const path = require('path');
const XLSX = require('xlsx');
const { test, expect } = require('@playwright/test');
const {
  API_URL,
  OWNER_PASSWORD,
  createOwner,
  ownerAuthHeaders,
  loginOwnerUi,
  randomId,
} = require('./helpers');

const FIXTURES_DIR = path.resolve(__dirname, '../../../backend/tests/fixtures/khata_import');

function buildXlsxBuffer(sheetName, headers, rows) {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([headers, ...rows]);
  XLSX.utils.book_append_sheet(wb, ws, sheetName);
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

test('Migration full flow for OWNER and hidden for MANAGER', async ({ page, request }) => {
  const owner = await createOwner(request, 'mig');
  const auth = await ownerAuthHeaders(request, owner);

  const managerCreds = {
    username: `e2e_mgr_${randomId()}`.toLowerCase(),
    password: OWNER_PASSWORD,
    role: 'MANAGER',
    fullName: 'E2E Manager',
  };
  const mgrRes = await request.post(`${API_URL}/api/staff`, {
    headers: auth,
    data: managerCreds,
  });
  expect(mgrRes.status(), `create manager: ${await mgrRes.text()}`).toBe(201);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eztrack-mig-e2e-'));
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  try {
    await loginOwnerUi(page, owner);

    // Owner sees Migration menu below Khata.
    const migrationMenuBtn = page.getByRole('button', { name: 'Migration', exact: true });
    await expect(migrationMenuBtn).toBeVisible();
    await migrationMenuBtn.click();
    await expect(page.getByTestId('migration-start-view')).toBeVisible();
    await expect(page.getByTestId('migration-type-members')).toBeDisabled();

    // Start migration draft.
    await page.getByTestId('migration-start-btn').click();
    await expect(page.getByTestId('migration-step-customers')).toBeVisible();
    await expect(page.getByTestId('migration-where-to-find-customers')).toBeVisible();

    // Download sample template for Customers and build a modified workbook from it.
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByTestId('migration-download-sample-customers').click(),
    ]);
    expect(download.suggestedFilename()).toBe('eztrack_customers_template.xlsx');
    const downloadedTplPath = path.join(tmpDir, download.suggestedFilename());
    await download.saveAs(downloadedTplPath);

    const tplWb = XLSX.readFile(downloadedTplPath);
    const tplSheet = tplWb.SheetNames[0];
    const tplHeaders = XLSX.utils.sheet_to_json(tplWb.Sheets[tplSheet], { header: 1 })[0];
    tplWb.Sheets[tplSheet] = XLSX.utils.aoa_to_sheet([
      tplHeaders,
      ['Asha Mig', '9100000011'],
      ['Ravi Mig', '9100000012'],
    ]);
    const custAgreePath = path.join(tmpDir, 'customers_agree.xlsx');
    XLSX.writeFile(tplWb, custAgreePath);

    const stockAgreePath = path.join(tmpDir, 'stock_agree.xlsx');
    fs.writeFileSync(
      stockAgreePath,
      buildXlsxBuffer('Stock', ['Product', 'Quantity', 'Sale price', 'Purchase price'], [
        ['Mig Whey 1kg', 5, 2200, 1700],
      ])
    );

    const salesAgreePath = path.join(tmpDir, 'sales_agree.xlsx');
    fs.writeFileSync(
      salesAgreePath,
      buildXlsxBuffer(
        'Sales',
        ['Bill no', 'Date', 'Customer', 'Phone', 'Item', 'Quantity', 'Price', 'Bill total', 'Received', 'Payment mode'],
        [
          ['MG-101', '26/12/2026', 'Asha Mig', '9100000011', 'Mig Whey 1kg', 1, 2200, 2200, 1700, 'CASH'],
          ['MG-102', '27/12/2026', 'Asha Mig', '9100000011', 'Mig Shaker', 1, 300, 500, 0, ''],
          ['MG-BAD', 'not-a-date', 'Asha Mig', '9100000011', 'Mig Bar', 1, 100, 100, 0, ''],
        ]
      )
    );

    const txAgreePath = path.join(tmpDir, 'transactions_agree.xlsx');
    fs.writeFileSync(
      txAgreePath,
      buildXlsxBuffer('Transactions', ['Date', 'Customer', 'Phone', 'You gave', 'You got', 'Note'], [
        ['26/12/2026', 'Asha Mig', '9100000011', 500, '', 'Credit entry'],
        ['27/12/2026', 'Ravi Mig', '9100000012', '', 200, 'Advance'],
      ])
    );

    // Wrong file in Customers step shows server 422 message and keeps user on step 1.
    const [wrongRes] = await Promise.all([
      page.waitForResponse(
        (r) => r.url().includes('/steps/customers') && r.request().method() === 'POST'
      ),
      page.getByTestId('migration-file-input-customers').setInputFiles(stockAgreePath),
    ]);
    expect(wrongRes.status()).toBe(422);
    await expect(page.getByTestId('migration-step-error-customers')).toBeVisible();
    await expect(page.getByTestId('migration-step-error-customers')).toContainText(/stock/i);
    await expect(page.getByTestId('migration-step-customers')).toBeVisible();

    // Upload the 4 fixture files.
    await page.getByTestId('migration-file-input-customers').setInputFiles(
      path.join(FIXTURES_DIR, 'sample_customers.pdf')
    );
    await expect(page.getByTestId('migration-step-result-customers')).toContainText('5 rows read');
    await expect(page.getByTestId('migration-where-to-find-customers')).toBeVisible();
    await page.getByTestId('migration-next-customers').click();

    await expect(page.getByTestId('migration-where-to-find-stock')).toBeVisible();
    await page.getByTestId('migration-file-input-stock').setInputFiles(
      path.join(FIXTURES_DIR, 'sample_stock.xlsx')
    );
    await expect(page.getByTestId('migration-step-result-stock')).toContainText('4 rows read');
    await page.getByTestId('migration-next-stock').click();

    await expect(page.getByTestId('migration-where-to-find-sales')).toBeVisible();
    await page.getByTestId('migration-file-input-sales').setInputFiles(
      path.join(FIXTURES_DIR, 'sample_sales.xls')
    );
    await expect(page.getByTestId('migration-step-result-sales')).toContainText('5 rows read');
    await page.getByTestId('migration-next-sales').click();

    await expect(page.getByTestId('migration-where-to-find-transactions')).toBeVisible();
    await page.getByTestId('migration-file-input-transactions').setInputFiles(
      path.join(FIXTURES_DIR, 'sample_transactions.pdf')
    );
    await expect(page.getByTestId('migration-step-result-transactions')).toContainText('8 rows read');
    await page.getByTestId('migration-next-transactions').click();

    // Blocked import shows the balance reason.
    await expect(page.getByTestId('migration-review-step')).toBeVisible();
    await expect(page.getByTestId('migration-blocked-reasons')).toContainText('balance difference');
    await expect(page.getByTestId('migration-balance-check')).toBeVisible();
    await expect(page.getByTestId('migration-import-btn')).toBeDisabled();

    // Remove transactions step, then replace with agreeing template files for a clean import.
    await page.getByTestId('migration-stepper-transactions').click();
    await page.getByTestId('migration-remove-btn-transactions').click();
    await expect(page.getByTestId('migration-step-result-transactions')).toHaveCount(0);

    await page.getByTestId('migration-stepper-customers').click();
    await page.getByTestId('migration-file-input-customers').setInputFiles(custAgreePath);
    await expect(page.getByTestId('migration-step-result-customers')).toContainText('2 rows read');

    await page.getByTestId('migration-stepper-stock').click();
    await page.getByTestId('migration-file-input-stock').setInputFiles(stockAgreePath);
    await expect(page.getByTestId('migration-step-result-stock')).toContainText('1 rows read');

    await page.getByTestId('migration-stepper-sales').click();
    await page.getByTestId('migration-file-input-sales').setInputFiles(salesAgreePath);
    await expect(page.getByTestId('migration-step-result-sales')).toContainText('3 rows read');

    await page.getByTestId('migration-stepper-transactions').click();
    await page.getByTestId('migration-file-input-transactions').setInputFiles(txAgreePath);
    await expect(page.getByTestId('migration-step-result-transactions')).toContainText('2 rows read');

    // Bad date in sales file blocks import until skipped.
    await page.getByTestId('migration-stepper-review').click();
    await expect(page.getByTestId('migration-review-step')).toBeVisible();
    await expect(page.getByTestId('migration-blocked-reasons')).toContainText('Sales step has 1 problem(s).');
    await expect(page.getByTestId('migration-import-btn')).toBeDisabled();

    await page.getByTestId('migration-blocked-reasons').getByRole('button', { name: 'Go to Sales report' }).click();
    await expect(page.getByTestId('migration-step-sales')).toBeVisible();
    await expect(page.getByTestId('migration-problems-only-sales')).toBeChecked();

    const [skipRes] = await Promise.all([
      page.waitForResponse(
        (r) => r.url().includes('/steps/sales/rows/b-3') && r.request().method() === 'PATCH'
      ),
      page.getByTestId('migration-skip-row-b-3').click(),
    ]);
    expect(skipRes.status()).toBe(200);
    // The skipped row leaves the problem list.
    await expect(page.getByTestId('migration-skip-row-b-3')).toHaveCount(0);

    await page.getByTestId('migration-stepper-review').click();
    await expect(page.getByTestId('migration-review-step')).toBeVisible();
    await expect(page.getByTestId('migration-review-skipped-sales')).toContainText('Skipped: 1');
    // MG-102 has a bill total above the sum of items. This is additional money, not a problem.
    await expect(page.getByTestId('migration-flagged-bills')).toHaveCount(0);
    await expect(page.getByTestId('migration-import-btn')).toBeEnabled();

    // Confirm and run import.
    await page.getByTestId('migration-import-btn').click();
    const importDialog = page.getByRole('dialog');
    await expect(importDialog.getByRole('heading', { name: 'Confirm import' })).toBeVisible();
    const [importRes] = await Promise.all([
      page.waitForResponse(
        (r) => r.url().includes('/api/migration/jobs/') && r.url().endsWith('/import') && r.request().method() === 'POST'
      ),
      importDialog.getByRole('button', { name: 'Import now', exact: true }).click(),
    ]);
    expect(importRes.status()).toBe(200);
    const importBody = await importRes.json();
    const importedJobId = importBody.jobId;

    await expect(page.getByTestId('migration-import-success')).toBeVisible();
    await expect(page.getByTestId('migration-stepper')).toHaveCount(0);
    await expect(page.getByTestId('migration-created-customers')).toHaveText('2');
    await expect(page.getByTestId('migration-created-stock')).toHaveText('1');
    await expect(page.getByTestId('migration-created-sales')).toHaveText('2');
    await expect(page.getByTestId('migration-created-entries')).toHaveText('2');

    // Open Khata and verify imported customers and the Old record badge.
    await page.getByTestId('migration-open-khata-btn').click();
    await expect(page.getByRole('heading', { name: 'Khata', exact: true })).toBeVisible();
    await expect(page.getByText('Asha Mig')).toBeVisible();
    await expect(page.getByText('Ravi Mig')).toBeVisible();

    await page.getByText('Asha Mig').click();
    await expect(page.getByTestId('khata-detail-view')).toBeVisible();
    await expect(page.getByTestId('khata-old-record-badge').first()).toBeVisible();
    await page.getByTestId('khata-tab-sales').click();
    await expect(page.getByTestId(/^khata-sale-row-/).first()).toBeVisible();
    await expect(page.getByTestId('khata-items-not-confirmed')).toHaveCount(0);

    // Go back to Migration and undo the import.
    await migrationMenuBtn.click();
    await expect(page.getByTestId('migration-start-view')).toBeVisible();
    await page.getByTestId(`migration-undo-btn-${importedJobId}`).click();
    const undoDialog = page.getByRole('dialog');
    await expect(undoDialog.getByRole('heading', { name: 'Undo import' })).toBeVisible();
    const [undoRes] = await Promise.all([
      page.waitForResponse(
        (r) => r.url().includes(`/api/migration/jobs/${importedJobId}/undo`) && r.request().method() === 'POST'
      ),
      undoDialog.getByRole('button', { name: 'Undo import', exact: true }).click(),
    ]);
    expect(undoRes.status()).toBe(200);
    await expect(page.getByTestId(`migration-history-row-${importedJobId}`)).toContainText('Undone');

    // Verify Khata customers were removed after undo.
    await page.getByRole('button', { name: 'Khata', exact: true }).click();
    await expect(page.getByTestId('khata-empty-list')).toBeVisible();

    // Log out and log in as MANAGER: Migration must not appear in menu or via URL.
    await page.getByRole('button', { name: 'Log Out' }).click();
    await expect(page).toHaveURL(/\/login/);

    await loginOwnerUi(page, managerCreds);
    await expect(page.getByRole('button', { name: 'Khata', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Migration', exact: true })).toHaveCount(0);

    await page.goto('/webapp?page=Migration');
    await expect(page.getByTestId('migration-page')).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Import asks if a saved number with another name is the same person', async ({ page, request }) => {
  const owner = await createOwner(request, 'migfam');
  const auth = await ownerAuthHeaders(request, owner);
  const saved = await request.post(`${API_URL}/api/khata/customers`, {
    headers: auth,
    data: { name: 'Shaswat Fam', phone: '9100000021' },
  });
  expect(saved.ok(), await saved.text()).toBe(true);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eztrack-mig-fam-'));
  try {
    const custPath = path.join(tmpDir, 'customers_family.xlsx');
    fs.writeFileSync(
      custPath,
      buildXlsxBuffer('Customers', ['Name', 'Phone'], [
        ['Shaswat Fam', '9100000021'],
        ['Priya Fam', '9100000021'],
      ])
    );

    await loginOwnerUi(page, owner);
    await page.getByRole('button', { name: 'Migration', exact: true }).click();
    await page.getByTestId('migration-start-btn').click();
    await page.getByTestId('migration-file-input-customers').setInputFiles(custPath);
    await expect(page.getByTestId('migration-step-result-customers')).toContainText('2 rows read');
    await page.getByTestId('migration-stepper-review').click();

    // Only Priya needs an answer. The import waits for it.
    const conflicts = page.getByTestId('migration-customer-conflicts');
    await expect(conflicts).toContainText('Customer conflicts (1)');
    await expect(conflicts).toContainText('Priya Fam');
    await expect(conflicts).toContainText('This number is saved for Shaswat Fam.');
    await expect(conflicts.getByRole('button', { name: /^Same person: Shaswat Fam/ })).toBeVisible();
    await expect(page.getByTestId('migration-import-btn')).toBeDisabled();
    if (process.env.SHOT_DIR) await page.screenshot({ path: path.join(process.env.SHOT_DIR, 'import-question.png'), fullPage: true });

    await conflicts.getByRole('button', { name: 'New customer', exact: true }).click();
    await expect(conflicts).toHaveCount(0);
    await page.getByTestId('migration-import-btn').click();
    await page.getByRole('dialog').getByRole('button', { name: 'Import now', exact: true }).click();
    await expect(page.getByTestId('migration-import-success')).toBeVisible();
    await expect(page.getByTestId('migration-created-customers')).toHaveText('1');

    const list = await request.get(`${API_URL}/api/khata/customer-search?q=9100000021`, { headers: auth });
    expect(list.ok(), await list.text()).toBe(true);
    const text = await list.text();
    expect(text).toContain('Shaswat Fam');
    expect(text).toContain('Priya Fam');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
