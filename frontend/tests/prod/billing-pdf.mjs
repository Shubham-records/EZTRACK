// Prod check: new admission -> Confirm -> Download PDF. Uses a saved manual login.
import { chromium } from '@playwright/test';
const [authPath, outDir] = process.argv.slice(2);
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const ctx = await browser.newContext({ storageState: authPath, acceptDownloads: true });
const page = await ctx.newPage();
const logs = [];
page.on('console', m => { if (['error','warning'].includes(m.type())) logs.push(`console.${m.type()}: ${m.text()}`); });
page.on('pageerror', e => logs.push(`pageerror: ${e.message}`));
page.on('response', async r => { if (r.url().includes('/api/') && r.status() >= 400) { let b=''; try { b = (await r.text()).slice(0,300); } catch {} logs.push(`HTTP ${r.status()} ${r.request().method()} ${r.url()} req=${(r.request().postData()||'').slice(0,200)} hdr=${JSON.stringify(r.request().headers()['content-type']||'')} res=${b}`); } });
const step = async (name, fn) => { try { await fn(); console.log('PASS', name); } catch (e) { console.log('FAIL', name, '-', e.message.split('\n')[0]); await page.screenshot({ path: `${outDir}/fail-${name.replace(/\W+/g,'_')}.png` }); throw e; } };
try {
  await page.goto('https://eztrack.pages.dev/webapp', { waitUntil: 'networkidle' });
  await step('logged in', () => page.getByRole('button', { name: 'Billing', exact: true }).waitFor({ timeout: 20000 }));
  await page.getByRole('button', { name: 'Billing', exact: true }).click();
  await page.getByRole('button', { name: 'NEW ADMISSION' }).click();
  const name = 'Zz Pdftest ' + Date.now().toString().slice(-5).replace(/\d/g, d => 'abcdefghij'[d]);
  await step('fill form', async () => {
    await page.getByRole('textbox', { name: /Name must contain/ }).fill(name);
    await page.locator('select[name="Gender"]').selectOption('Male');
    await page.locator('input[name="Age"]').fill('30');
    await page.locator('input[name="height"]').fill('5.8');
    await page.locator('input[name="weight"]').fill('70');
    await page.getByPlaceholder('Enter address...').fill('Test Street');
    await page.getByRole('textbox', { name: /Mobile must be exactly 10/ }).fill('9000000001');
    await page.getByRole('textbox', { name: /WhatsApp must be exactly 10/ }).fill('9000000001');
    const plan = page.locator('select[name="PlanType"]');
    await page.waitForFunction(() => document.querySelector('select[name="PlanType"]')?.options.length > 1, null, { timeout: 20000 });
    const opts = await plan.locator('option').evaluateAll(o => o.map(x => x.value).filter(Boolean));
    if (!opts.length) throw new Error('no plan options on PlanType');
    await plan.selectOption(opts[0]);
    const per = page.locator('select[name="PlanPeriod"]');
    await page.waitForFunction(() => [...(document.querySelector('select[name="PlanPeriod"]')?.options||[])].some(o => o.value), null, { timeout: 20000 });
    const popts = await per.locator('option').evaluateAll(o => o.map(x => x.value).filter(Boolean));
    if (!popts.length) throw new Error('no period options');
    await per.selectOption(popts[0]);
    await page.locator('select[name="paymentMode"]').selectOption({ label: 'Cash' });
  });
  console.log('member', name);
  // TOTALCHK: record the bill summary that the user sees before Confirm.
  console.log('summary', (await page.locator('text=BILL SUMMARY').locator('xpath=..').innerText().catch(()=>'?')).replace(/\s+/g,' '));
  page.on('request', r => { if (r.method()==='POST' && /\/api\/members\/?$/.test(r.url())) console.log('POST body', (r.postData()||'').slice(0,600)); });
  await step('confirm saves bill', async () => {
    await page.getByTestId('billing-confirm-btn').click();
    await page.getByRole('heading', { name: 'Bill saved' }).waitFor({ timeout: 20000 });
  });
  await step('download pdf', async () => {
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 30000 }), page.getByTestId('billing-download-btn').click()]);
    const p = `${outDir}/${dl.suggestedFilename()}`; await dl.saveAs(p);
    const fs = await import('fs'); const head = fs.readFileSync(p).subarray(0, 5).toString();
    console.log('file', p, fs.statSync(p).size, 'bytes, header', head);
    if (head !== '%PDF-') throw new Error('not a PDF');
  });
  await page.getByTestId('billing-done-btn').click().catch(() => {});
  await step('invoices page download', async () => {
    await page.getByRole('button', { name: /Finance/i }).first().click();
    await page.getByRole('button', { name: /Invoices/i }).first().click();
    await page.getByText(name).first().waitFor({ timeout: 20000 });
  });
} catch {} finally {
  // The app may rotate the refresh token; save the new session so the next run stays logged in.
  await ctx.storageState({ path: authPath }).catch(() => {});
  console.log('--- errors ---'); logs.forEach(l => console.log(l));
  await browser.close();
}
