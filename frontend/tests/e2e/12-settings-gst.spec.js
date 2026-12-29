// Settings > GST & Tax: turn on GST, set Protein GST %, save, and verify no page errors occur.
const { test, expect } = require('@playwright/test');
const { API_URL, readState, ownerAuthHeaders, loginOwnerUi } = require('./helpers');

test('GST settings save Protein GST % without page errors', async ({ page, request }) => {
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
    // Ensure a change occurs so the Save Changes button appears.
    if (original.enableGST && Number(original.proteinGSTPercent) === 12) {
      const prepRes = await request.put(settingsUrl, {
        headers: auth,
        data: { enableGST: false, proteinGSTPercent: 18 },
      });
      expect(prepRes.ok(), 'prepare initial GST state').toBeTruthy();
    }

    await loginOwnerUi(page, shared);
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'GST & Tax', exact: true }).click();

    const gstToggle = page.getByLabel('Enable GST Calculation');
    await expect(gstToggle).toBeVisible();
    if (!(await gstToggle.isChecked())) {
      await gstToggle.check();
    }

    const proteinGstInput = page.getByLabel('Protein GST %');
    await expect(proteinGstInput).toBeVisible();
    await proteinGstInput.fill('12');
    await expect(proteinGstInput).toHaveValue('12');

    const [saved] = await Promise.all([
      page.waitForResponse((r) => (r.url().startsWith(settingsUrl) || r.url().endsWith('/api/settings')) && r.request().method() === 'PUT'),
      page.getByRole('button', { name: 'Save Changes', exact: true }).click(),
    ]);
    expect(saved.status()).toBe(200);

    const storedRes = await request.get(settingsUrl, { headers: auth });
    expect(storedRes.ok(), 'read saved settings').toBeTruthy();
    const stored = await storedRes.json();
    expect(stored.enableGST).toBe(true);
    expect(stored.proteinGSTPercent).toBe(12);
    expect(pageErrors).toEqual([]);
  } finally {
    const restoreRes = await request.put(settingsUrl, {
      headers: auth,
      data: {
        enableGST: original.enableGST,
        proteinGSTPercent: original.proteinGSTPercent,
      },
    });
    expect(restoreRes.ok(), 'restore GST settings').toBeTruthy();
  }
});
