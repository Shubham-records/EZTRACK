// Shared helpers for the EZTRACK Playwright specs.
// Setup goes through the API wherever the UI is not the thing under test.
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { expect } = require('@playwright/test');

const BASE_URL = process.env.E2E_BASE_URL || 'http://localhost:9130';
const API_URL = process.env.E2E_API_URL || 'http://localhost:9100';
const DATABASE_URL = process.env.E2E_DATABASE_URL || 'postgresql://ez:ez@localhost:5432/eztrack_e2e_sa';
const PSQL = process.env.E2E_PSQL || 'psql';
const SA_USERNAME = process.env.E2E_SA_USERNAME || 'superadmin';
const SA_PASSWORD = process.env.E2E_SA_PASSWORD || 'SuperPass12345';

// Signup OTP is never emailed in the local stack (email keys blank), so specs
// seed a known code: the OTP row's bcrypt hash is replaced with bcrypt("123456").
const OTP_CODE = '123456';
const OTP_BCRYPT_HASH = '$2b$12$gpRW5gbb5jCszmq4ilzObO7LcbbfQXlnVNJqWRdQaWhVErptXFz3y';
const OWNER_PASSWORD = 'OwnerPass123';

const STATE_FILE = path.join(os.tmpdir(), 'eztrack-e2e-state.json');

function randomId() {
  return crypto.randomBytes(4).toString('hex');
}

// Letters only (member names allow letters and spaces only).
function randomLetters(len = 8) {
  const alpha = 'abcdefghijklmnopqrstuvwxyz';
  let out = '';
  const bytes = crypto.randomBytes(len);
  for (let i = 0; i < len; i += 1) out += alpha[bytes[i] % alpha.length];
  return out.charAt(0).toUpperCase() + out.slice(1);
}

function readState() {
  return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
}

function writeState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

/** Point the OTP row for this email at the known test code (throwaway DB only). */
function seedSignupOtp(email) {
  const sql = `UPDATE "OTPStore" SET "otpHash" = '${OTP_BCRYPT_HASH}' WHERE email = '${email}' AND "tokenType" = 'otp';`;
  execFileSync(PSQL, [DATABASE_URL, '-v', 'ON_ERROR_STOP=1', '-q', '-c', sql], { stdio: 'pipe' });
}

/**
 * Create a gym owner through the public signup API (request OTP, seed it, verify).
 * Returns the credentials. Anonymous signup/OTP calls are rate limited per IP
 * (5/minute), so call this sparingly.
 */
async function createOwner(request, label = 'owner') {
  const id = randomId();
  const owner = {
    username: `e2e_${label}_${id}`.replace(/-/g, '_').toLowerCase(),
    password: OWNER_PASSWORD,
    gymName: `E2E Gym ${randomLetters(6)} ${id}`,
    email: `${label}.${id}@e2e.example.com`.toLowerCase(),
  };
  const otpRes = await request.post(`${API_URL}/api/auth/request_signup_otp`, {
    data: { identifier: owner.email },
  });
  expect(otpRes.status(), 'request_signup_otp').toBe(200);
  const { otp_token: otpToken } = await otpRes.json();
  seedSignupOtp(owner.email);
  const signupRes = await request.post(`${API_URL}/api/auth/signup`, {
    data: {
      username: owner.username,
      password: owner.password,
      GYMNAME: owner.gymName,
      EMAILID: owner.email,
      otp: OTP_CODE,
      otp_token: otpToken,
    },
  });
  expect(signupRes.status(), `signup: ${await signupRes.text()}`).toBe(201);
  return owner;
}

/** Owner login through the API. Returns the bearer access token. */
async function ownerApiToken(request, owner) {
  const res = await request.post(`${API_URL}/api/auth/login`, {
    data: { identifier: owner.username, password: owner.password },
  });
  expect(res.status(), 'owner login').toBe(200);
  return (await res.json()).access_token;
}

/**
 * Owner login through the API, returning headers for state-changing calls: the bearer token plus
 * the X-CSRF-Token the backend requires on POST/PUT/PATCH/DELETE (the login cookie is kept by `request`).
 */
async function ownerAuthHeaders(request, owner) {
  const res = await request.post(`${API_URL}/api/auth/login`, {
    data: { identifier: owner.username, password: owner.password },
  });
  expect(res.status(), 'owner login').toBe(200);
  const body = await res.json();
  return { Authorization: `Bearer ${body.access_token}`, 'X-CSRF-Token': body.csrf_token };
}

/** Superadmin login through the API. Returns the bearer token (30 min). */
async function superadminToken(request, password = SA_PASSWORD) {
  const res = await request.post(`${API_URL}/api/auth/login`, {
    data: { identifier: SA_USERNAME, password, client: 'web' },
  });
  expect(res.status(), 'superadmin login').toBe(200);
  return (await res.json()).access_token;
}

/** Put a superadmin token where the app reads it, only when no token is stored yet. */
async function injectSuperadmin(page, token) {
  await page.addInitScript((t) => {
    try {
      if (!window.localStorage.getItem('ezt_access_token')) {
        window.localStorage.setItem('ezt_access_token', t);
        const part = t.split('.')[1];
        const base64 = part.replace(/-/g, '+').replace(/_/g, '/');
        const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
        const payload = JSON.parse(atob(padded));
        window.localStorage.setItem('eztracker_jwt_access_control_token', String((payload.exp || 0) * 1000));
      }
    } catch (_) { /* ignore */ }
  }, token);
}

/** Superadmin login through the shared login form. */
async function loginSuperadminUi(page, password = SA_PASSWORD) {
  await page.goto('/login');
  await page.getByPlaceholder('admin or you@example.com').fill(SA_USERNAME);
  await page.getByPlaceholder('••••••••').fill(password);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/\/superadmin$/, { timeout: 60_000 });
  await expect(page.getByRole('heading', { name: 'Platform Dashboard' })).toBeVisible();
}

/** Make the stored access token old, so that the next call must refresh the session. */
async function expireAccessToken(page) {
  return page.evaluate(() => {
    const parts = window.localStorage.getItem('ezt_access_token').split('.');
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(atob(base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=')));
    payload.exp = Math.floor(Date.now() / 1000) - 60;
    const encoded = btoa(JSON.stringify(payload)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const expired = `${parts[0]}.${encoded}.${parts[2]}`;
    window.localStorage.setItem('ezt_access_token', expired);
    window.localStorage.setItem('eztracker_jwt_access_control_token', String(payload.exp * 1000));
    return expired;
  });
}

/** Gym owner login through the gym app login form. */
async function loginOwnerUi(page, owner, password = owner.password) {
  await page.goto('/login');
  await page.getByPlaceholder('admin or you@example.com').fill(owner.username);
  await page.getByPlaceholder('••••••••').fill(password);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/\/webapp/, { timeout: 60_000 });
}

/** Read platform maintenance state (public endpoint). */
async function getMaintenance(request) {
  const res = await request.get(`${API_URL}/api/public/maintenance`);
  expect(res.status()).toBe(200);
  return res.json();
}

/** Write platform maintenance state (superadmin token). */
async function putMaintenance(request, token, value) {
  const res = await request.put(`${API_URL}/api/superadmin/settings/maintenance`, {
    headers: { Authorization: `Bearer ${token}` },
    data: { value },
  });
  expect(res.status(), `put maintenance: ${await res.text()}`).toBe(200);
}

const INACTIVE_MAINTENANCE = {
  noticeActive: false,
  noticeMessage: '',
  noticeStartsAt: null,
  noticeEndsAt: null,
  restrictActive: false,
  restrictMessage: '',
  restrictStartsAt: null,
  restrictEndsAt: null,
};

/** Local (browser-zone) value for a datetime-local input, offset from now in minutes. */
function localDateTime(offsetMinutes) {
  const d = new Date(Date.now() + offsetMinutes * 60_000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Date (YYYY-MM-DD, local) for a day offset from today. */
function localDate(offsetDays) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Find a gym by name through the superadmin gyms API and return its id. */
async function findGymId(request, token, gymName) {
  const res = await request.get(`${API_URL}/api/superadmin/gyms?q=${encodeURIComponent(gymName)}&page_size=100`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(res.status()).toBe(200);
  const body = await res.json();
  const items = body.items || body.data || body.gyms || [];
  const hit = items.find((g) => g.gymname === gymName || g.name === gymName || g.gymName === gymName);
  expect(hit, `gym ${gymName} listed by superadmin API`).toBeTruthy();
  return hit.id;
}

module.exports = {
  BASE_URL,
  API_URL,
  SA_USERNAME,
  SA_PASSWORD,
  OTP_CODE,
  OWNER_PASSWORD,
  STATE_FILE,
  INACTIVE_MAINTENANCE,
  randomId,
  randomLetters,
  readState,
  writeState,
  seedSignupOtp,
  createOwner,
  ownerApiToken,
  ownerAuthHeaders,
  superadminToken,
  injectSuperadmin,
  loginSuperadminUi,
  expireAccessToken,
  loginOwnerUi,
  getMaintenance,
  putMaintenance,
  localDateTime,
  localDate,
  findGymId,
};
