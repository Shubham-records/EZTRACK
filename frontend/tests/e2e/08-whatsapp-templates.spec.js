// Check (h): gym app Settings > WhatsApp shows the Membership Expiring / Expired templates; editing
// and saving the Membership Expiring template persists it (verified through the API).
const { test, expect } = require('@playwright/test');
const { API_URL, readState, ownerAuthHeaders, loginOwnerUi, randomId } = require('./helpers');

test('WhatsApp settings lists membership templates and saves an edited one', async ({ page, request }) => {
  const { shared } = readState();
  const auth = await ownerAuthHeaders(request, shared);
  const url = `${API_URL}/api/whatsapp-templates/${encodeURIComponent('Membership Expiring')}`;

  const before = await request.get(url, { headers: auth });
  expect(before.status(), 'template exists for new gym').toBe(200);
  const originalText = (await before.json()).messageTemplate;

  const edited = `E2E expiring ${randomId()}: {customerName} expires on {expiryDate}`;
  try {
    await loginOwnerUi(page, shared);
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'WhatsApp', exact: true }).click();

    await expect(page.getByRole('button', { name: 'Membership Expiring' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Membership Expired' })).toBeVisible();

    await page.getByRole('button', { name: 'Membership Expiring' }).click();
    const textarea = page.getByPlaceholder('Type your WhatsApp message template here...');
    await expect(textarea).toHaveValue(/expire/i);
    await textarea.fill(edited);
    await page.getByRole('button', { name: 'Save Template' }).click();
    await expect(page.getByText('Template saved successfully')).toBeVisible();

    const after = await request.get(url, { headers: auth });
    expect((await after.json()).messageTemplate).toBe(edited);
  } finally {
    await request.put(url, { headers: auth, data: { messageTemplate: originalText } });
  }
});
