import { addMonths, addYears, addDays, subDays, format, parse } from 'date-fns';
import { api } from './api';
import { BILLING_CACHE_KEYS, saveBillingCache, loadBillingCache } from './billingCache';

const parseYmdDate = (value) => {
  if (!value) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim().split('T')[0];
    if (!trimmed) return null;
    const parsed = parse(trimmed, 'yyyy-MM-dd', new Date());
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  return null;
};

/** Parse a date from the API (dd/MM/yyyy or ISO). Return null if it is not a date. */
export const parseApiDate = (value) => {
  if (typeof value === 'string' && /^\d{2}\/\d{2}\/\d{4}$/.test(value)) {
    const parsed = parse(value, 'dd/MM/yyyy', new Date());
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  return parseYmdDate(value);
};

const normalizeSettings = (raw) => {
  if (!raw || typeof raw !== 'object') return {};
  const copy = { ...raw };
  if (typeof copy.dateFormat === 'string') {
    copy.dateFormat = copy.dateFormat.replace(/D/g, 'd').replace(/Y/g, 'y');
  }
  return copy;
};

/**
 * Fetch pricing matrices & gym settings, persist each in billingCache,
 * and fall back to cached values when offline or unreachable.
 */
export async function loadPricingContext({ gymId = null } = {}) {
  let memberMatrix = {};
  let ptMatrix = {};
  let settings = {};
  let fromCache = false;
  let memberMatrixFailed = false;

  const [memberRes, ptRes, settingsRes] = await Promise.all([
    api.get('/api/settings/pricing/member-matrix').catch(() => ({ ok: false, data: null })),
    api.get('/api/settings/pricing/pt-matrix').catch(() => ({ ok: false, data: null })),
    api.get('/api/settings').catch(() => ({ ok: false, data: null })),
  ]);

  if (memberRes?.ok && memberRes.data && typeof memberRes.data === 'object') {
    memberMatrix = memberRes.data;
    saveBillingCache(BILLING_CACHE_KEYS.MEMBER_MATRIX, memberMatrix, gymId);
  } else {
    const cached = await loadBillingCache(BILLING_CACHE_KEYS.MEMBER_MATRIX, gymId);
    if (cached?.data && typeof cached.data === 'object') {
      memberMatrix = cached.data;
      fromCache = true;
    } else {
      memberMatrixFailed = true;
    }
  }

  if (ptRes?.ok && ptRes.data && typeof ptRes.data === 'object') {
    ptMatrix = ptRes.data;
    saveBillingCache(BILLING_CACHE_KEYS.PT_MATRIX, ptMatrix, gymId);
  } else {
    const cached = await loadBillingCache(BILLING_CACHE_KEYS.PT_MATRIX, gymId);
    if (cached?.data && typeof cached.data === 'object') {
      ptMatrix = cached.data;
      fromCache = true;
    }
  }

  if (settingsRes?.ok && settingsRes.data && typeof settingsRes.data === 'object') {
    settings = normalizeSettings(settingsRes.data);
    saveBillingCache(BILLING_CACHE_KEYS.GYM_SETTINGS, settingsRes.data, gymId);
  } else {
    const cached = await loadBillingCache(BILLING_CACHE_KEYS.GYM_SETTINGS, gymId);
    if (cached?.data && typeof cached.data === 'object') {
      settings = normalizeSettings(cached.data);
      fromCache = true;
    }
  }

  return { memberMatrix, ptMatrix, settings, fromCache, memberMatrixFailed };
}

/**
 * Fetch terms for `appliesTo` ('Admission' | 'Re-Admission' | 'Renewal' | 'Protein'),
 * caching per gym and falling back to cache offline.
 */
export async function loadTermsFor(appliesTo, { gymId = null } = {}) {
  if (!appliesTo) return [];
  const cacheKey = `${BILLING_CACHE_KEYS.TERMS_PREFIX}${appliesTo}`;
  try {
    const res = await api.get(`/api/terms?appliesTo=${encodeURIComponent(appliesTo)}`);
    if (res?.ok && Array.isArray(res.data)) {
      saveBillingCache(cacheKey, res.data, gymId);
      return res.data;
    }
  } catch (_) {}
  const cached = await loadBillingCache(cacheKey, gymId);
  return Array.isArray(cached?.data) ? cached.data : [];
}

/**
 * Fetch branch details (for phoneCountryCode) with cache fallback.
 */
export async function loadBranchPhoneCode({ gymId = null } = {}) {
  try {
    const res = await api.get('/api/branch-details');
    if (res?.ok && res.data && typeof res.data === 'object') {
      saveBillingCache(BILLING_CACHE_KEYS.BRANCH_DETAILS, res.data, gymId);
      return res.data.phoneCountryCode || '+91';
    }
  } catch (_) {}
  const cached = await loadBillingCache(BILLING_CACHE_KEYS.BRANCH_DETAILS, gymId);
  return cached?.data?.phoneCountryCode || '+91';
}

export function getPlanTypes(memberMatrix) {
  if (!memberMatrix || typeof memberMatrix !== 'object') return [];
  return Object.keys(memberMatrix);
}

export function getPlanPeriods(memberMatrix, planType) {
  if (!memberMatrix || !planType || typeof memberMatrix !== 'object') return [];
  const periods = memberMatrix[planType];
  return periods && typeof periods === 'object' ? Object.keys(periods) : [];
}

export function getPlanPrice(memberMatrix, planType, planPeriod) {
  if (!memberMatrix || !planType || !planPeriod) return 0;
  const cfg = memberMatrix[planType]?.[planPeriod];
  if (cfg && typeof cfg === 'object') {
    return cfg.price ? parseFloat(cfg.price) || 0 : 0;
  }
  return cfg ? parseFloat(cfg) || 0 : 0;
}

/** Return an error object when the plan or duration is missing from the matrix. */
export function planPriceError(matrix, planType, planPeriod, loadFailed = false) {
  const planTypes = getPlanTypes(matrix);
  if (planTypes.length === 0) {
    return {
      field: 'PlanType',
      message: loadFailed
        ? 'Plan prices did not load. Connect to the internet and open this page again.'
        : 'No plans yet. Add a plan in Settings first.',
    };
  }
  if (!planTypes.includes(planType)) {
    return {
      field: 'PlanType',
      message: 'This plan is not in Settings. Select a plan.',
    };
  }
  const planPeriods = getPlanPeriods(matrix, planType);
  if (!planPeriods.includes(planPeriod)) {
    return {
      field: 'PlanPeriod',
      message: 'This duration is not in Settings. Select a duration.',
    };
  }
  return null;
}

export function getPtPlans(ptMatrix) {
  if (!ptMatrix || typeof ptMatrix !== 'object') return [];
  return Object.keys(ptMatrix);
}

export function getPtPrice(ptMatrix, ptPlanType, planPeriod) {
  if (!ptMatrix || !ptPlanType || !planPeriod) return 0;
  const cfg = ptMatrix[ptPlanType]?.[planPeriod];
  if (cfg && typeof cfg === 'object') {
    return cfg.price ? parseFloat(cfg.price) || 0 : 0;
  }
  return cfg ? parseFloat(cfg) || 0 : 0;
}

/**
 * Exact port of web NewAdmission / Renewal NextDuedate calculation.
 */
export function computeNextDueDate(startDate, planPeriod, extraDays = 0) {
  let rawStart = startDate;
  let period = planPeriod;
  let rawExtra = extraDays;

  if (startDate && typeof startDate === 'object' && !(startDate instanceof Date)) {
    rawStart = startDate.startDate;
    period = startDate.planPeriod;
    rawExtra = startDate.extraDays ?? 0;
  }

  const parsed = parseYmdDate(rawStart);
  if (!parsed || !period) return '';

  let expiryDate = parsed;
  switch (period) {
    case 'Monthly':
      expiryDate = subDays(addMonths(parsed, 1), 1);
      break;
    case 'Quaterly':
    case 'Quarterly':
      expiryDate = subDays(addMonths(parsed, 3), 1);
      break;
    case 'HalfYearly':
      expiryDate = subDays(addMonths(parsed, 6), 1);
      break;
    case 'Yearly':
      expiryDate = subDays(addYears(parsed, 1), 1);
      break;
    case 'Daily':
      expiryDate = parsed;
      break;
    default:
      break;
  }

  const extra = parseInt(rawExtra, 10) || 0;
  if (extra > 0) {
    expiryDate = addDays(expiryDate, extra);
  }

  const isDaily = period === 'Daily';
  const nextDueDate = isDaily ? addDays(expiryDate, 1) : expiryDate;
  return format(nextDueDate, 'yyyy-MM-dd');
}

/**
 * Exact port of web NewAdmission / Renewal MembershipExpiryDate (Admission Expiry Date) calculation.
 * Returns '' for Daily plans.
 */
export function computeExpiryDate(
  startDate,
  planPeriod,
  extraDays = 0,
  admissionExpiryDays = 365
) {
  let rawStart = startDate;
  let explicitNextDue = null;
  let period = planPeriod;
  let rawExtra = extraDays;
  let rawAdmDays = admissionExpiryDays;

  if (startDate && typeof startDate === 'object' && !(startDate instanceof Date)) {
    rawStart = startDate.startDate;
    explicitNextDue = startDate.nextDueDate || null;
    period = startDate.planPeriod;
    rawExtra = startDate.extraDays ?? 0;
    rawAdmDays = startDate.admissionExpiryDays ?? 365;
  }

  if (!period || period === 'Daily') return '';

  const nextDueStr = explicitNextDue || computeNextDueDate(rawStart, period, rawExtra);
  const parsedNext = parseYmdDate(nextDueStr);
  if (!parsedNext) return '';

  const parsedDays = parseInt(rawAdmDays, 10);
  const days = Number.isNaN(parsedDays) ? 365 : parsedDays;
  return format(addDays(parsedNext, days), 'yyyy-MM-dd');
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

  const planDesc = planPeriod
    ? `${planType || 'Membership'} - ${planPeriod}`
    : planType || 'Membership';
  const feeLabel = isReAdmission ? 'Re-admission Fee' : 'Admission Fee';
  const ptDesc = ptPlanPeriod
    ? `Personal Training - ${ptPlanType} (${ptPlanPeriod})`
    : `Personal Training - ${ptPlanType}`;

  const expectedSum = listPrice + admFee + extraAmt + ptAmt;
  const hasDiscount = listPrice > 0 && totalNum < expectedSum;
  const discount = hasDiscount ? Number((expectedSum - totalNum).toFixed(2)) : 0;
  const subTotal = hasDiscount ? expectedSum : totalNum;
  const planLinePrice = hasDiscount
    ? listPrice
    : Math.max(0, totalNum - admFee - extraAmt - ptAmt);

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

export const roundMoney = (value) => Math.round((Number(value) || 0) * 100) / 100;

/**
 * Discount of a membership form: the difference between the sum before the discount and the total.
 * A higher total gives 0. Without a plan list price the server cannot record a discount.
 */
export function getFormDiscount(sumBefore, total, hasListPrice) {
  if (!hasListPrice) return 0;
  return roundMoney(Math.max(0, sumBefore - (parseFloat(total) || 0)));
}

/** Paid follows the total only while the user did not type in Paid. */
export const followPaid = (form, total) => (form.paidTouched ? form.paidAmount : String(total));

export const PAID_MISSING_TEXT = 'Enter the paid amount. Enter 0 if nothing is paid.';

/** Error text when Paid is empty and the total is above 0, else null. */
export const paidMissingError = (paid, total) =>
  (paid === '' || paid === null || paid === undefined) && roundMoney(parseFloat(total) || 0) > 0
    ? PAID_MISSING_TEXT
    : null;

/** Error text when a typed paid amount is above the total, else null. */
export const paidOverTotalError = (form) =>
  form.paidTouched && (parseFloat(form.paidAmount) || 0) > (parseFloat(form.LastPaymentAmount) || 0)
    ? `Paid amount cannot exceed total (₹${(parseFloat(form.LastPaymentAmount) || 0).toLocaleString('en-IN')})`
    : null;

/** Form changes when the user types a discount. The discount is not above the sum before it. */
export function applyFormDiscount(text, sumBefore, form) {
  const clean = String(text).replace(/[^0-9.]/g, '');
  const typed = parseFloat(clean) || 0;
  const discount = Math.min(typed, sumBefore);
  const total = String(roundMoney(sumBefore - discount));
  return {
    discountInput: typed > sumBefore ? String(sumBefore) : clean,
    LastPaymentAmount: total,
    paidAmount: followPaid(form, total),
  };
}

/**
 * Check a payment on a due with an optional discount.
 * Returns the amounts, the due after the payment, and an error text ('' when correct).
 */
export function checkDuePayment({ due, amountText, discountText }) {
  const parse = (text) => {
    const clean = String(text ?? '').replace(/[\s,]+/g, '');
    return clean ? Number(clean) : 0;
  };
  const amount = parse(amountText);
  const discount = parse(discountText);
  const dueNum = roundMoney(Math.max(0, Number(due) || 0));
  const valid = (n) => Number.isFinite(n) && n >= 0;
  let error = '';
  if (!valid(discount)) error = 'Enter a discount of 0 or more';
  else if (!valid(amount) || (amount === 0 && discount === 0)) {
    error = 'Please enter a valid positive payment amount';
  } else if (discount > 0 && discount > roundMoney(Math.max(0, dueNum - amount))) {
    error = 'Discount is more than the due.';
  }
  const dueAfter = roundMoney(
    Math.max(0, dueNum - (valid(amount) ? amount : 0) - (valid(discount) ? discount : 0))
  );
  return { amount, discount, due: dueNum, dueAfter, error };
}

/** MoneySummary rows for a payment on a due. */
export const duePaymentRows = (check) => [
  { label: 'Due', value: check.due },
  { label: 'Paid now', value: check.amount || 0 },
  { label: 'Discount', value: check.discount || 0, minus: true },
  { label: 'Due after this payment', value: check.dueAfter, strong: true, testID: 'pay-due-after' },
];

