// E2E tests for My Account and Staff access rules.
const { test, expect } = require('@playwright/test');
const {
  API_URL,
  OTP_CODE,
  randomId,
  seedSignupOtp,
  createOwner,
  ownerAuthHeaders,
  loginOwnerUi,
} = require('./helpers');

test.describe.serial('My Account and Staff access rules', () => {
  let owner;
  let currentPassword;
  let newPassword;
  let renamedUsername;
  let updatedEmail;
  let managerCreds;
  let staffCreds;

  test.beforeAll(async ({ request }) => {
    owner = await createOwner(request, 'acct');
    currentPassword = owner.password;
    newPassword = `NewPass_${randomId()}1A`;
    renamedUsername = `e2e_owner_${randomId()}`.toLowerCase();
    updatedEmail = `updated.${randomId()}@e2e.example.com`.toLowerCase();
    managerCreds = {
      username: `e2e_mgr_${randomId()}`.toLowerCase(),
      password: `MgrPass_${randomId()}1A`,
    };
    staffCreds = {
      username: `e2e_staff_${randomId()}`.toLowerCase(),
      password: `StaffPass_${randomId()}1A`,
    };
  });

  test('owner changes password, stays signed in, and logs in with new password', async ({ page }) => {
    await loginOwnerUi(page, owner, currentPassword);

    await page.locator('aside').getByRole('button', { name: 'My Account' }).click();
    await expect(page.getByTestId('my-account-page')).toBeVisible();
    await expect(page.getByTestId('profile-username')).toHaveText(owner.username);

    // Open the Password page. Email and username forms must not be visible.
    await page.getByTestId('account-row-password').click();
    await expect(page.getByTestId('password-form')).toBeVisible();
    await expect(page.getByTestId('email-form')).not.toBeVisible();
    await expect(page.getByTestId('username-form')).not.toBeVisible();

    // Wrong current password must show an error and keep the session signed in.
    await page.locator('#account-current-password').fill('WrongPass123');
    await page.locator('#account-new-password').fill(newPassword);
    await page.locator('#account-confirm-password').fill(newPassword);
    await page.getByTestId('password-form').getByRole('button', { name: 'Change password' }).click();
    await expect(page.getByTestId('password-error')).toBeVisible();
    await expect(page).toHaveURL(/\/webapp/);

    // Correct current password rotates tokens, returns to the list, and shows status.
    await page.locator('#account-current-password').fill(currentPassword);
    await page.locator('#account-new-password').fill(newPassword);
    await page.locator('#account-confirm-password').fill(newPassword);
    await page.getByTestId('password-form').getByRole('button', { name: 'Change password' }).click();
    await expect(page.getByTestId('password-success')).toBeVisible();

    // Reopen Password page to confirm password fields are cleared.
    await page.getByTestId('account-row-password').click();
    await expect(page.locator('#account-current-password')).toHaveValue('');
    await expect(page.locator('#account-new-password')).toHaveValue('');
    await expect(page.locator('#account-confirm-password')).toHaveValue('');
    await page.getByTestId('account-back').click();

    // Reload to confirm stored tokens keep the user signed in.
    await page.reload();
    await expect(page).toHaveURL(/\/webapp/);
    await expect(page.getByTestId('profile-card')).toBeVisible();

    currentPassword = newPassword;
    owner.password = newPassword;

    await page.locator('aside').getByRole('button', { name: 'Log Out' }).click();
    await expect(page).toHaveURL(/\/login/);

    await loginOwnerUi(page, owner, currentPassword);
  });

  test('owner changes username and email with seeded OTP', async ({ page }) => {
    await loginOwnerUi(page, owner, currentPassword);
    await page.locator('aside').getByRole('button', { name: 'My Account' }).click();
    await expect(page.getByTestId('my-account-page')).toBeVisible();

    // Change username.
    await page.getByTestId('account-row-username').click();
    await page.locator('#account-new-username').fill(renamedUsername);
    await page.locator('#account-username-password').fill(currentPassword);
    await page.getByTestId('username-form').getByRole('button', { name: 'Change username' }).click();
    await expect(page.getByTestId('username-success')).toBeVisible();
    await expect(page.getByTestId('profile-username')).toHaveText(renamedUsername);
    owner.username = renamedUsername;

    // Request email change OTP, seed OTP in DB, and confirm email.
    await page.getByTestId('account-row-email').click();
    await page.locator('#account-new-email').fill(updatedEmail);
    await page.locator('#account-email-password').fill(currentPassword);
    await page.getByTestId('email-form').getByRole('button', { name: 'Send email verification code' }).click();
    await expect(page.getByTestId('email-otp-form')).toBeVisible();

    seedSignupOtp(updatedEmail);
    await page.locator('#account-email-otp').fill(OTP_CODE);
    await page.getByTestId('email-otp-form').getByRole('button', { name: 'Confirm new email' }).click();
    await expect(page.getByTestId('email-success')).toBeVisible();
    await expect(page.getByTestId('profile-email')).toHaveText(updatedEmail);
    owner.email = updatedEmail;
  });

  test('staff list shows owner row without edit or archive actions, and manager adds staff', async ({ page, request }) => {
    // Owner inspects Staff list first.
    await loginOwnerUi(page, owner, currentPassword);
    await page.locator('aside').getByRole('button', { name: 'Staff' }).click();
    await page.locator('aside').getByRole('button', { name: 'All Staff' }).click();

    const firstRow = page.locator('tbody tr').first();
    await expect(firstRow).toHaveAttribute('data-testid', 'staff-primary-owner-row');
    await expect(firstRow.getByTestId('primary-owner-badge')).toHaveText('Owner');
    await expect(firstRow.getByRole('button', { name: 'My Account' })).toBeVisible();
    await expect(firstRow.getByRole('button', { name: /^Edit / })).toHaveCount(0);
    await expect(firstRow.getByRole('button', { name: /^Archive / })).toHaveCount(0);
    await expect(firstRow.getByRole('button', { name: /^Select / })).toHaveCount(0);

    // Create a MANAGER via API so the manager can sign in and add a STAFF user.
    const headers = await ownerAuthHeaders(request, owner);
    const branchesRes = await request.get(`${API_URL}/api/branch-details/all`, { headers });
    expect(branchesRes.status()).toBe(200);
    const branches = await branchesRes.json();
    const branchIds = Array.isArray(branches) && branches.length > 0 ? [branches[0].id] : [];

    const createMgrRes = await request.post(`${API_URL}/api/staff`, {
      headers,
      data: {
        username: managerCreds.username,
        password: managerCreds.password,
        role: 'MANAGER',
        permissions: [],
        branchIds,
      },
    });
    expect(createMgrRes.status(), `create manager: ${await createMgrRes.text()}`).toBe(201);

    // Sign out owner and sign in as MANAGER.
    await page.locator('aside').getByRole('button', { name: 'Log Out' }).click();
    await expect(page).toHaveURL(/\/login/);

    await loginOwnerUi(page, managerCreds, managerCreds.password);
    await page.locator('aside').getByRole('button', { name: 'Staff' }).click();
    await page.locator('aside').getByRole('button', { name: 'All Staff' }).click();

    const mgrViewOwnerRow = page.getByTestId('staff-primary-owner-row');
    await expect(mgrViewOwnerRow).toBeVisible();
    await expect(mgrViewOwnerRow.getByRole('button', { name: /^Edit / })).toHaveCount(0);
    await expect(mgrViewOwnerRow.getByRole('button', { name: /^Archive / })).toHaveCount(0);
    await expect(mgrViewOwnerRow.getByRole('button', { name: 'My Account' })).toHaveCount(0);

    // Manager adds a STAFF user through the UI.
    await page.getByRole('button', { name: 'Add Staff Member' }).click();
    await page.getByPlaceholder('Enter username').fill(staffCreds.username);
    await page.getByPlaceholder('••••••••').fill(staffCreds.password);
    await page.getByRole('button', { name: 'Create Staff' }).click();

    await expect(page.getByTestId(`staff-row-${staffCreds.username}`)).toBeVisible();
  });

  test('STAFF user sees only the password form and no Staff menu', async ({ page }) => {
    await loginOwnerUi(page, staffCreds, staffCreds.password);

    await expect(page.locator('aside').getByRole('button', { name: 'Staff' })).toHaveCount(0);

    await page.locator('aside').getByRole('button', { name: 'My Account' }).click();
    await expect(page.getByTestId('my-account-page')).toBeVisible();
    await expect(page.getByTestId('profile-card')).toBeVisible();
    await expect(page.getByText('Ask the owner or a manager to change your username or email.')).toBeVisible();
    await expect(page.getByTestId('account-row-gym-name')).toHaveCount(0);

    await page.getByTestId('account-row-password').click();
    await expect(page.getByTestId('password-form')).toBeVisible();
    await expect(page.getByTestId('gym-name-form')).toHaveCount(0);
    await expect(page.getByTestId('username-form')).toHaveCount(0);
    await expect(page.getByTestId('email-form')).toHaveCount(0);
  });
});
