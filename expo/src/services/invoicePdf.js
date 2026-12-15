import * as Print from 'expo-print';
import * as Sharing from 'expo-sharing';
import * as FileSystem from 'expo-file-system/legacy';
import { api } from './api';
import { saveFinanceCache, loadFinanceCache } from './financeCache';

const CACHE_KEYS = {
  SETTINGS: 'pdf_gym_settings',
  TERMS: 'pdf_terms_points',
  branch: (branchId) => `pdf_branch_${branchId || 'default'}`,
};

const PDF_FETCH_TIMEOUT_MS = 5000;

const DEFAULT_PDF_SETTINGS = {
  invoicePrefix: 'EZT-',
  showLogoOnInvoice: true,
  enableGST: false,
  memberGSTPercent: 18,
  gstin: '',
};

const DEFAULT_BRANCH_DETAILS = {
  gymName: 'EZTRACK Gym',
};

function formatDisplayDate(rawDate) {
  if (!rawDate) return new Date().toLocaleDateString('en-IN');
  const str = String(rawDate).trim();
  const dmy = str.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (dmy) return str;
  const parsed = new Date(str);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toLocaleDateString('en-IN');
  }
  return str || new Date().toLocaleDateString('en-IN');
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
  return `Rs ${num.toLocaleString('en-IN')}`;
}

function maskTail(value, visibleCount = 4, maskChar = '*') {
  const str = String(value || '').trim();
  if (!str) return '';
  if (str.length < visibleCount) return str;
  const hiddenLen = Math.max(4, Math.min(8, str.length - visibleCount + 2));
  return `${maskChar.repeat(hiddenLen)}${str.slice(-visibleCount)}`;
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
  const [branchDetails, settingsRes, termsRes] = await Promise.all([
    fetchBranchDetailsForInvoice(branchId, { gymId }).catch(() => ({ ...DEFAULT_BRANCH_DETAILS })),
    api
      .get('/api/settings', { skipOfflineQueue: true, timeoutMs: PDF_FETCH_TIMEOUT_MS })
      .catch(() => ({ ok: false, data: null })),
    api
      .get('/api/terms', { skipOfflineQueue: true, timeoutMs: PDF_FETCH_TIMEOUT_MS })
      .catch(() => ({ ok: false, data: null })),
  ]);

  let gymSettings = { ...DEFAULT_PDF_SETTINGS };
  if (settingsRes?.ok && settingsRes.data && typeof settingsRes.data === 'object') {
    gymSettings = { ...DEFAULT_PDF_SETTINGS, ...settingsRes.data };
    try {
      await saveFinanceCache(CACHE_KEYS.SETTINGS, gymSettings, gymId);
    } catch (_) {}
  } else {
    try {
      const cachedSettings = await loadFinanceCache(CACHE_KEYS.SETTINGS, gymId);
      if (cachedSettings?.data && typeof cachedSettings.data === 'object') {
        gymSettings = { ...DEFAULT_PDF_SETTINGS, ...cachedSettings.data };
      }
    } catch (_) {}
  }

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

function buildInvoiceHtml(invoiceData, branchDetails = {}, gymSettings = {}, termsPoints = [], fallbackGymName = 'EZTRACK Gym') {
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

  const invoiceDate = formatDisplayDate(invoiceData.invoiceDate);

  const receiptNo = invoiceData.id
    ? `${gymSettings?.invoicePrefix || 'EZT-'}${String(invoiceData.id).slice(0, 8).toUpperCase()}`
    : invoiceData.receiptNumber || '';

  const customerName = invoiceData.customerName || invoiceData.memberName || 'N/A';
  const clientNum = invoiceData.clientNumber || invoiceData.MembershipReceiptnumber;
  const rawPhone = invoiceData.customerPhone || invoiceData.Mobile;
  const rawWa = invoiceData.customerWhatsapp || invoiceData.Whatsapp;
  const rawAddr = invoiceData.customerAddress || invoiceData.Address;
  const rawAadhaar = invoiceData.Aadhaar;

  // The invoice goes to the member, so show their full phone and address.
  const maskedPhone = rawPhone ? String(rawPhone) : '';
  const maskedWa = rawWa ? String(rawWa) : '';
  const maskedAddr = rawAddr ? String(rawAddr) : '';
  const maskedAadhaar = rawAadhaar ? maskTail(rawAadhaar, 4, '*') : '';

  const hasMembershipDetails = Boolean(
    invoiceData.planType || invoiceData.PlanType || invoiceData.planPeriod || invoiceData.PlanPeriod
  );

  // Build line items matching web generateInvoicePDF.js
  const rawItems = Array.isArray(invoiceData.items) && invoiceData.items.length > 0
    ? invoiceData.items
    : Array.isArray(invoiceData.lineItems) && invoiceData.lineItems.length > 0
    ? invoiceData.lineItems
    : null;

  let computedSubTotal = 0;
  const rows = [];
  if (rawItems) {
    rawItems.forEach((item) => {
      const qty = Number(item.quantity) || 1;
      const rate = parseFloat(item.rate ?? item.amount ?? 0) || 0;
      const amount = parseFloat(item.amount ?? qty * rate) || 0;
      computedSubTotal += amount;
      rows.push({
        description: item.description || 'Item',
        qty,
        rate,
        amount,
      });
    });
  } else {
    const desc = invoiceData.editReason || invoiceData.billType || invoiceData.Billtype || 'Membership Fees';
    const totalVal = Number(invoiceData.total) || 0;
    computedSubTotal = totalVal;
    rows.push({
      description: desc,
      qty: 1,
      rate: totalVal,
      amount: totalVal,
    });
  }

  const subTotal = invoiceData.subTotal !== undefined && invoiceData.subTotal !== null
    ? Number(invoiceData.subTotal)
    : computedSubTotal;
  const total = invoiceData.total !== undefined && invoiceData.total !== null
    ? Number(invoiceData.total)
    : subTotal;
  const tax = Number(invoiceData.tax) || 0;
  const discount = Number(invoiceData.discount) || 0;
  const hasPaidAmount = invoiceData.paidAmount !== undefined && invoiceData.paidAmount !== null;
  const paidAmount = hasPaidAmount ? Number(invoiceData.paidAmount) || 0 : total;
  const balance = Math.max(0, total - paidAmount);

  const logoSrc = normalizeLogoSrc(branchDetails.logoBase64);
  const showLogo = gymSettings?.showLogoOnInvoice !== false && Boolean(logoSrc);

  const termsHtml = (Array.isArray(termsPoints) ? termsPoints : [])
    .map((term) => htmlToPlainText(term?.text || ''))
    .filter(Boolean)
    .map((plain) => `<p class="term-item">${escapeHtml(plain).replace(/\n/g, '<br />')}</p>`)
    .join('');

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <style>
    * { box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      color: #111827;
      margin: 0;
      padding: 24px;
      font-size: 18px;
      line-height: 1.45;
    }
    .header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      border-bottom: 1.5px solid #d1d5db;
      padding-bottom: 14px;
      margin-bottom: 16px;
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
      font-size: 30px;
      font-weight: 800;
      color: #000;
      margin: 0;
    }
    .slogan {
      font-size: 15px;
      font-style: italic;
      color: #6b7280;
      margin: 2px 0 4px 0;
    }
    .brand-meta {
      font-size: 15px;
      color: #4b5563;
      margin: 2px 0;
    }
    .meta {
      text-align: right;
    }
    .invoice-title {
      font-size: 27px;
      font-weight: 800;
      letter-spacing: 0.5px;
      margin: 0 0 6px 0;
    }
    .meta-line {
      font-size: 16.5px;
      color: #374151;
      margin: 2px 0;
    }
    .status-line {
      font-size: 16.5px;
      font-weight: 700;
      color: #000;
      margin-top: 4px;
    }
    .details-grid {
      display: flex;
      justify-content: space-between;
      gap: 20px;
      margin-bottom: 18px;
    }
    .details-col {
      flex: 1;
    }
    .section-title {
      font-size: 16.5px;
      font-weight: 800;
      letter-spacing: 0.4px;
      color: #111827;
      margin: 0 0 6px 0;
      text-transform: uppercase;
    }
    .detail-line {
      font-size: 16.5px;
      color: #374151;
      margin: 3px 0;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      margin-bottom: 18px;
    }
    th {
      background-color: #282828;
      color: #ffffff;
      font-size: 16.5px;
      font-weight: 700;
      padding: 8px 10px;
      text-align: left;
      white-space: nowrap;
      border: 1px solid #282828;
    }
    td {
      padding: 8px 10px;
      border: 1px solid #e5e7eb;
      font-size: 16.5px;
      color: #111827;
    }
    .text-center { text-align: center; }
    .text-right { text-align: right; }
    .summary-wrap {
      display: flex;
      justify-content: flex-end;
      margin-bottom: 18px;
    }
    .summary-box {
      width: 360px;
      background-color: #f8f8f8;
      border: 1px solid #e5e7eb;
      border-radius: 6px;
      padding: 12px 14px;
    }
    .summary-heading {
      font-size: 18px;
      font-weight: 800;
      margin: 0 0 8px 0;
    }
    .summary-row {
      display: flex;
      justify-content: space-between;
      font-size: 16.5px;
      margin: 4px 0;
      color: #1f2937;
    }
    .summary-total {
      display: flex;
      justify-content: space-between;
      font-size: 19.5px;
      font-weight: 800;
      border-top: 1px solid #d1d5db;
      padding-top: 6px;
      margin-top: 6px;
      margin-bottom: 4px;
      color: #000;
    }
    .balance-due {
      color: #dc2626;
      font-weight: 700;
    }
    .terms {
      border-top: 1px solid #d1d5db;
      padding-top: 10px;
      margin-top: 16px;
    }
    .terms-title {
      font-size: 16.5px;
      font-weight: 700;
      margin: 0 0 6px 0;
    }
    .term-item {
      font-size: 14.25px;
      color: #4b5563;
      margin: 0 0 6px 0;
    }
    .footer {
      display: flex;
      justify-content: space-between;
      margin-top: 28px;
      padding-top: 10px;
      border-top: 1px solid #e5e7eb;
      font-size: 15px;
      color: #6b7280;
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
      <p class="detail-line">Name: ${escapeHtml(customerName)}</p>
      ${clientNum ? `<p class="detail-line">Client #: ${escapeHtml(clientNum)}</p>` : ''}
      ${maskedPhone ? `<p class="detail-line">Mobile: ${escapeHtml(maskedPhone)}</p>` : ''}
      ${maskedWa ? `<p class="detail-line">WhatsApp: ${escapeHtml(maskedWa)}</p>` : ''}
      ${maskedAddr ? `<p class="detail-line">Address: ${escapeHtml(maskedAddr)}</p>` : ''}
      ${maskedAadhaar ? `<p class="detail-line">Aadhaar: ${escapeHtml(maskedAadhaar)}</p>` : ''}
    </div>
    ${hasMembershipDetails ? `
    <div class="details-col">
      <p class="section-title">MEMBERSHIP DETAILS:</p>
      ${(invoiceData.billType || invoiceData.Billtype || invoiceData.editReason)
        ? `<p class="detail-line">Type: ${escapeHtml(invoiceData.billType || invoiceData.Billtype || invoiceData.editReason)}</p>` : ''}
      ${(invoiceData.planType || invoiceData.PlanType)
        ? `<p class="detail-line">Plan: ${escapeHtml(invoiceData.planType || invoiceData.PlanType)}</p>` : ''}
      ${(invoiceData.planPeriod || invoiceData.PlanPeriod)
        ? `<p class="detail-line">Duration: ${escapeHtml(invoiceData.planPeriod || invoiceData.PlanPeriod)}</p>` : ''}
      ${(invoiceData.dateOfJoining || invoiceData.DateOfJoining)
        ? `<p class="detail-line">Join Date: ${escapeHtml(invoiceData.dateOfJoining || invoiceData.DateOfJoining)}</p>` : ''}
      ${(invoiceData.expiryDate || invoiceData.MembershipExpiryDate)
        ? `<p class="detail-line">Expiry: ${escapeHtml(invoiceData.expiryDate || invoiceData.MembershipExpiryDate)}</p>` : ''}
      ${(invoiceData.nextDueDate || invoiceData.NextDuedate)
        ? `<p class="detail-line">Next Due: ${escapeHtml(invoiceData.nextDueDate || invoiceData.NextDuedate)}</p>` : ''}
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

  <div class="summary-wrap">
    <div class="summary-box">
      <p class="summary-heading">Payment Summary</p>
      <div class="summary-row">
        <span>Sub Total:</span>
        <span>${escapeHtml(formatMoney(subTotal))}</span>
      </div>
      ${(gymSettings?.enableGST && tax > 0) || tax > 0 ? `
      <div class="summary-row">
        <span>GST (${escapeHtml(gymSettings?.memberGSTPercent || 18)}%):</span>
        <span>${escapeHtml(formatMoney(tax))}</span>
      </div>` : ''}
      ${discount > 0 ? `
      <div class="summary-row">
        <span>Discount:</span>
        <span>-${escapeHtml(formatMoney(discount))}</span>
      </div>` : ''}
      <div class="summary-total">
        <span>TOTAL:</span>
        <span>${escapeHtml(formatMoney(total))}</span>
      </div>
      ${hasPaidAmount ? `
      <div class="summary-row">
        <span>Paid:</span>
        <span>${escapeHtml(formatMoney(paidAmount))}</span>
      </div>` : ''}
      ${balance > 0 ? `
      <div class="summary-row balance-due">
        <span>Balance Due:</span>
        <span>${escapeHtml(formatMoney(balance))}</span>
      </div>` : ''}
      <div class="summary-row" style="margin-top: 6px;">
        <span>Mode: ${escapeHtml(invoiceData.paymentMode || 'CASH')}</span>
        <span></span>
      </div>
    </div>
  </div>

  ${termsHtml ? `
  <div class="terms">
    <p class="terms-title">Terms &amp; Conditions:</p>
    ${termsHtml}
  </div>` : ''}

  <div class="footer">
    <span>Generated by EZTRACK</span>
    <span>Authorized Signatory</span>
  </div>
</body>
</html>`;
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
    customerName: invoice.customerName || member?.Name,
    customerWhatsapp: invoice.customerWhatsapp || member?.Whatsapp || invoice.customerPhone,
    customerPhone: invoice.customerPhone || member?.Mobile,
    customerAddress: invoice.customerAddress || member?.Address,
    clientNumber: invoice.clientNumber || member?.MembershipReceiptnumber,
    Aadhaar: invoice.Aadhaar || member?.Aadhaar,
    planType: invoice.planType || member?.PlanType,
    planPeriod: invoice.planPeriod || member?.PlanPeriod,
    dateOfJoining: invoice.dateOfJoining || member?.DateOfJoining,
    expiryDate: invoice.expiryDate || member?.MembershipExpiryDate,
    nextDueDate: invoice.nextDueDate || member?.NextDuedate,
    billType: invoice.billType || invoice.Billtype || member?.Billtype,
  };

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

  const result = await Print.printToFileAsync({ html });
  const uri = result?.uri;
  if (!uri) {
    throw new Error('Failed to generate PDF file');
  }

  // Rename to a clean readable filename in cacheDirectory when possible
  try {
    const cacheDir = FileSystem.cacheDirectory;
    if (cacheDir) {
      const safeName = String(mergedInvoice.customerName || 'Customer')
        .replace(/[^a-zA-Z0-9_-]/g, '_')
        .slice(0, 32);
      const dateStr = new Date().toISOString().slice(0, 10);
      const fileName = options.fileName || `Invoice_${safeName}_${dateStr}.pdf`;
      const targetUri = `${cacheDir}${fileName}`;
      await FileSystem.copyAsync({ from: uri, to: targetUri });
      await FileSystem.deleteAsync(uri, { idempotent: true });
      return targetUri;
    }
  } catch (_) {}

  return uri;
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
