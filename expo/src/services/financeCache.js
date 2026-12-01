import AsyncStorage from '@react-native-async-storage/async-storage';
import { getStoredAuthScope } from './httpClient';

// Per-gym offline cache for Finance screen data:
// invoices, expenses, expense categories, payment histories,
// branch details + logo base64, gym settings, terms, and WhatsApp templates.

const keyFor = (gymId, name) => `ezt_finance_${name}_${gymId}`;

const resolveGymId = async (gymId) => {
  if (gymId) return String(gymId);
  const scope = await getStoredAuthScope();
  return scope?.gymId || null;
};

/** Persist an arbitrary JSON payload under `name` scoped to the current gym. */
export const saveFinanceCache = async (name, data, gymId = null) => {
  try {
    const gid = await resolveGymId(gymId);
    if (!gid || data === undefined || data === null) return false;
    await AsyncStorage.setItem(
      keyFor(gid, name),
      JSON.stringify({ savedAt: new Date().toISOString(), data })
    );
    return true;
  } catch (_) {
    return false;
  }
};

/** Load a cached entry `{ savedAt, data }` for `name` scoped to the current gym. */
export const loadFinanceCache = async (name, gymId = null) => {
  try {
    const gid = await resolveGymId(gymId);
    if (!gid) return null;
    const raw = await AsyncStorage.getItem(keyFor(gid, name));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && parsed.data !== undefined ? parsed : null;
  } catch (_) {
    return null;
  }
};

/** Persist paginated invoices list and pagination metadata per gym. */
export const saveInvoicesCache = async (payload, gymId = null) => {
  const normalized = Array.isArray(payload)
    ? { list: payload, total: payload.length, totalPages: 1, page: 1 }
    : payload;
  if (!normalized || !Array.isArray(normalized.list)) return false;
  return await saveFinanceCache('invoices', normalized, gymId);
};

/** Load cached invoices `{ savedAt, data: { list, total, totalPages, page } }` or null. */
export const loadInvoicesCache = async (gymId = null) => {
  const cached = await loadFinanceCache('invoices', gymId);
  if (!cached?.data) return null;
  if (Array.isArray(cached.data)) {
    return {
      savedAt: cached.savedAt,
      list: cached.data,
      total: cached.data.length,
      totalPages: 1,
      page: 1,
    };
  }
  if (!Array.isArray(cached.data.list)) return null;
  return {
    savedAt: cached.savedAt,
    list: cached.data.list,
    total: cached.data.total ?? cached.data.list.length,
    totalPages: cached.data.totalPages ?? 1,
    page: cached.data.page ?? 1,
  };
};

/** Remove a deleted invoice from the gym's cached list. */
export const removeInvoiceFromCache = async (invoiceId, gymId = null) => {
  if (!invoiceId) return false;
  const cached = await loadInvoicesCache(gymId);
  if (!cached?.list) return false;
  const nextList = cached.list.filter((inv) => String(inv.id || inv._id) !== String(invoiceId));
  return await saveInvoicesCache(
    {
      ...cached,
      list: nextList,
      total: Math.max(0, (cached.total || nextList.length) - (cached.list.length - nextList.length)),
    },
    gymId
  );
};

/** Persist paginated expenses list and pagination metadata per gym. */
export const saveExpensesCache = async (payload, gymId = null) => {
  const normalized = Array.isArray(payload)
    ? { list: payload, total: payload.length, totalPages: 1, page: 1 }
    : payload;
  if (!normalized || !Array.isArray(normalized.list)) return false;
  return await saveFinanceCache('expenses', normalized, gymId);
};

/** Load cached expenses `{ savedAt, list, total, totalPages, page }` or null. */
export const loadExpensesCache = async (gymId = null) => {
  const cached = await loadFinanceCache('expenses', gymId);
  if (!cached?.data) return null;
  if (Array.isArray(cached.data)) {
    return {
      savedAt: cached.savedAt,
      list: cached.data,
      total: cached.data.length,
      totalPages: 1,
      page: 1,
    };
  }
  if (!Array.isArray(cached.data.list)) return null;
  return {
    savedAt: cached.savedAt,
    list: cached.data.list,
    total: cached.data.total ?? cached.data.list.length,
    totalPages: cached.data.totalPages ?? 1,
    page: cached.data.page ?? 1,
  };
};

/** Remove a deleted expense from the gym's cached list. */
export const removeExpenseFromCache = async (expenseId, gymId = null) => {
  if (!expenseId) return false;
  const cached = await loadExpensesCache(gymId);
  if (!cached?.list) return false;
  const nextList = cached.list.filter((exp) => String(exp.id || exp._id) !== String(expenseId));
  return await saveExpensesCache(
    {
      ...cached,
      list: nextList,
      total: Math.max(0, (cached.total || nextList.length) - (cached.list.length - nextList.length)),
    },
    gymId
  );
};

/** Persist dynamic expense categories per gym. */
export const saveExpenseCategoriesCache = async (categories, gymId = null) => {
  if (!Array.isArray(categories)) return false;
  return await saveFinanceCache('expense_categories', categories, gymId);
};

/** Load cached expense categories array or null. */
export const loadExpenseCategoriesCache = async (gymId = null) => {
  const cached = await loadFinanceCache('expense_categories', gymId);
  return Array.isArray(cached?.data) ? cached.data : null;
};

/** Persist payment history events for an invoice per gym. */
export const saveInvoicePaymentHistoryCache = async (invoiceId, history, gymId = null) => {
  if (!invoiceId || !Array.isArray(history)) return false;
  return await saveFinanceCache(`pay_history_${invoiceId}`, history, gymId);
};

/** Load cached payment history array for an invoice or null. */
export const loadInvoicePaymentHistoryCache = async (invoiceId, gymId = null) => {
  if (!invoiceId) return null;
  const cached = await loadFinanceCache(`pay_history_${invoiceId}`, gymId);
  return Array.isArray(cached?.data) ? cached.data : null;
};

/** Persist WhatsApp template text by template type per gym. */
export const saveWhatsAppTemplateCache = async (templateType, messageTemplate, gymId = null) => {
  if (!templateType || typeof messageTemplate !== 'string') return false;
  return await saveFinanceCache(`wa_template_${templateType}`, messageTemplate, gymId);
};

/** Load cached WhatsApp template text by template type or null. */
export const loadWhatsAppTemplateCache = async (templateType, gymId = null) => {
  if (!templateType) return null;
  const cached = await loadFinanceCache(`wa_template_${templateType}`, gymId);
  return typeof cached?.data === 'string' ? cached.data : null;
};
