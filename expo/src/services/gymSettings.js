import { useEffect, useState } from 'react';
import { api } from './api';
import { BILLING_CACHE_KEYS, saveBillingCache, loadBillingCache } from './billingCache';
import { loadFinanceCache } from './financeCache';
import { getStoredAuthScope } from './httpClient';

// One way to get the gym settings: the server, else the copy saved on the phone.
// The backend owns the setting defaults. Do not add defaults here.

export const SETTINGS_NEEDED_TEXT = 'Connect to the internet once to load the gym settings.';
export const SETTINGS_LOADING_TEXT = 'Gym settings are loading. Try again in a moment.';

// Older app versions also saved a copy for the invoice PDF.
const OLD_PDF_SETTINGS_KEY = 'pdf_gym_settings';

// The longest wait for the settings and the plan prices.
export const LOAD_LIMIT_MS = 8000;
export const PRICES_FAILED_TEXT = 'Plan prices did not load. Connect to the internet and try again.';

const NEEDED_LABELS = {
  admissionExpiryDays: 'Admission Expiry days',
  readmissionDiscount: 'Readmission Discount',
};

const isSettings = (data) =>
  Boolean(data) && typeof data === 'object' && !Array.isArray(data) && Object.keys(data).length > 0;

/** A whole number of 1 or more, else null (unknown). */
export const minOne = (value) => {
  const n = parseInt(value, 10);
  return n >= 1 ? n : null;
};

/** A number of 0 or more, else null (unknown). */
export const zeroOk = (value) => {
  const n = parseFloat(value);
  return n >= 0 ? n : null;
};

/** The values that a bill uses. Returns null when there are no settings. */
export function billSettings(raw) {
  if (!isSettings(raw)) return null;
  return {
    // A fee of null was always 0.
    admissionFee: parseFloat(raw.admissionFee) || 0,
    reAdmissionFee: parseFloat(raw.reAdmissionFee) || 0,
    readmissionDiscount: zeroOk(raw.readmissionDiscount),
    admissionExpiryDays: minOne(raw.admissionExpiryDays),
    enablePersonalTraining: Boolean(raw.enablePersonalTraining),
  };
}

/** The text that says why a bill cannot be made, else ''. `needs` lists the values of this bill. */
export function settingsBlockText(settings, fromCache, needs = []) {
  if (!settings) return SETTINGS_NEEDED_TEXT;
  const missing = needs.find((key) => settings[key] === null || settings[key] === undefined);
  if (!missing) return '';
  return fromCache
    ? SETTINGS_NEEDED_TEXT
    : `Set ${NEEDED_LABELS[missing]} in Settings > General. Then try again.`;
}

/** The invoice prefix of the gym, else null (unknown). */
export const invoicePrefixOf = (settings) =>
  typeof settings?.invoicePrefix === 'string' ? settings.invoicePrefix : null;

/** The low stock limit of a product: its own value, else the gym value, else null. */
export const lowStockLimit = (product, settings) =>
  minOne(product?.StockThreshold) ?? minOne(settings?.lowStockThreshold);

const currentGymId = async () => (await getStoredAuthScope())?.gymId ?? null;

/**
 * GET with a wait limit. Returns null when the limit ends first.
 * `save(data, gymId)` gets a good answer, also a late one. It must only write the saved copy.
 * A request can be sent again with the token of the next login. Then the answer is for that gym,
 * so `save` runs only when the gym is the same as at the start.
 */
export function getWithLimit(url, { save, gymId, timeoutMs = LOAD_LIMIT_MS, ...options } = {}) {
  let timer;
  const startGym = gymId ? Promise.resolve(String(gymId)) : currentGymId();
  const saveForSameGym = async (data) => {
    const [before, now] = await Promise.all([startGym, currentGymId()]);
    if (before && String(before) === String(now)) await save(data, String(before));
  };
  const request = api
    .get(url, { ...options, timeoutMs })
    .then((res) => {
      if (save && res?.ok && res.data && typeof res.data === 'object') {
        saveForSameGym(res.data).catch(() => {});
      }
      return res;
    })
    .catch(() => null);
  // The client timeout does not cover the response body or a token refresh.
  const limit = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  return Promise.race([request, limit]).finally(() => clearTimeout(timer));
}

/** The newest copy saved on the phone, or null. */
export async function loadSavedSettings(gymId = null) {
  const copies = await Promise.all([
    loadBillingCache(BILLING_CACHE_KEYS.GYM_SETTINGS, gymId),
    loadFinanceCache(OLD_PDF_SETTINGS_KEY, gymId),
  ]);
  const newest = copies
    .filter((copy) => isSettings(copy?.data))
    .sort((a, b) => String(b.savedAt || '').localeCompare(String(a.savedAt || '')))[0];
  return newest ? newest.data : null;
}

/** Returns { settings, fromCache }. `settings` is null when there is no server and no saved copy. */
export async function loadGymSettings({ gymId = null, timeoutMs } = {}) {
  const res = await getWithLimit('/api/settings', {
    skipOfflineQueue: true,
    timeoutMs,
    gymId,
    save: (data, gym) =>
      isSettings(data) && saveBillingCache(BILLING_CACHE_KEYS.GYM_SETTINGS, data, gym),
  });
  if (res?.ok && isSettings(res.data)) {
    return { settings: res.data, fromCache: false };
  }
  const saved = await loadSavedSettings(gymId);
  return { settings: saved, fromCache: Boolean(saved) };
}

/** The settings for screens that only show data. Null until they are known. */
export function useGymSettings(gymId, refreshKey) {
  const [settings, setSettings] = useState(null);
  useEffect(() => {
    let cancelled = false;
    loadGymSettings({ gymId })
      .then((result) => {
        if (!cancelled && result.settings) setSettings(result.settings);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [gymId, refreshKey]);
  return settings;
}
