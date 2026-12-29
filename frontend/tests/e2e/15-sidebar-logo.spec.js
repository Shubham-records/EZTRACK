// Sidebar logo: test cache expiry, one-time retry on error, and gym name fallback.
const { test, expect } = require('@playwright/test');
const { API_URL, readState, loginOwnerUi } = require('./helpers');

// Valid 1x1 PNG image for mocked logo responses.
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);

test('Sidebar logo expires old cache, retries once on error, and falls back to gym name', async ({ page }) => {
  const { shared } = readState();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  // Log in once because the server limits login requests.
  await loginOwnerUi(page, shared);
  await expect(page.getByRole('button', { name: 'Dashboard', exact: true })).toBeVisible();

  const cacheKey = await page.evaluate((fallbackApiUrl) => {
    const existing = Object.keys(sessionStorage).find(
      (k) => k.startsWith('ezt_cache_') && k.endsWith('/api/branch-details?include_logo=true')
    );
    return existing || `ezt_cache_${fallbackApiUrl}/api/branch-details?include_logo=true`;
  }, API_URL);

  let branchDetailsRequests = 0;
  let nextUrls = [];
  const goodUrls = new Set();
  const badUrls = new Set();

  // Replace GET branch-details with include_logo=true (not /all) and serve or refuse logo links.
  await page.route(
    (url) =>
      url.pathname.endsWith('/api/branch-details') &&
      url.searchParams.get('include_logo') === 'true',
    async (route) => {
      if (route.request().method() !== 'GET') {
        return route.fallback();
      }
      branchDetailsRequests += 1;
      const logoUrl = nextUrls.length > 0 ? nextUrls.shift() : null;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          gymName: shared.gymName,
          slogan: '',
          hasLogo: Boolean(logoUrl),
          logoUrl,
        }),
      });
    }
  );

  await page.route('https://e2e-logo.invalid/**', async (route) => {
    const reqUrl = route.request().url();
    if (goodUrls.has(reqUrl)) {
      return route.fulfill({
        status: 200,
        contentType: 'image/png',
        body: TINY_PNG,
      });
    }
    if (badUrls.has(reqUrl)) {
      return route.fulfill({ status: 403, body: 'Forbidden' });
    }
    return route.abort();
  });

  // Case (a1): replace an old-format cache entry with a valid server link.
  const deadOldUrl = 'https://e2e-logo.invalid/dead-old.png';
  const freshUrlA1 = 'https://e2e-logo.invalid/fresh-a1.png';
  badUrls.add(deadOldUrl);
  goodUrls.add(freshUrlA1);
  nextUrls = [freshUrlA1];
  branchDetailsRequests = 0;

  await page.evaluate(
    ({ key, gymName, logoUrl }) => {
      sessionStorage.setItem(
        key,
        JSON.stringify({ gymName, slogan: '', hasLogo: true, logoUrl })
      );
    },
    { key: cacheKey, gymName: shared.gymName, logoUrl: deadOldUrl }
  );

  await page.reload();
  const desktopLogo = page.getByTestId('sidebar-logo');
  await expect(desktopLogo).toBeVisible();
  await expect(desktopLogo).toHaveAttribute('src', freshUrlA1);
  await expect
    .poll(() => desktopLogo.evaluate((img) => img.complete && img.naturalWidth > 0))
    .toBe(true);
  expect(branchDetailsRequests).toBe(1);

  // Case (a2): replace a 21-minute-old cache entry with a valid server link.
  const deadAgedUrl = 'https://e2e-logo.invalid/dead-aged.png';
  const freshUrlA2 = 'https://e2e-logo.invalid/fresh-a2.png';
  badUrls.add(deadAgedUrl);
  goodUrls.add(freshUrlA2);
  nextUrls = [freshUrlA2];
  branchDetailsRequests = 0;

  await page.evaluate(
    ({ key, gymName, logoUrl }) => {
      sessionStorage.setItem(
        key,
        JSON.stringify({
          savedAt: Date.now() - 21 * 60 * 1000,
          data: { gymName, slogan: '', hasLogo: true, logoUrl },
        })
      );
    },
    { key: cacheKey, gymName: shared.gymName, logoUrl: deadAgedUrl }
  );

  await page.reload();
  await expect(desktopLogo).toBeVisible();
  await expect(desktopLogo).toHaveAttribute('src', freshUrlA2);
  await expect
    .poll(() => desktopLogo.evaluate((img) => img.complete && img.naturalWidth > 0))
    .toBe(true);
  expect(branchDetailsRequests).toBe(1);

  // Case (b): retry once when the first logo link fails and the second succeeds.
  const badUrlB1 = 'https://e2e-logo.invalid/bad-b1.png';
  const goodUrlB2 = 'https://e2e-logo.invalid/good-b2.png';
  badUrls.add(badUrlB1);
  goodUrls.add(goodUrlB2);
  nextUrls = [badUrlB1, goodUrlB2];
  branchDetailsRequests = 0;

  await page.evaluate(() => {
    for (const k of Object.keys(sessionStorage)) {
      if (k.startsWith('ezt_cache_')) sessionStorage.removeItem(k);
    }
  });

  await page.reload();
  await expect(desktopLogo).toBeVisible();
  await expect(desktopLogo).toHaveAttribute('src', goodUrlB2);
  await expect
    .poll(() => desktopLogo.evaluate((img) => img.complete && img.naturalWidth > 0))
    .toBe(true);
  expect(branchDetailsRequests).toBeLessThanOrEqual(2);
  expect(branchDetailsRequests).toBe(2);

  // Case (c): show the gym name and stop requests when all logo links fail.
  const badUrlC1 = 'https://e2e-logo.invalid/bad-c1.png';
  const badUrlC2 = 'https://e2e-logo.invalid/bad-c2.png';
  const extraUrlC3 = 'https://e2e-logo.invalid/bad-c3.png';
  badUrls.add(badUrlC1);
  badUrls.add(badUrlC2);
  badUrls.add(extraUrlC3);
  nextUrls = [badUrlC1, badUrlC2, extraUrlC3];
  branchDetailsRequests = 0;

  await page.evaluate(() => {
    for (const k of Object.keys(sessionStorage)) {
      if (k.startsWith('ezt_cache_')) sessionStorage.removeItem(k);
    }
  });

  await page.reload();
  await expect(page.locator('aside h1')).toHaveText(shared.gymName);
  await expect(desktopLogo).toHaveCount(0);
  await page.waitForTimeout(500);
  expect(branchDetailsRequests).toBe(2);

  // Verify the mobile sidebar logo also loads without errors.
  const mobileUrl = 'https://e2e-logo.invalid/mobile-ok.png';
  goodUrls.add(mobileUrl);
  nextUrls = [mobileUrl];
  branchDetailsRequests = 0;

  await page.evaluate(() => {
    for (const k of Object.keys(sessionStorage)) {
      if (k.startsWith('ezt_cache_')) sessionStorage.removeItem(k);
    }
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.getByRole('button', { name: 'Open menu' }).click();
  const mobileLogo = page.getByTestId('mobile-sidebar-logo');
  await expect(mobileLogo).toBeVisible();
  await expect(mobileLogo).toHaveAttribute('src', mobileUrl);
  await expect
    .poll(() => mobileLogo.evaluate((img) => img.complete && img.naturalWidth > 0))
    .toBe(true);
  expect(branchDetailsRequests).toBe(1);

  expect(pageErrors).toEqual([]);
});
