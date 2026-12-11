// Check (a): website signup creates a gym; the owner logs in and sees the trial banner.
const { test, expect } = require('@playwright/test');
const { randomId, seedSignupOtp, OTP_CODE, OWNER_PASSWORD, loginOwnerUi } = require('./helpers');

test('website signup creates a gym and the gym app shows the trial banner', async ({ page }) => {
  const id = randomId();
  const owner = {
    username: `e2e_signup_${id}`,
    password: OWNER_PASSWORD,
    gymName: `E2E Signup Gym ${id}`,
    email: `signup.${id}@e2e.example.com`,
  };

  await page.goto('/Signup');
  await page.getByPlaceholder('The Iron Temple').fill(owner.gymName);
  await page.getByPlaceholder('contact@gym.com').fill(owner.email);
  await page.getByPlaceholder('admin_iron').fill(owner.username);
  await page.getByPlaceholder('••••••••').fill(owner.password);
  await page.getByRole('button', { name: 'Start Free Trial' }).click();

  // The OTP is not emailed in the local stack; seed the known code for this row.
  await expect(page.getByRole('heading', { name: 'Verify Your Email' })).toBeVisible();
  seedSignupOtp(owner.email);
  await page.getByPlaceholder('123456').fill(OTP_CODE);
  await page.getByRole('button', { name: 'Verify & Register' }).click();

  await expect(page).toHaveURL(/\/login/);
  await loginOwnerUi(page, owner);

  await expect(page.getByTestId('access-banner-trial')).toContainText(/Free trial: \d+ days left/);
});
