// Client number: the server gives the number. A typed number that is in use is refused.
const fs = require('fs');
const { test, expect } = require('@playwright/test');
const {
  API_URL,
  readState,
  ownerAuthHeaders,
  loginOwnerUi,
  randomLetters,
  randomId,
} = require('./helpers');

const isCreate = (r) => new URL(r.url()).pathname === '/api/members' && r.request().method() === 'POST';

async function listMembers(request, auth) {
  const res = await request.get(`${API_URL}/api/members?page=1&page_size=100`, { headers: auth });
  expect(res.status()).toBe(200);
  return (await res.json()).data;
}

async function nextNumber(request, auth) {
  const res = await request.get(`${API_URL}/api/members/generate-client-number`, { headers: auth });
  expect(res.status()).toBe(200);
  return Number((await res.json()).clientNumber);
}

// Open New Admission and fill the form. Gives the preview number.
async function fillAdmission(page, plan, name, mobile) {
  await page.getByRole('button', { name: 'Billing', exact: true }).click();
  await page.getByRole('button', { name: 'NEW ADMISSION' }).click();
  const preview = page.locator('h1:text-is("New Admission") + div span').nth(1);
  await expect(preview).toHaveText(/^\d+$/);
  await page.getByRole('textbox', { name: /Name must contain/ }).fill(name);
  await page.locator('select[name="Gender"]').selectOption('Male');
  await page.locator('input[name="Age"]').fill('30');
  await page.locator('input[name="height"]').fill('5.8');
  await page.locator('input[name="weight"]').fill('70');
  await page.getByPlaceholder('Enter address...').fill(`${randomId()} E2E Street`);
  await page.getByRole('textbox', { name: /Mobile must be exactly 10/ }).fill(mobile);
  await page.getByRole('textbox', { name: /WhatsApp must be exactly 10/ }).fill(mobile);
  await page.locator('select[name="PlanType"]').selectOption(plan);
  await page.locator('select[name="PlanPeriod"]').selectOption('Daily');
  await expect(page.locator('input[name="paidAmount"]')).toHaveValue('1000');
  return Number(await preview.textContent());
}

async function confirmAdmission(page) {
  const saved = page.getByRole('heading', { name: 'Bill saved' });
  const goOn = page.getByRole('button', { name: 'Continue Anyway' });
  const responsePromise = page.waitForResponse(isCreate);
  await page.getByTestId('billing-confirm-btn').click();
  await expect(goOn.or(saved).first()).toBeVisible();
  if (await goOn.isVisible()) await goOn.click();
  const response = await responsePromise;
  expect(response.status(), `create: ${await response.text()}`).toBe(201);
  await expect(saved).toBeVisible();
  return { sent: response.request().postDataJSON(), member: await response.json() };
}

// The client number that the downloaded bill shows.
async function billClientNumber(page, testInfo, label) {
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('billing-download-btn').click(),
  ]);
  const file = testInfo.outputPath(`${label}.pdf`);
  await download.saveAs(file);
  const match = fs.readFileSync(file).toString('latin1').match(/Client #: (\d+)/);
  expect(match, 'client number text in the bill').toBeTruthy();
  return Number(match[1]);
}

test('two New Admission windows with the same preview number both save', async ({ browser, request }, testInfo) => {
  const { shared } = readState();
  const auth = await ownerAuthHeaders(request, shared);
  const plan = `E2E CN ${randomLetters(6)}`;
  const pricing = await request.post(`${API_URL}/api/settings/pricing/member-matrix/bulk`, {
    headers: auth,
    data: { matrix: { [plan]: { Daily: 1000 } } },
  });
  expect(pricing.status(), 'set member price').toBe(200);

  const contexts = [await browser.newContext(), await browser.newContext()];
  try {
    const [a, b] = [await contexts[0].newPage(), await contexts[1].newPage()];
    await loginOwnerUi(a, shared);
    await loginOwnerUi(b, shared);
    const previewA = await fillAdmission(a, plan, `Ana ${randomLetters(7)}`, '9811100001');
    const previewB = await fillAdmission(b, plan, `Bob ${randomLetters(7)}`, '9822200002');
    expect(previewB, 'same preview number').toBe(previewA);

    const [first, second] = await Promise.all([confirmAdmission(a), confirmAdmission(b)]);
    const numbers = [first.member.MembershipReceiptnumber, second.member.MembershipReceiptnumber];
    testInfo.annotations.push({ type: 'numbers', description: `preview ${previewA}, saved ${numbers}` });
    console.log(`preview ${previewA}, saved ${numbers}`);
    expect(first.sent.MembershipReceiptnumber).toBeNull();
    expect(second.sent.MembershipReceiptnumber).toBeNull();
    expect(numbers[0]).not.toBe(numbers[1]);
    // One of the two got a number that is not the preview. Its bill must show the server number.
    expect(await billClientNumber(a, testInfo, 'bill-a')).toBe(numbers[0]);
    expect(await billClientNumber(b, testInfo, 'bill-b')).toBe(numbers[1]);

    const members = await listMembers(request, auth);
    for (const saved of [first.member, second.member]) {
      const stored = members.find((m) => m.Name === saved.Name);
      expect(stored?.MembershipReceiptnumber).toBe(saved.MembershipReceiptnumber);
    }
  } finally {
    await Promise.all(contexts.map((c) => c.close()));
    await request.delete(`${API_URL}/api/settings/pricing/member-matrix/${encodeURIComponent(plan)}`, { headers: auth });
  }
});

// Open the Add Member window from the members table. Gives the window.
async function openAddMember(page) {
  await page.getByRole('button', { name: 'Members', exact: true }).first().click();
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  const modal = page.locator('div.fixed').filter({ has: page.getByRole('heading', { name: 'Add Member' }) });
  await expect(modal).toBeVisible();
  return modal;
}

async function saveMember(page, modal) {
  const [response] = await Promise.all([
    page.waitForResponse(isCreate),
    modal.getByRole('button', { name: 'Save Member' }).click(),
  ]);
  return response;
}

test('Add Member: a typed number in use is refused, then a free number is kept', async ({ page, request }) => {
  const { shared } = readState();
  const auth = await ownerAuthHeaders(request, shared);
  const existing = await request.post(`${API_URL}/api/members`, {
    headers: auth,
    data: { Name: `Tara ${randomLetters(7)}`, Gender: 'Female', Age: 30 },
  });
  expect(existing.status(), `create member: ${await existing.text()}`).toBe(201);
  const taken = (await existing.json()).MembershipReceiptnumber;
  const free = taken + 40;

  await loginOwnerUi(page, shared);
  const modal = await openAddMember(page);
  const number = modal.locator('input[name="MembershipReceiptnumber"]');
  await expect(number).not.toHaveValue('');
  const name = `Uma ${randomLetters(7)}`;
  await modal.locator('input[name="Name"]').fill(name);
  await modal.locator('input[name="Age"]').fill('27');
  await modal.locator('input[name="Mobile"]').fill('9833300003');
  await number.fill(String(taken));

  const countBefore = (await listMembers(request, auth)).length;
  const refused = await saveMember(page, modal);
  expect(refused.status()).toBe(409);
  await expect(page.getByText(`Client number ${taken} is already in use.`)).toBeVisible();
  await expect(modal).toBeVisible();
  await expect(modal.locator('input[name="Name"]')).toHaveValue(name);
  await expect(modal.locator('input[name="Age"]')).toHaveValue('27');
  await expect(modal.locator('input[name="Mobile"]')).toHaveValue('9833300003');
  await expect(number).toHaveValue(String(taken));
  const afterRefusal = await listMembers(request, auth);
  expect(afterRefusal.length).toBe(countBefore);
  expect(afterRefusal.some((m) => m.Name === name)).toBe(false);

  await number.fill(String(free));
  const created = await saveMember(page, modal);
  expect(created.status(), `create: ${await created.text()}`).toBe(201);
  expect((await created.json()).MembershipReceiptnumber).toBe(free);
  await expect(modal).toHaveCount(0);
  const stored = (await listMembers(request, auth)).filter((m) => m.Name === name);
  expect(stored.map((m) => m.MembershipReceiptnumber)).toEqual([free]);
});

test('Add Member: an untouched number field saves with the next number', async ({ page, request }) => {
  const { shared } = readState();
  const auth = await ownerAuthHeaders(request, shared);
  const expected = await nextNumber(request, auth);

  await loginOwnerUi(page, shared);
  const modal = await openAddMember(page);
  await expect(modal.locator('input[name="MembershipReceiptnumber"]')).toHaveValue(String(expected));
  const name = `Vera ${randomLetters(7)}`;
  await modal.locator('input[name="Name"]').fill(name);
  await modal.locator('input[name="Age"]').fill('33');
  const created = await saveMember(page, modal);
  expect(created.status(), `create: ${await created.text()}`).toBe(201);
  const sent = created.request().postDataJSON();
  expect(sent.MembershipReceiptnumber).toBeNull();
  expect(sent.clientNumberTyped).toBe(false);
  expect((await created.json()).MembershipReceiptnumber).toBe(expected);
  await expect(modal).toHaveCount(0);
  const stored = (await listMembers(request, auth)).find((m) => m.Name === name);
  expect(stored?.MembershipReceiptnumber).toBe(expected);
});
