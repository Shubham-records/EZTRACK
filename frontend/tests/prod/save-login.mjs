// Opens Edge on production. The user logs in by hand. The session is saved for later prod checks.
import { chromium } from '@playwright/test';
const out = process.argv[2];
const browser = await chromium.launch({ channel: 'msedge', headless: false });
const ctx = await browser.newContext();
const page = await ctx.newPage();
await page.goto('https://eztrack.pages.dev/webapp');
console.log('Waiting for manual login (10 min max)...');
await page.waitForFunction(() => !location.pathname.includes('login') && document.querySelector('nav, aside'), null, { timeout: 600000 });
await page.waitForTimeout(3000);
await ctx.storageState({ path: out });
console.log('SAVED', page.url());
await browser.close();
