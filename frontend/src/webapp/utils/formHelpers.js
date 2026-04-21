import { getAuthHeaders } from '@/lib/api';

// ── Shared fetch helper ────────────────────────────────────────────────────────
export async function fetchJson(url, token, dbName) {
  const res = await fetch(url, { headers: { 'X-Database-Name': dbName } });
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

// ── Pricing / settings loader ──────────────────────────────────────────────────
export async function loadPricingAndSettings() {
  try {
    const token = localStorage.getItem('eztracker_jwt_access_control_token');
    const dbName = localStorage.getItem('eztracker_jwt_databaseName_control_token');
    if (!token || !dbName) return {};

    const [pricingData, settingsData, ptData] = await Promise.all([
      fetchJson('/api/settings/pricing/member-matrix', token, dbName),
      fetchJson('/api/settings', token, dbName),
      fetchJson('/api/settings/pricing/pt-matrix', token, dbName),
    ]);

    const pricingMatrix = pricingData || {};
    const ptPricingMatrix = ptData || {};
    const settings = settingsData || {};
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

export function computeExtraAmount(basePrice, planPeriod, extraDays) {
  const days = parseInt(extraDays) || 0;
  if (days <= 0) return 0;
  const durationMap = { Monthly: 30, Quaterly: 90, HalfYearly: 180, Yearly: 365 };
  const duration = durationMap[planPeriod] || 30;
  return Math.round((basePrice / duration) * days);
}

export function computeTotal(formData, pricingMatrix, ptPricingMatrix, options = {}) {
  const base = computeBasePrice(formData, pricingMatrix);
  const admission = options.applyAdmissionFee ? (parseFloat(formData.admissionPrice) || 0) : 0;
  const extra = parseFloat(formData.extraAmount) || 0;
  const pt = formData.ptPlanType ? (parseFloat(formData.ptAmount) || computePtAmount(formData, ptPricingMatrix)) : 0;
  const total = base + admission + extra + pt;
  return { base, admission, extra, pt, total };
}

// ── Shared input styles ────────────────────────────────────────────────────────
export const inputStyle = "w-full bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 rounded-lg px-4 py-3 text-sm text-zinc-900 dark:text-white focus:ring-2 focus:ring-primary focus:border-transparent outline-none transition-all placeholder-zinc-400";
export const labelStyle = "block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1";
export const selectStyle = "w-full bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 rounded-lg px-4 py-3 text-sm text-zinc-900 dark:text-white focus:ring-2 focus:ring-primary focus:border-transparent outline-none transition-all appearance-none";
