// Check (b): superadmin login (UI), dashboard numbers, gyms list, owner-email lookup, gym detail.
const { test, expect } = require('@playwright/test');
const { readState, loginSuperadminUi } = require('./helpers');

test.describe('superadmin console', () => {
  test('login, dashboard, gyms list, lookup by owner email and gym detail', async ({ page }) => {
    const { shared } = readState();

    await loginSuperadminUi(page);

    // Dashboard: at least the shared gym is counted.
    // Labels are rendered uppercase via CSS; match the card by its text regardless of case.
    await expect(page.getByText(/^total gyms$/i)).toBeVisible();
    await expect(page.getByText(/^total gyms$/i).locator('xpath=following::p[1]')).toHaveText(/^[1-9]\d*$/);

    // Gyms list shows the shared gym by name.
    await page.getByRole('link', { name: 'Gyms', exact: true }).click();
    await expect(page).toHaveURL(/\/superadmin\/gyms/);
    await page.getByPlaceholder('Search gym name, owner email, or username...').fill(shared.gymName);
    await expect(page.getByRole('link', { name: shared.gymName })).toBeVisible();

    // Identity lookup by exact owner email.
    await page.getByPlaceholder('Exact username or email (owner or staff)...').fill(shared.email);
    await page.getByRole('button', { name: 'Lookup' }).click();
    await expect(page.getByText(shared.username, { exact: true })).toBeVisible();
    await expect(page.getByText(`${shared.email} · Gym: ${shared.gymName}`)).toBeVisible();

    // Gym detail page.
    await page.getByRole('link', { name: shared.gymName }).click();
    await expect(page).toHaveURL(/\/superadmin\/gym\?id=/);
    await expect(page.getByRole('heading', { name: shared.gymName, level: 1 })).toBeVisible();
    await expect(page.getByText(shared.email, { exact: true })).toBeVisible();
  });
});
