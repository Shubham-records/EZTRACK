import { getAuthHeaders } from '@/lib/api';
import { isValid, parse, parseISO } from 'date-fns';
import { useRef } from 'react';

/**
 * Stop a second client lookup from the ID field. A lookup fills the form again,
 * so it removes the values that the user typed after the first lookup.
 */
export function useLookupGuard() {
  const busy = useRef(null);
  const loaded = useRef(null);
  return {
    // Enter and Search can read again. A blur cannot.
    start: (number, fromBlur) => {
      if (busy.current === number || (fromBlur && loaded.current === number)) return false;
      busy.current = number;
      return true;
    },
    end: (number, found) => {
      busy.current = null;
      loaded.current = found ? number : null;
    },
    reset: () => { loaded.current = null; },
  };
}

/** Parse a date from the API (dd/MM/yyyy or ISO). Return null if it is not a date. */
export function parseApiDate(value) {
  if (!value) return null;
  const text = String(value);
  // Do not use new Date(): it reads 05/03/2026 as month/day and rejects 31/12/2026.
  const date = /^\d{2}\/\d{2}\/\d{4}$/.test(text) ? parse(text, 'dd/MM/yyyy', new Date()) : parseISO(text);
  return isValid(date) ? date : null;
}

// ── Shared fetch helper ────────────────────────────────────────────────────────
export async function fetchJson(url) {
  const res = await fetch(url);
  if (!res.ok) return null;
  return res.json();
}

// ── Validation ─────────────────────────────────────────────────────────────────
export function validateContactFields(data) {
  const phoneRegex = /^[0-9]{10}$/;
  if (data.Mobile && !phoneRegex.test(data.Mobile)) {
    throw new Error('Mobile number must be exactly 10 digits.');
  }
  if (data.Whatsapp && !phoneRegex.test(data.Whatsapp)) {
    throw new Error('WhatsApp number must be exactly 10 digits.');
  }
  if (data.Aadhaar && !/^[0-9]{12}$/.test(data.Aadhaar)) {
    throw new Error('Aadhaar must be exactly 12 digits.');
  }
}

/**
 * Change stored contact values to the form format, for a member lookup.
 * The server sends phones as +91XXXXXXXXXX and can mask the Aadhaar number.
 * The server does not change the Aadhaar number when the value is empty.
 */
export function toFormContact(data) {
  const phone = (value) => (value ? String(value).replace(/^\+91(?=\d{10}$)/, '') : value);
  return {
    ...data,
    Mobile: phone(data.Mobile),
    Whatsapp: phone(data.Whatsapp),
    Aadhaar: /^[0-9]{12}$/.test(data.Aadhaar || '') ? data.Aadhaar : '',
  };
}

// ── Pricing / settings loader ──────────────────────────────────────────────────
export async function loadPricingAndSettings() {
  try {
    const token = localStorage.getItem('eztracker_jwt_access_control_token');
    if (!token) return {};

    // Use api.get() instead of bare fetchJson() so Authorization header is included
    // and automatic token refresh is applied — fixes 401 Unauthorized on Gym Plans
    const { api: apiClient } = await import('@/lib/api');
    const [pricingRes, settingsRes, ptRes] = await Promise.all([
      apiClient.get('/api/settings/pricing/member-matrix'),
      apiClient.get('/api/settings'),
      apiClient.get('/api/settings/pricing/pt-matrix'),
    ]);

    // Without the settings and the prices, a bill would use guessed amounts.
    if (!pricingRes.ok || !settingsRes.ok || !settingsRes.data) return {};

    const pricingMatrix = pricingRes.data || {};
    const ptPricingMatrix = ptRes.ok ? (ptRes.data || {}) : {};
    const settings = settingsRes.data;
    if (settings.dateFormat) settings.dateFormat = settings.dateFormat.replace(/D/g, 'd').replace(/Y/g, 'y');

    return {
      pricingMatrix,
      plans: Object.keys(pricingMatrix),
      ptPricingMatrix,
      ptPlans: Object.keys(ptPricingMatrix),
      settings,
    };
  } catch (err) {
    console.error('Failed to load pricing/settings', err);
    return {};
  }
}

/** Give the gym settings. If they are missing, load them one more time. Throw if that fails. */
export async function requireGymSettings(current) {
  if (current && Object.keys(current).length > 0) return current;
  const { api: apiClient } = await import('@/lib/api');
  const res = await apiClient.get('/api/settings', { skipCache: true });
  if (res.ok && res.data) return res.data;
  throw new Error(SETTINGS_LOAD_ERROR);
}

export const SETTINGS_LOAD_ERROR = 'Could not load the gym settings. Try again.';

// ── Pricing calculators ────────────────────────────────────────────────────────
export function computeBasePrice(formData, pricingMatrix) {
  if (!formData || !formData.PlanType || !formData.PlanPeriod || !pricingMatrix) return 0;
  const cfg = pricingMatrix[formData.PlanType]?.[formData.PlanPeriod];
  return cfg && cfg.price ? parseFloat(cfg.price) || 0 : 0;
}

export function computePtAmount(formData, ptPricingMatrix) {
  if (!formData || !formData.ptPlanType || !formData.PlanPeriod || !ptPricingMatrix) return 0;
  const cfg = ptPricingMatrix[formData.ptPlanType]?.[formData.PlanPeriod];
  return cfg && cfg.price ? parseFloat(cfg.price) || 0 : 0;
}

export function computeTotal(formData, pricingMatrix, ptPricingMatrix, options = {}) {
  const base = computeBasePrice(formData, pricingMatrix);
  const admission = options.applyAdmissionFee ? (parseFloat(formData.admissionPrice) || 0) : 0;
  const extra = parseFloat(formData.extraAmount) || 0;
  const pt = formData.ptPlanType ? (parseFloat(formData.ptAmount) || computePtAmount(formData, ptPricingMatrix)) : 0;
  const total = base + admission + extra + pt;
  return { base, admission, extra, pt, total };
}

/**
 * Build price breakup rows and discount totals matching backend create_membership_invoice.
 */
export function buildMembershipInvoiceItems({
  planType = '',
  planPeriod = '',
  planListPrice = 0,
  admissionFee = 0,
  isReAdmission = false,
  extraAmount = 0,
  ptPlanType = '',
  ptPlanPeriod = '',
  ptAmount = 0,
  total = 0,
}) {
  const listPrice = parseFloat(planListPrice) || 0;
  const admFee = parseFloat(admissionFee) || 0;
  const extraAmt = parseFloat(extraAmount) || 0;
  const ptAmt = ptPlanType ? (parseFloat(ptAmount) || 0) : 0;
  const totalNum = parseFloat(total) || 0;

  const planDesc = planPeriod ? `${planType || 'Membership'} - ${planPeriod}` : (planType || 'Membership');
  const feeLabel = isReAdmission ? 'Re-admission Fee' : 'Admission Fee';
  const ptDesc = ptPlanPeriod
    ? `Personal Training - ${ptPlanType} (${ptPlanPeriod})`
    : `Personal Training - ${ptPlanType}`;

  const expectedSum = listPrice + admFee + extraAmt + ptAmt;
  const hasDiscount = listPrice > 0 && totalNum < expectedSum;
  const discount = hasDiscount ? Number((expectedSum - totalNum).toFixed(2)) : 0;
  const subTotal = hasDiscount ? expectedSum : totalNum;
  const planLinePrice = hasDiscount ? listPrice : Math.max(0, totalNum - admFee - extraAmt - ptAmt);

  const items = [];
  if (planLinePrice > 0) {
    items.push({ description: planDesc, quantity: 1, rate: planLinePrice, amount: planLinePrice });
  }
  if (admFee > 0) {
    items.push({ description: feeLabel, quantity: 1, rate: admFee, amount: admFee });
  }
  if (extraAmt > 0) {
    items.push({ description: 'Extra Charges', quantity: 1, rate: extraAmt, amount: extraAmt });
  }
  if (ptAmt > 0) {
    items.push({ description: ptDesc, quantity: 1, rate: ptAmt, amount: ptAmt });
  }
  if (discount > 0) {
    items.push({ description: 'Discount', quantity: 1, rate: -discount, amount: -discount });
  }

  return { items, subTotal, discount };
}

// ── Shared input styles ────────────────────────────────────────────────────────
export const inputStyle = "w-full bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 rounded-lg px-4 py-3 text-sm text-zinc-900 dark:text-white focus:ring-2 focus:ring-primary focus:border-transparent outline-none transition-all placeholder-zinc-400";
export const labelStyle = "block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1";
export const selectStyle = "w-full bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 rounded-lg px-4 py-3 text-sm text-zinc-900 dark:text-white focus:ring-2 focus:ring-primary focus:border-transparent outline-none transition-all appearance-none";
