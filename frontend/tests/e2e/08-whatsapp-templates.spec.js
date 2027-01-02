// Check (h): gym app Settings > WhatsApp has no template text editor. The manual phone share uses the
// gym text before the superadmin publishes, and the superadmin text after (no WhatsApp approval).
const { execFileSync } = require('child_process');
const { test, expect } = require('@playwright/test');
const { API_URL, readState, ownerAuthHeaders, loginOwnerUi, randomId } = require('./helpers');

const DATABASE_URL =
  process.env.E2E_DATABASE_URL || 'postgresql://ez:ez@localhost:5432/eztrack_e2e_sa';
const PSQL = process.env.E2E_PSQL || 'psql';

function runSql(sql) {
  execFileSync(PSQL, [DATABASE_URL, '-v', 'ON_ERROR_STOP=1', '-q', '-c', sql], {
    stdio: 'pipe',
  });
}

test('WhatsApp settings has no text editor and the share text follows the superadmin publish', async ({
  page,
  request,
}) => {
  const { shared, saToken } = readState();
  const auth = await ownerAuthHeaders(request, shared);
  const saAuth = { Authorization: `Bearer ${saToken}` };
  const url = `${API_URL}/api/whatsapp-templates/Admission`;
  const saUrl = `${API_URL}/api/superadmin/whatsapp/templates`;

  const listed = await request.get(saUrl, { headers: saAuth });
  expect(listed.status()).toBe(200);
  // An earlier run can leave a published text. Hide it for this check, then put it back.
  const oldIds = (await listed.json())
    .filter((t) => t.use === 'ADMISSION' && t.isPublished)
    .map((t) => `'${t.id}'`)
    .join(',');
  const setOld = (published) => {
    if (!oldIds) return;
    runSql(`UPDATE "WhatsAppStandardTemplate" SET "isPublished" = ${published} WHERE id IN (${oldIds});`);
  };

  let originalText = null;
  let newId = null;
  setOld(false);
  try {
    const before = await request.get(url, { headers: auth });
    expect(before.status(), 'template exists for new gym').toBe(200);
    originalText = (await before.json()).messageTemplate;

    const gymText = `E2E gym text ${randomId()}: {customerName} joined {gymName}`;
    const saved = await request.put(url, { headers: auth, data: { messageTemplate: gymText } });
    expect(saved.status()).toBe(200);
    const gymRead = await request.get(url, { headers: auth });
    expect((await gymRead.json()).messageTemplate).toBe(gymText);

    const marker = `E2E superadmin text ${randomId()}`;
    const created = await request.post(saUrl, {
      headers: saAuth,
      data: {
        use: 'ADMISSION',
        headerType: 'IMAGE',
        body: `${marker}: Hi {customerName}, welcome to {gymName}. Stay fit.`,
        samples: { customerName: 'Rahul Sharma', gymName: 'Iron Core Gym' },
      },
    });
    expect(created.status(), await created.text()).toBe(201);
    newId = (await created.json()).id;
    const published = await request.post(`${saUrl}/${newId}/publish`, { headers: saAuth });
    expect(published.status(), await published.text()).toBe(200);

    // No WhatsApp account and no approval: the share text is the superadmin text.
    const after = await request.get(url, { headers: auth });
    expect((await after.json()).messageTemplate).toBe(
      `${marker}: Hi {customerName}, welcome to {gymName}. Stay fit.`
    );
    const refused = await request.put(url, { headers: auth, data: { messageTemplate: gymText } });
    expect(refused.status()).toBe(409);

    await loginOwnerUi(page, shared);
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'WhatsApp', exact: true }).click();

    await expect(page.getByTestId('wa-templates-card')).toBeVisible();
    await expect(
      page.getByRole('heading', { name: 'Message Templates', exact: true })
    ).toBeVisible();
    await expect(page.getByTestId('wa-manual-share-note')).toHaveText(
      'The manual share uses these texts now. Automatic messages need WhatsApp approval.'
    );
    // No account is connected and the list still shows.
    // The owner sees the text with labelled blanks, not the sample values.
    await expect(page.getByTestId('wa-tpl-body-ADMISSION')).toHaveText(
      `${marker}: Hi Customer name, welcome to Gym name. Stay fit.`
    );
    await expect(page.getByRole('heading', { name: 'WhatsApp Message Templates' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Save Template' })).toHaveCount(0);
    await expect(
      page.getByPlaceholder('Type your WhatsApp message template here...')
    ).toHaveCount(0);
  } finally {
    // The new version has no provider rows, so it is safe to delete it.
    if (newId) runSql(`DELETE FROM "WhatsAppStandardTemplate" WHERE id = '${newId}';`);
    if (originalText !== null) {
      await request.put(url, { headers: auth, data: { messageTemplate: originalText } });
    }
    setOld(true);
  }
});
