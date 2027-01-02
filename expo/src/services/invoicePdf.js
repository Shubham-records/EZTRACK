import * as Print from 'expo-print';
import * as Sharing from 'expo-sharing';
import * as FileSystem from 'expo-file-system/legacy';
import { api, getAccessToken, attemptRefresh, buildFullUrl } from './api';
import { saveFinanceCache, loadFinanceCache } from './financeCache';
import { loadGymSettings, invoicePrefixOf, SETTINGS_NEEDED_TEXT } from './gymSettings';

const CACHE_KEYS = {
  TERMS: 'pdf_terms_points',
  branch: (branchId) => `pdf_branch_${branchId || 'default'}`,
};

const PDF_FETCH_TIMEOUT_MS = 5000;

const DEFAULT_BRANCH_DETAILS = {
  gymName: 'EZTRACK Gym',
};

export function formatDisplayDate(rawDate) {
  if (!rawDate) return '';
  const str = String(rawDate).trim();
  if (!str) return '';
  if (/^\d{2}\/\d{2}\/\d{4}$/.test(str)) return str;
  const ymd = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (ymd) return `${ymd[3]}/${ymd[2]}/${ymd[1]}`;
  const parsed = new Date(str);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toLocaleDateString('en-IN');
  }
  return str;
}

function normalizeLogoSrc(rawLogo) {
  if (!rawLogo || typeof rawLogo !== 'string') return '';
  const trimmed = rawLogo.trim();
  if (!trimmed) return '';
  if (
    trimmed.startsWith('data:') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('file://')
  ) {
    return trimmed;
  }
  return `data:image/png;base64,${trimmed}`;
}

function normalizeSignatureSrc(rawSignature) {
  if (!rawSignature || typeof rawSignature !== 'string') return '';
  const trimmed = rawSignature.trim();
  if (
    trimmed.startsWith('data:image/png;base64,') ||
    trimmed.startsWith('data:image/jpeg;base64,')
  ) {
    return trimmed;
  }
  return '';
}

function toTitleCase(str) {
  if (!str) return str;
  return String(str).replace(/\b\w/g, (c) => c.toUpperCase());
}

function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function htmlToPlainText(html) {
  if (!html) return '';
  let text = String(html);
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/<\/p>/gi, '\n\n');
  text = text.replace(/<\/div>/gi, '\n');
  text = text.replace(/<\/h[1-6]>/gi, '\n');
  text = text.replace(/<\/li>/gi, '\n');
  text = text.replace(/<li[^>]*>/gi, '  - ');
  text = text.replace(/<\/tr>/gi, '\n');
  text = text.replace(/<\/blockquote>/gi, '\n');
  text = text.replace(/<[^>]+>/g, '');
  text = text.replace(/&amp;/g, '&');
  text = text.replace(/&lt;/g, '<');
  text = text.replace(/&gt;/g, '>');
  text = text.replace(/&quot;/g, '"');
  text = text.replace(/&#39;/g, "'");
  text = text.replace(/&nbsp;/g, ' ');
  text = text.replace(/&rsquo;/g, "'");
  text = text.replace(/&lsquo;/g, "'");
  text = text.replace(/&rdquo;/g, '"');
  text = text.replace(/&ldquo;/g, '"');
  text = text.replace(/&mdash;/g, '--');
  text = text.replace(/&ndash;/g, '-');
  text = text.replace(/&#\d+;/g, '');
  text = text.replace(/\n{3,}/g, '\n\n');
  return text.trim();
}

function formatMoney(amount) {
  const num = Number(amount) || 0;
  if (num < 0) return `-Rs ${Math.abs(num).toLocaleString('en-IN')}`;
  return `Rs ${num.toLocaleString('en-IN')}`;
}

// GST is included in the price. This gives the line for a bill, or null.
// Use only the values that the bill saved. Never use a settings percent.
export function includedGst(invoiceData, total) {
  const percent = Number(invoiceData?.gstPercent);
  if (!(percent > 0)) return null;
  const saved = invoiceData.gstAmount;
  const amount = saved === null || saved === undefined
    ? Math.round((Number(total) * percent * 100) / (100 + percent)) / 100
    : Number(saved);
  return { label: `Includes GST (${Number(percent.toFixed(2))}%)`, amount };
}

function formatGender(raw) {
  if (!raw) return '';
  const s = String(raw).trim();
  if (!s) return '';
  if (s === 'M' || s.toLowerCase() === 'male') return 'Male';
  if (s === 'F' || s.toLowerCase() === 'female') return 'Female';
  if (s === 'O' || s.toLowerCase() === 'other') return 'Other';
  return s;
}

function maskAadhaarLast4(raw) {
  if (!raw) return '';
  const s = String(raw).trim();
  if (!s || s === '[DECRYPTION_ERROR]') return '';
  const digits = s.replace(/\D/g, '');
  if (digits.length >= 4) return `********${digits.slice(-4)}`;
  return s.length >= 4 ? `********${s.slice(-4)}` : s;
}

function detectBillCategory(invoiceData) {
  const raw = String(
    invoiceData.billType ||
      invoiceData.Billtype ||
      invoiceData.invoiceType ||
      invoiceData.editReason ||
      ''
  ).toLowerCase();
  if (raw.includes('protein') || raw.includes('supplement')) return 'protein';
  if (raw.includes('re-admission') || raw.includes('readmission')) return 're-admission';
  if (raw.includes('renewal')) return 'renewal';
  if (raw.includes('admission')) return 'admission';
  if (
    invoiceData.planType ||
    invoiceData.PlanType ||
    invoiceData.planPeriod ||
    invoiceData.PlanPeriod
  ) {
    return 'admission';
  }
  return 'general';
}

export function termsForBill(termsPoints, invoiceData) {
  if (!Array.isArray(termsPoints)) return [];
  const category = detectBillCategory(invoiceData || {});
  if (category === 'general') return termsPoints;
  return termsPoints.filter((term) => {
    const appliesTo = term?.appliesTo;
    if (!Array.isArray(appliesTo) || appliesTo.length === 0) return true;
    return appliesTo.some(
      (entry) => String(entry).trim().toLowerCase() === category
    );
  });
}

function resolvePtPlanLabel(invoiceData, rawItems) {
  if (invoiceData.ptPlanType) {
    const ptName = String(invoiceData.ptPlanType).trim();
    const ptPeriod = invoiceData.ptPlanPeriod || invoiceData.PlanPeriod || invoiceData.planPeriod;
    return ptPeriod && !ptName.includes('(') ? `${ptName} (${ptPeriod})` : ptName;
  }
  if (Array.isArray(rawItems)) {
    const ptItem = rawItems.find((it) =>
      String(it?.description || '').startsWith('Personal Training - ')
    );
    if (ptItem) {
      return String(ptItem.description).replace(/^Personal Training -\s*/, '').trim();
    }
  }
  return '';
}

function withTimeout(promise, timeoutMs) {
  let timeoutId;
  const timeoutPromise = new Promise((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error('Photo fetch timed out')), timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timeoutId) clearTimeout(timeoutId);
  });
}

function inferImageMimeFromUriOrHeaders(uri = '', headers = {}) {
  const headerEntries = Object.entries(headers || {});
  const ctEntry = headerEntries.find(([k]) => String(k).toLowerCase() === 'content-type');
  const ct = String(ctEntry?.[1] || '').toLowerCase();
  if (ct.includes('png')) return 'image/png';
  if (ct.includes('webp')) return 'image/webp';
  if (ct.includes('jpeg') || ct.includes('jpg')) return 'image/jpeg';
  const clean = String(uri).split('?')[0].toLowerCase();
  if (clean.endsWith('.png')) return 'image/png';
  if (clean.endsWith('.webp')) return 'image/webp';
  return 'image/jpeg';
}

async function readLocalPhotoAsDataUri(fileUri) {
  if (!fileUri || typeof fileUri !== 'string') return '';
  try {
    const encoding = FileSystem.EncodingType?.Base64 || 'base64';
    const b64 = await FileSystem.readAsStringAsync(fileUri, { encoding });
    if (!b64) return '';
    const mime = inferImageMimeFromUriOrHeaders(fileUri);
    return `data:${mime};base64,${b64}`;
  } catch (_) {
    return '';
  }
}

/**
 * Fetch the member photo via authenticated FileSystem.downloadAsync with a 5s timeout.
 * Return a base64 data URI, or an empty string if missing or on any error.
 */
export async function fetchMemberPhotoBase64(memberId, timeoutMs = PDF_FETCH_TIMEOUT_MS) {
  if (!memberId) return '';
  const cacheDir = FileSystem.cacheDirectory || FileSystem.documentDirectory || '';
  if (!cacheDir) return '';
  const safeId = String(memberId).replace(/[^a-zA-Z0-9_-]/g, '_');
  const targetUri = `${cacheDir}pdf_member_${safeId}.img`;
  try {
    const fullUrl = buildFullUrl(`/api/members/${encodeURIComponent(memberId)}/image`);
    let token = await getAccessToken();
    const doDownload = (authToken) =>
      withTimeout(
        FileSystem.downloadAsync(fullUrl, targetUri, {
          headers: authToken ? { Authorization: `Bearer ${authToken}` } : {},
        }),
        timeoutMs
      );

    let downloadRes = await doDownload(token);
    if (downloadRes?.status === 401) {
      const refreshed = await attemptRefresh();
      if (refreshed) {
        token = await getAccessToken();
        downloadRes = await doDownload(token);
      }
    }

    if (!downloadRes || downloadRes.status < 200 || downloadRes.status >= 300) {
      return '';
    }
    const encoding = FileSystem.EncodingType?.Base64 || 'base64';
    const b64 = await FileSystem.readAsStringAsync(downloadRes.uri, { encoding });
    if (!b64) return '';
    const mime = inferImageMimeFromUriOrHeaders(downloadRes.uri, downloadRes.headers);
    return `data:${mime};base64,${b64}`;
  } catch (_) {
    return '';
  } finally {
    FileSystem.deleteAsync(targetUri, { idempotent: true }).catch(() => {});
  }
}

/**
 * Fetch branch details (including base64 logo) for invoice PDF generation.
 * Mirrors web whatsappShare.js fetchBranchDetailsForInvoice with offline cache fallback.
 */
export async function fetchBranchDetailsForInvoice(branchId = null, { gymId = null } = {}) {
  const cacheKey = CACHE_KEYS.branch(branchId);
  try {
    const url = branchId
      ? `/api/branch-details/for-invoice?branch_id=${encodeURIComponent(branchId)}`
      : '/api/branch-details/for-invoice';
    const res = await api.get(url, { skipOfflineQueue: true, timeoutMs: PDF_FETCH_TIMEOUT_MS });
    if (res.ok && res.data && typeof res.data === 'object') {
      const details = { ...DEFAULT_BRANCH_DETAILS, ...res.data };
      if (details.hasLogo) {
        try {
          const logoRes = await api.get('/api/branch-details/logo/base64', {
            skipOfflineQueue: true,
            timeoutMs: PDF_FETCH_TIMEOUT_MS,
          });
          if (logoRes.ok && logoRes.data?.logo) {
            details.logoBase64 = logoRes.data.logo;
          }
        } catch (_) {}
      }
      if (!details.logoBase64 && details.hasLogo) {
        try {
          const prev = await loadFinanceCache(cacheKey, gymId);
          if (prev?.data?.logoBase64) {
            details.logoBase64 = prev.data.logoBase64;
          }
        } catch (_) {}
      }
      try {
        await saveFinanceCache(cacheKey, details, gymId);
      } catch (_) {}
      return details;
    }
  } catch (_) {}

  try {
    const cached = await loadFinanceCache(cacheKey, gymId);
    if (cached?.data && typeof cached.data === 'object') {
      return { ...DEFAULT_BRANCH_DETAILS, ...cached.data };
    }
    if (branchId) {
      const fallbackDefault = await loadFinanceCache(CACHE_KEYS.branch(null), gymId);
      if (fallbackDefault?.data && typeof fallbackDefault.data === 'object') {
        return { ...DEFAULT_BRANCH_DETAILS, ...fallbackDefault.data };
      }
    }
  } catch (_) {}
  return { ...DEFAULT_BRANCH_DETAILS };
}

/**
 * Fetch gym settings and terms & conditions for invoice PDF generation,
 * caching both per gym for offline use.
 */
export async function fetchInvoicePdfContext({ branchId = null, gymId = null } = {}) {
  const [branchDetails, saved, termsRes] = await Promise.all([
    fetchBranchDetailsForInvoice(branchId, { gymId }).catch(() => ({ ...DEFAULT_BRANCH_DETAILS })),
    loadGymSettings({ gymId, timeoutMs: PDF_FETCH_TIMEOUT_MS }),
    api
      .get('/api/terms', { skipOfflineQueue: true, timeoutMs: PDF_FETCH_TIMEOUT_MS })
      .catch(() => ({ ok: false, data: null })),
  ]);

  const gymSettings = saved.settings || {};

  let termsPoints = [];
  if (termsRes?.ok && Array.isArray(termsRes.data)) {
    termsPoints = termsRes.data;
    try {
      await saveFinanceCache(CACHE_KEYS.TERMS, termsPoints, gymId);
    } catch (_) {}
  } else {
    try {
      const cachedTerms = await loadFinanceCache(CACHE_KEYS.TERMS, gymId);
      if (Array.isArray(cachedTerms?.data)) {
        termsPoints = cachedTerms.data;
      }
    } catch (_) {}
  }

  return { branchDetails, gymSettings, termsPoints };
}

/** The receipt number that the PDF prints. '' when it is not known. */
export function invoiceReceiptNumber(invoiceData, gymSettings) {
  const id = invoiceData?.id || invoiceData?.invoiceId;
  if (!id) return invoiceData?.receiptNumber || '';
  const prefix = invoicePrefixOf(gymSettings);
  return prefix === null ? '' : `${prefix}${String(id).slice(0, 8).toUpperCase()}`;
}

export function buildInvoiceHtml(invoiceData, branchDetails = {}, gymSettings = {}, termsPoints = [], fallbackGymName = 'EZTRACK Gym') {
  const gymName = toTitleCase(branchDetails.gymName || invoiceData.gymName || fallbackGymName || 'EZTRACK Gym');
  const addressParts = [
    branchDetails.address,
    branchDetails.city,
    branchDetails.state,
    branchDetails.pincode,
  ].filter(Boolean);
  const contactParts = [];
  if (branchDetails.phone) contactParts.push(`Ph: ${branchDetails.phone}`);
  if (branchDetails.whatsapp) contactParts.push(`WA: ${branchDetails.whatsapp}`);
  if (branchDetails.website) contactParts.push(branchDetails.website);

  const invoiceDate = formatDisplayDate(invoiceData.invoiceDate) || new Date().toLocaleDateString('en-IN');

  // Receipt number from the invoice id, the same number the Invoices page shows.
  const invoiceIdForReceipt = invoiceData.id || invoiceData.invoiceId;
  const invoicePrefix = invoicePrefixOf(gymSettings);
  // Do not make a receipt number that differs from the Invoices page.
  if (invoiceIdForReceipt && invoicePrefix === null) {
    throw new Error(
      Object.keys(gymSettings || {}).length > 0
        ? 'Set the Invoice Prefix in Settings > Billing. Then try again.'
        : SETTINGS_NEEDED_TEXT
    );
  }
  const receiptNo = invoiceReceiptNumber(invoiceData, gymSettings);

  const customerName = invoiceData.customerName || invoiceData.memberName || invoiceData.Name || '';
  const clientNum = invoiceData.clientNumber ?? invoiceData.MembershipReceiptnumber;
  const rawPhone = invoiceData.customerPhone || invoiceData.Mobile;
  const rawWa = invoiceData.customerWhatsapp || invoiceData.Whatsapp;
  const rawAddr = invoiceData.customerAddress || invoiceData.Address;
  const rawGender = formatGender(invoiceData.gender ?? invoiceData.Gender);
  const rawAge = invoiceData.age ?? invoiceData.Age;
  const rawAadhaar = invoiceData.Aadhaar;

  // Show full member phone and address; mask Aadhaar to the last 4 digits.
  const fullPhone = rawPhone ? String(rawPhone) : '';
  const fullWa = rawWa ? String(rawWa) : '';
  const fullAddr = rawAddr ? String(rawAddr) : '';
  const maskedAadhaar = rawAadhaar ? maskAadhaarLast4(rawAadhaar) : '';
  const memberPhotoSrc = normalizeLogoSrc(invoiceData.memberPhotoBase64);

  // Build line items matching web generateInvoicePDF.js
  const rawItems = Array.isArray(invoiceData.items) && invoiceData.items.length > 0
    ? invoiceData.items
    : Array.isArray(invoiceData.lineItems) && invoiceData.lineItems.length > 0
    ? invoiceData.lineItems
    : null;

  let positiveSubTotal = 0;
  let lineDiscountSum = 0;
  const rows = [];
  if (rawItems) {
    rawItems.forEach((item) => {
      const qty = Number(item.quantity) || 1;
      const rate = parseFloat(item.rate ?? item.amount ?? 0) || 0;
      const amount = parseFloat(item.amount ?? qty * rate) || 0;
      const desc = item.description || 'Item';
      const isDiscountLine = amount < 0 || String(desc).trim().toLowerCase() === 'discount';
      if (isDiscountLine) {
        lineDiscountSum += Math.abs(amount);
      } else {
        positiveSubTotal += amount;
      }
      rows.push({
        description: desc,
        qty,
        rate,
        amount,
      });
    });
  } else {
    const planVal = invoiceData.planType || invoiceData.PlanType;
    const periodVal = invoiceData.planPeriod || invoiceData.PlanPeriod;
    const desc = planVal
      ? periodVal
        ? `${planVal} - ${periodVal}`
        : planVal
      : invoiceData.editReason || invoiceData.billType || invoiceData.Billtype || 'Membership Fees';
    const totalVal = Number(invoiceData.total) || 0;
    positiveSubTotal = totalVal;
    rows.push({
      description: desc,
      qty: 1,
      rate: totalVal,
      amount: totalVal,
    });
  }

  const discount = Number(invoiceData.discount) > 0 ? Number(invoiceData.discount) : lineDiscountSum;
  let subTotal = positiveSubTotal;
  if (invoiceData.subTotal !== undefined && invoiceData.subTotal !== null) {
    const rawSub = Number(invoiceData.subTotal);
    if (!(lineDiscountSum > 0 && rawSub < positiveSubTotal)) {
      subTotal = rawSub;
    }
  }
  const tax = Number(invoiceData.tax) || 0;
  const total = invoiceData.total !== undefined && invoiceData.total !== null
    ? Number(invoiceData.total)
    : Math.max(0, subTotal - discount + tax);
  const hasPaidAmount = invoiceData.paidAmount !== undefined && invoiceData.paidAmount !== null && invoiceData.paidAmount !== '';
  const paidAmount = hasPaidAmount ? Number(invoiceData.paidAmount) || 0 : total;
  const balance = Math.max(0, total - paidAmount);

  const billCategory = detectBillCategory(invoiceData);
  const ptPlanLabel = resolvePtPlanLabel(invoiceData, rawItems);
  const hasMembershipFields = Boolean(
    invoiceData.planType || invoiceData.PlanType ||
    invoiceData.planPeriod || invoiceData.PlanPeriod ||
    invoiceData.dateOfJoining || invoiceData.DateOfJoining ||
    invoiceData.dateOfReJoin || invoiceData.DateOfReJoin ||
    invoiceData.dateOfRenewal || invoiceData.DateOfRenewal ||
    invoiceData.expiryDate || invoiceData.MembershipExpiryDate || invoiceData.admission_expiry_date
  );

  const HTML_SEP = '&nbsp;&nbsp;&nbsp;&bull;&nbsp;&nbsp;&nbsp;';
  const membershipLines = [];
  const addMemLine = (label, value) => {
    if (value === null || value === undefined) return;
    const str = String(value).trim();
    if (!str) return;
    membershipLines.push(`<p class="detail-line">${escapeHtml(label)}: ${escapeHtml(str)}</p>`);
  };
  const addTypeAndPlanLine = (typeRaw, planRaw) => {
    const typeStr = typeRaw !== null && typeRaw !== undefined ? String(typeRaw).trim() : '';
    const planStr = planRaw !== null && planRaw !== undefined ? String(planRaw).trim() : '';
    if (typeStr && planStr) {
      membershipLines.push(
        `<p class="detail-line">Type: ${escapeHtml(typeStr)}${HTML_SEP}Plan: ${escapeHtml(planStr)}</p>`
      );
    } else if (typeStr) {
      membershipLines.push(`<p class="detail-line">Type: ${escapeHtml(typeStr)}</p>`);
    } else if (planStr) {
      membershipLines.push(`<p class="detail-line">Plan: ${escapeHtml(planStr)}</p>`);
    }
  };

  if (billCategory !== 'protein' && hasMembershipFields) {
    const planVal = invoiceData.planType || invoiceData.PlanType;
    const periodVal = invoiceData.planPeriod || invoiceData.PlanPeriod;
    if (billCategory === 'renewal') {
      addTypeAndPlanLine(invoiceData.billType || invoiceData.Billtype || invoiceData.invoiceType || 'Renewal', planVal);
      addMemLine('Duration', periodVal);
      addMemLine('Renewal Date', formatDisplayDate(invoiceData.dateOfRenewal || invoiceData.DateOfRenewal || invoiceData.invoiceDate));
      addMemLine('Next Due', formatDisplayDate(invoiceData.nextDueDate || invoiceData.NextDuedate));
      addMemLine('Renewal Receipt No', invoiceData.renewalReceiptNumber ?? invoiceData.RenewalReceiptNumber);
      addMemLine('PT Plan', ptPlanLabel);
    } else if (billCategory === 're-admission') {
      addTypeAndPlanLine(invoiceData.billType || invoiceData.Billtype || invoiceData.invoiceType || 'Re-Admission', planVal);
      addMemLine('Duration', periodVal);
      addMemLine('Join Date', formatDisplayDate(invoiceData.dateOfJoining || invoiceData.DateOfJoining));
      addMemLine('Re-join Date', formatDisplayDate(invoiceData.dateOfReJoin || invoiceData.DateOfReJoin));
      addMemLine('Next Due', formatDisplayDate(invoiceData.nextDueDate || invoiceData.NextDuedate));
      addMemLine('PT Plan', ptPlanLabel);
    } else {
      addTypeAndPlanLine(invoiceData.billType || invoiceData.Billtype || invoiceData.invoiceType || 'Admission', planVal);
      addMemLine('Duration', periodVal);
      addMemLine('Join Date', formatDisplayDate(invoiceData.dateOfJoining || invoiceData.DateOfJoining));
      addMemLine('Next Due', formatDisplayDate(invoiceData.nextDueDate || invoiceData.NextDuedate));
      addMemLine('PT Plan', ptPlanLabel);
    }
  }

  const billedToLines = [];
  const addBilledHtmlLine = (html, extraClass = '') => {
    const cls = extraClass ? `detail-line ${extraClass}` : 'detail-line';
    billedToLines.push(`<p class="${cls}">${html}</p>`);
  };

  const nameStr = customerName ? String(customerName).trim() : '';
  const clientStr = clientNum !== null && clientNum !== undefined ? String(clientNum).trim() : '';
  if (nameStr && clientStr) {
    addBilledHtmlLine(`Name: ${escapeHtml(nameStr)} (Client #: ${escapeHtml(clientStr)})`);
  } else if (nameStr) {
    addBilledHtmlLine(`Name: ${escapeHtml(nameStr)}`);
  } else if (clientStr) {
    addBilledHtmlLine(`Client #: ${escapeHtml(clientStr)}`);
  }

  const phoneStr = fullPhone.trim();
  const waStr = fullWa.trim();
  const phoneDigits = phoneStr.replace(/\D/g, '');
  const waDigits = waStr.replace(/\D/g, '');
  if (phoneDigits.length >= 10 && waDigits.length >= 10 && phoneDigits.slice(-10) === waDigits.slice(-10)) {
    addBilledHtmlLine(`Mobile / WhatsApp: ${escapeHtml(phoneStr)}`);
  } else {
    if (phoneStr) addBilledHtmlLine(`Mobile: ${escapeHtml(phoneStr)}`);
    if (waStr) addBilledHtmlLine(`WhatsApp: ${escapeHtml(waStr)}`);
  }

  const genderStr = rawGender ? String(rawGender).trim() : '';
  const ageStr = rawAge !== null && rawAge !== undefined ? String(rawAge).trim() : '';
  if (genderStr && ageStr) {
    addBilledHtmlLine(`Gender: ${escapeHtml(genderStr)}${HTML_SEP}Age: ${escapeHtml(ageStr)}`);
  } else if (genderStr) {
    addBilledHtmlLine(`Gender: ${escapeHtml(genderStr)}`);
  } else if (ageStr) {
    addBilledHtmlLine(`Age: ${escapeHtml(ageStr)}`);
  }

  if (fullAddr.trim()) {
    addBilledHtmlLine(`Address: ${escapeHtml(fullAddr.trim())}`, 'detail-wrap');
  }
  if (maskedAadhaar.trim()) {
    addBilledHtmlLine(`Aadhaar: ${escapeHtml(maskedAadhaar.trim())}`);
  }

  const logoSrc = normalizeLogoSrc(branchDetails.logoBase64);
  const showLogo = gymSettings?.showLogoOnInvoice !== false && Boolean(logoSrc);
  const createdBy =
    invoiceData.createdBy !== null && invoiceData.createdBy !== undefined
      ? String(invoiceData.createdBy).trim()
      : '';
  const authorizedSignatory =
    branchDetails.authorizedSignatory !== null && branchDetails.authorizedSignatory !== undefined
      ? String(branchDetails.authorizedSignatory).trim()
      : '';
  const signatureSrc = normalizeSignatureSrc(branchDetails.signatureImage);

  const summarySegments = [
    { text: `Sub Total: ${formatMoney(subTotal)}`, className: '' },
  ];
  if (discount > 0) {
    summarySegments.push({ text: `Discount: -${formatMoney(discount)}`, className: '' });
  }
  if (tax > 0) {
    summarySegments.push({ text: `GST: ${formatMoney(tax)}`, className: '' });
  }
  summarySegments.push({ text: `TOTAL: ${formatMoney(total)}`, className: 'summary-seg-total' });
  const gst = gymSettings?.showGSTBreakup !== false ? includedGst(invoiceData, total) : null;
  if (gst) {
    // The total already has this GST. Do not add it.
    summarySegments.push({ text: `${gst.label}: ${formatMoney(gst.amount)}`, className: '' });
  }
  if (hasPaidAmount) {
    summarySegments.push({ text: `Paid: ${formatMoney(paidAmount)}`, className: '' });
  }
  if (balance > 0) {
    summarySegments.push({ text: `Balance Due: ${formatMoney(balance)}`, className: 'summary-seg-balance' });
  }
  summarySegments.push({ text: `Mode: ${invoiceData.paymentMode || 'CASH'}`, className: '' });

  // More than 5 values do not fit in one row. Use two rows.
  const summarySplit = summarySegments.length > 5 ? Math.ceil(summarySegments.length / 2) : summarySegments.length;
  const summaryBarHtml = [summarySegments.slice(0, summarySplit), summarySegments.slice(summarySplit)]
    .filter((row) => row.length > 0)
    .map((row) => `<div class="summary-row">${row
      .map((seg) => `<span class="summary-seg${seg.className ? ` ${seg.className}` : ''}">${escapeHtml(seg.text)}</span>`)
      .join('<span class="summary-sep"></span>')}</div>`)
    .join('');

  const termItems = termsForBill(termsPoints, invoiceData)
    .flatMap((term) => htmlToPlainText(term?.text || '').split(/\r?\n/))
    .map((line) => line.trim())
    .filter(Boolean);
  const termsColCount = Math.min(3, termItems.length);
  const termsHtml = termItems
    .map((item) => `<p class="term-item">${escapeHtml(item)}</p>`)
    .join('');

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <style>
    @page { size: A4; margin: 14px; }
    * { box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      color: #111827;
      margin: 0;
      padding: 18px;
      font-size: 16.5px;
      line-height: 1.38;
    }
    .header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      border-bottom: 1.5px solid #d1d5db;
      padding-bottom: 12px;
      margin-bottom: 14px;
    }
    .brand {
      display: flex;
      align-items: flex-start;
      gap: 12px;
      max-width: 62%;
    }
    .logo-demo {
      border: 1px dashed #bbb;
      color: #999;
      font-size: 12px;
      display: flex;
      align-items: center;
      justify-content: center;
      text-align: center;
      line-height: 1.3;
    }
    .logo {
      width: 72px;
      height: 72px;
      object-fit: contain;
      border-radius: 6px;
    }
    .gym-name {
      font-size: 28px;
      font-weight: 800;
      color: #000;
      margin: 0;
    }
    .slogan {
      font-size: 14.5px;
      font-style: italic;
      color: #6b7280;
      margin: 2px 0 4px 0;
    }
    .brand-meta {
      font-size: 14.5px;
      color: #4b5563;
      margin: 2px 0;
    }
    .meta {
      text-align: right;
    }
    .invoice-title {
      font-size: 25px;
      font-weight: 800;
      letter-spacing: 0.5px;
      margin: 0 0 6px 0;
    }
    .meta-line {
      font-size: 15.5px;
      color: #374151;
      margin: 2px 0;
    }
    .status-line {
      font-size: 15.5px;
      font-weight: 700;
      color: #000;
      margin-top: 4px;
    }
    .details-grid {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 18px;
      margin-bottom: 14px;
    }
    .details-col {
      flex: 1;
      min-width: 0;
    }
    .billed-to-body {
      display: flex;
      align-items: flex-start;
      gap: 12px;
    }
    .member-photo {
      width: 90px;
      height: 90px;
      object-fit: cover;
      border-radius: 6px;
      border: 1px solid #d1d5db;
      flex-shrink: 0;
    }
    .billed-to-fields {
      flex: 1;
      min-width: 0;
    }
    .section-title {
      font-size: 15.5px;
      font-weight: 800;
      letter-spacing: 0.4px;
      color: #111827;
      margin: 0 0 6px 0;
      text-transform: uppercase;
    }
    .detail-line {
      font-size: 15px;
      color: #374151;
      margin: 2px 0;
    }
    .detail-wrap {
      word-break: break-word;
      overflow-wrap: anywhere;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      margin-bottom: 14px;
    }
    th {
      background-color: #282828;
      color: #ffffff;
      font-size: 15.5px;
      font-weight: 700;
      padding: 7px 10px;
      text-align: left;
      white-space: nowrap;
      border: 1px solid #282828;
    }
    td {
      padding: 7px 10px;
      border: 1px solid #e5e7eb;
      font-size: 15.5px;
      color: #111827;
    }
    .text-center { text-align: center; }
    .text-right { text-align: right; white-space: nowrap; }
    .summary-row {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 6px 8px;
    }
    .summary-row + .summary-row {
      margin-top: 6px;
    }
    .summary-bar {
      background-color: #f8fafc;
      border: 1px solid #e5e7eb;
      border-radius: 4px;
      padding: 7px 10px;
      margin-bottom: 14px;
      font-size: 15px;
      color: #111827;
    }
    .summary-seg {
      white-space: nowrap;
    }
    .summary-seg-total {
      font-weight: 800;
      color: #000;
    }
    .summary-seg-balance {
      font-weight: 700;
      color: #dc2626;
    }
    .summary-sep {
      width: 1px;
      height: 14px;
      background-color: #d1d5db;
      flex-shrink: 0;
    }
    .terms {
      margin-top: 12px;
    }
    .terms-title {
      font-size: 15.5px;
      font-weight: 700;
      margin: 0 0 6px 0;
    }
    .terms-columns {
      column-count: 3;
      column-gap: 22px;
    }
    .term-item {
      break-inside: avoid;
      -webkit-column-break-inside: avoid;
      page-break-inside: avoid;
      font-size: 12.5px;
      line-height: 1.35;
      color: #111827;
      margin: 0 0 6px 0;
    }
    .footer {
      display: flex;
      justify-content: space-between;
      align-items: flex-end;
      gap: 16px;
      margin-top: 24px;
      font-size: 14px;
      color: #6b7280;
      page-break-inside: avoid;
      break-inside: avoid;
    }
    .footer-left {
      display: flex;
      flex-direction: column;
      gap: 3px;
    }
    .footer-right {
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      text-align: right;
    }
    .signature-box {
      height: 48px;
      display: flex;
      align-items: flex-end;
      justify-content: flex-end;
      margin-bottom: 4px;
    }
    .signature-img {
      max-width: 160px;
      max-height: 48px;
      object-fit: contain;
    }
    .signature-line {
      width: 160px;
      border-top: 1px solid #6b7280;
      margin-bottom: 4px;
    }
    .signatory-name {
      font-size: 13.5px;
      font-weight: 600;
      color: #111827;
      margin-bottom: 2px;
    }
  </style>
</head>
<body>
  <div class="header">
    <div class="brand">
      ${showLogo ? `<img class="logo" src="${escapeHtml(logoSrc)}" />` : (gymSettings?.showLogoOnInvoice !== false ? '<div class="logo logo-demo">YOUR<br/>LOGO</div>' : '')}
      <div>
        <h1 class="gym-name">${escapeHtml(gymName)}</h1>
        ${branchDetails.slogan ? `<p class="slogan">${escapeHtml(branchDetails.slogan)}</p>` : ''}
        <p class="brand-meta">${escapeHtml(addressParts.length > 0 ? addressParts.join(', ') : 'Gym address (set in Settings > Branch details)')}</p>
        <p class="brand-meta">${escapeHtml(contactParts.length > 0 ? contactParts.join('  |  ') : 'Ph: gym phone (set in Settings > Branch details)')}</p>
        ${gymSettings?.gstin ? `<p class="brand-meta">GSTIN: ${escapeHtml(gymSettings.gstin)}</p>` : ''}
      </div>
    </div>
    <div class="meta">
      <p class="invoice-title">INVOICE</p>
      <p class="meta-line">Date: ${escapeHtml(invoiceDate)}</p>
      ${receiptNo ? `<p class="meta-line">Receipt: ${escapeHtml(receiptNo)}</p>` : ''}
      ${invoiceData.status ? `<p class="status-line">Status: ${escapeHtml(invoiceData.status)}</p>` : ''}
    </div>
  </div>

  <div class="details-grid">
    <div class="details-col">
      <p class="section-title">BILLED TO:</p>
      <div class="billed-to-body">
        ${memberPhotoSrc ? `<img class="member-photo" src="${escapeHtml(memberPhotoSrc)}" />` : ''}
        <div class="billed-to-fields">
          ${billedToLines.join('')}
        </div>
      </div>
    </div>
    ${membershipLines.length > 0 ? `
    <div class="details-col">
      <p class="section-title">MEMBERSHIP DETAILS:</p>
      ${membershipLines.join('')}
    </div>` : ''}
  </div>

  <table>
    <thead>
      <tr>
        <th>Description</th>
        <th class="text-center" style="width: 55px;">Qty</th>
        <th class="text-right" style="width: 95px;">Rate (Rs)</th>
        <th class="text-right" style="width: 95px;">Amount (Rs)</th>
      </tr>
    </thead>
    <tbody>
      ${rows.map((r) => `
      <tr>
        <td>${escapeHtml(r.description)}</td>
        <td class="text-center">${escapeHtml(r.qty)}</td>
        <td class="text-right">${escapeHtml(formatMoney(r.rate))}</td>
        <td class="text-right">${escapeHtml(formatMoney(r.amount))}</td>
      </tr>`).join('')}
    </tbody>
  </table>

  <div class="summary-bar">
    ${summaryBarHtml}
  </div>

  ${termsHtml ? `
  <div class="terms">
    <p class="terms-title">Terms &amp; Conditions:</p>
    <div class="terms-columns"${termsColCount < 3 ? ` style="column-count: ${termsColCount};"` : ''}>
      ${termsHtml}
    </div>
  </div>` : ''}

  <div class="footer">
    <div class="footer-left">
      <span>Generated by EZTRACK</span>
      ${createdBy ? `<span>Bill created by: ${escapeHtml(createdBy)}</span>` : ''}
    </div>
    <div class="footer-right">
      <div class="signature-box">
        ${signatureSrc ? `<img class="signature-img" src="${escapeHtml(signatureSrc)}" />` : ''}
      </div>
      <div class="signature-line"></div>
      ${authorizedSignatory ? `<span class="signatory-name">${escapeHtml(authorizedSignatory)}</span>` : ''}
      <span>Authorized Signatory</span>
    </div>
  </div>
</body>
</html>`;
}

/**
 * Print HTML to a PDF file and save it in the cache folder.
 */
export async function printHtmlToCacheFile(printOptions, fileName) {
  const result = await Print.printToFileAsync(printOptions);
  const uri = result?.uri;
  if (!uri) {
    throw new Error('Failed to generate PDF file');
  }

  const cacheDir = FileSystem.cacheDirectory;
  if (!cacheDir) {
    return uri;
  }

  const targetUri = `${cacheDir}${fileName}`;
  try {
    await FileSystem.deleteAsync(targetUri, { idempotent: true });
    await FileSystem.copyAsync({ from: uri, to: targetUri });
    try {
      await FileSystem.deleteAsync(uri, { idempotent: true });
    } catch (_) {}
    return targetUri;
  } catch (_) {
    // Expo Go cannot read the print folder.
    try {
      const b64Result = await Print.printToFileAsync({ ...printOptions, base64: true });
      if (!b64Result?.base64) {
        return uri;
      }
      const encoding = FileSystem.EncodingType?.Base64 || 'base64';
      await FileSystem.writeAsStringAsync(targetUri, b64Result.base64, { encoding });
      return targetUri;
    } catch (_) {
      return uri;
    }
  }
}

/**
 * Generate a branded invoice PDF file via expo-print and return its local file URI.
 */
export async function generateInvoicePdf(invoice, options = {}) {
  if (!invoice) {
    throw new Error('Invoice data is required to generate PDF');
  }

  const member = options.member || null;
  const mergedInvoice = {
    ...invoice,
    memberId: invoice.memberId || member?.id || null,
    customerName: invoice.customerName || member?.Name,
    customerWhatsapp: invoice.customerWhatsapp || member?.Whatsapp || invoice.customerPhone,
    customerPhone: invoice.customerPhone || member?.Mobile,
    customerAddress: invoice.customerAddress || member?.Address,
    clientNumber: invoice.clientNumber ?? member?.MembershipReceiptnumber,
    gender: invoice.gender ?? invoice.Gender ?? member?.Gender,
    age: invoice.age ?? invoice.Age ?? member?.Age,
    Aadhaar: invoice.Aadhaar || member?.Aadhaar,
    planType: invoice.planType || invoice.PlanType || member?.PlanType,
    planPeriod: invoice.planPeriod || invoice.PlanPeriod || member?.PlanPeriod,
    dateOfJoining: invoice.dateOfJoining || invoice.DateOfJoining || member?.DateOfJoining,
    dateOfReJoin: invoice.dateOfReJoin || invoice.DateOfReJoin || member?.DateOfReJoin,
    dateOfRenewal:
      invoice.dateOfRenewal ||
      invoice.DateOfRenewal ||
      (detectBillCategory(invoice) === 'renewal' ? invoice.invoiceDate || member?.LastPaymentDate : undefined),
    expiryDate:
      invoice.expiryDate ||
      invoice.MembershipExpiryDate ||
      invoice.admission_expiry_date ||
      member?.MembershipExpiryDate ||
      member?.admission_expiry_date,
    nextDueDate: invoice.nextDueDate || invoice.NextDuedate || member?.NextDuedate,
    renewalReceiptNumber:
      invoice.renewalReceiptNumber ?? invoice.RenewalReceiptNumber ?? member?.RenewalReceiptNumber,
    ptPlanType: invoice.ptPlanType || member?.ptPlanType,
    ptPlanPeriod: invoice.ptPlanPeriod || member?.ptPlanPeriod,
    billType: invoice.billType || invoice.Billtype || invoice.invoiceType || member?.Billtype,
    hasImage: invoice.hasImage ?? member?.hasImage,
  };

  if (!mergedInvoice.memberPhotoBase64) {
    const localUri = options.photoUri || mergedInvoice.localPhotoUri;
    if (localUri) {
      const localDataUri = await readLocalPhotoAsDataUri(localUri);
      if (localDataUri) {
        mergedInvoice.memberPhotoBase64 = localDataUri;
      }
    }
    if (!mergedInvoice.memberPhotoBase64 && mergedInvoice.memberId && mergedInvoice.hasImage !== false) {
      const remoteDataUri = await fetchMemberPhotoBase64(mergedInvoice.memberId);
      if (remoteDataUri) {
        mergedInvoice.memberPhotoBase64 = remoteDataUri;
      }
    }
  }

  let branchDetails = options.branchDetails;
  let gymSettings = options.gymSettings;
  let termsPoints = options.termsPoints;

  if (!branchDetails || !gymSettings || !termsPoints) {
    const ctx = await fetchInvoicePdfContext({
      branchId: mergedInvoice.branchId || options.branchId || null,
      gymId: options.gymId || null,
    });
    if (!branchDetails) branchDetails = ctx.branchDetails;
    if (!gymSettings) gymSettings = ctx.gymSettings;
    if (!termsPoints) termsPoints = ctx.termsPoints;
  }

  const html = buildInvoiceHtml(
    mergedInvoice,
    branchDetails || {},
    gymSettings || {},
    termsPoints || [],
    options.gymName
  );

  const safeName = String(mergedInvoice.customerName || 'Customer')
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 32);
  const dateStr = new Date().toISOString().slice(0, 10);
  const fileName = options.fileName || `Invoice_${safeName}_${dateStr}.pdf`;
  return printHtmlToCacheFile({ html }, fileName);
}

/**
 * Open the native OS share sheet for a generated invoice PDF file URI via expo-sharing.
 */
export async function shareInvoicePdf(uri, options = {}) {
  if (!uri) {
    throw new Error('PDF file URI is required');
  }
  const available = await Sharing.isAvailableAsync();
  if (!available) {
    throw new Error('Sharing is not available on this device');
  }
  await Sharing.shareAsync(uri, {
    mimeType: 'application/pdf',
    UTI: 'com.adobe.pdf',
    dialogTitle: options.dialogTitle || 'Share Invoice PDF',
  });
}
