// Playwright Test config for the EZTRACK web app (gym app + website + superadmin).
// Servers are NOT started by this config: run the backend and `next dev` yourself
// (see CLAUDE.md "Running locally") and point the specs at them via env:
//   E2E_BASE_URL  web app origin   (default http://localhost:9130)
//   E2E_API_URL   backend origin   (default http://localhost:9100)
//   E2E_DATABASE_URL  throwaway Postgres used to seed the OTP for signup (default local eztrack_e2e_sa)
//   E2E_PSQL      psql binary      (default "psql")
//   E2E_SA_PASSWORD  superadmin password (default SuperPass12345)
const { defineConfig } = require('@playwright/test');

module.exports = defineConfig({
  testDir: './tests/e2e',
  testMatch: /.*\.spec\.js/,
  // Specs share global platform state (maintenance banners, plans, reminders) and
  // the backend rate-limits anonymous signup/login per IP, so run one at a time.
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 150_000,
  expect: { timeout: 20_000 },
  globalSetup: require.resolve('./tests/e2e/global-setup.js'),
  reporter: [['list']],
  use: {
    baseURL: process.env.E2E_BASE_URL || 'http://localhost:9130',
    viewport: { width: 1366, height: 900 },
    // Fail fast on a locator that does not resolve instead of waiting for the whole test timeout.
    actionTimeout: 20_000,
    navigationTimeout: 90_000,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
