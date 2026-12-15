import { Linking } from 'react-native';
import { api } from './api';
import { saveWhatsAppTemplateCache, loadWhatsAppTemplateCache } from './financeCache';
import { fetchBranchDetailsForInvoice, shareInvoicePdf } from './invoicePdf';

export { fetchBranchDetailsForInvoice };

function toTitleCase(str) {
  if (!str) return str;
  return String(str).replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Normalize a phone number to digits-only with 91 country prefix for 10-digit Indian numbers. */
export function formatPhoneForWhatsApp(phone) {
  let p = String(phone || '').replace(/\D/g, '');
  if (p.length === 10) p = `91${p}`;
  return p;
}

/** Build the default WhatsApp greeting message when no server/cached template is available. */
export function buildFallbackMessage(invoiceData = {}) {
  const gymName = toTitleCase(invoiceData.gymName || 'EZTRACK Gym');
  return `Hi ${invoiceData.customerName || 'there'}! 🙏 Thank you for choosing ${gymName}. Please find your invoice attached. Stay fit! 💪`;
}

/**
 * Render a WhatsApp template string by replacing supported placeholders with invoice/member values.
 * Mirrors frontend/src/webapp/utils/whatsappShare.js renderTemplate.
 */
export function renderTemplate(template, data = {}) {
  if (!template) return '';
  return String(template)
    .replace(/{customerName}/g, data.customerName || data.memberName || 'Valued Customer')
    .replace(/{gymName}/g, toTitleCase(data.gymName) || '')
    .replace(/{total}/g, data.total != null ? String(data.total) : '0')
    .replace(
      /{paidAmount}/g,
      data.paidAmount != null ? String(data.paidAmount) : String(data.total ?? '0')
    )
    .replace(/{balance}/g, data.balance != null ? String(data.balance) : '0')
    .replace(/{planType}/g, data.planType || data.PlanType || '')
    .replace(/{planPeriod}/g, data.planPeriod || data.PlanPeriod || '')
    .replace(/{date}/g, data.date || new Date().toLocaleDateString('en-IN'))
    .replace(/{paymentMode}/g, data.paymentMode || 'CASH')
    .replace(/{branchName}/g, data.branchName || '')
    .replace(/{expiryDate}/g, data.expiryDate || data.MembershipExpiryDate || '')
    .replace(/{receiptNumber}/g, data.receiptNumber || data.MembershipReceiptnumber || '');
}

/**
 * Fetch the WhatsApp message template for `templateType` ('Admission' | 'Re-Admission' | 'Renewal' | 'Protein'),
 * caching per gym for offline use.
 */
export async function fetchWhatsAppTemplate(templateType, { gymId = null } = {}) {
  if (!templateType) return '';
  try {
    const res = await api.get(`/api/whatsapp-templates/${encodeURIComponent(templateType)}`);
    if (res.ok && res.data) {
      const msg = res.data.messageTemplate || '';
      await saveWhatsAppTemplateCache(templateType, msg, gymId);
      return msg;
    }
  } catch (_) {}

  const cached = await loadWhatsAppTemplateCache(templateType, gymId);
  return cached || '';
}

/** Open WhatsApp chat via https://wa.me with a pre-filled message. */
export async function openWhatsAppChat(phoneNumber, message) {
  const formattedPhone = formatPhoneForWhatsApp(phoneNumber);
  if (!formattedPhone) {
    throw new Error('No valid phone number provided for WhatsApp');
  }
  const url = `https://wa.me/${formattedPhone}?text=${encodeURIComponent(message || '')}`;
  await Linking.openURL(url);
  return url;
}

/**
 * Share an invoice via WhatsApp (opening wa.me chat with rendered message) and/or
 * sharing the generated PDF file via expo-sharing.
 */
export async function shareViaWhatsApp(
  phoneNumber,
  pdfUri,
  invoiceData = {},
  templateMessage = '',
  options = {}
) {
  const message = templateMessage || buildFallbackMessage(invoiceData);
  const mode = options.mode || 'auto'; // 'auto' | 'chat' | 'pdf' | 'both'

  if (mode === 'pdf') {
    if (!pdfUri) throw new Error('PDF URI is required to share file');
    await shareInvoicePdf(pdfUri, { dialogTitle: options.dialogTitle || 'Share Invoice PDF' });
    return;
  }

  if (mode === 'chat') {
    await openWhatsAppChat(phoneNumber, message);
    return;
  }

  if (mode === 'both') {
    if (pdfUri) {
      await shareInvoicePdf(pdfUri, { dialogTitle: options.dialogTitle || 'Share Invoice PDF' });
    }
    if (phoneNumber) {
      await openWhatsAppChat(phoneNumber, message);
    }
    return;
  }

  // 'auto': open WhatsApp chat with message when phone is provided; share PDF when only PDF or requested
  if (phoneNumber) {
    await openWhatsAppChat(phoneNumber, message);
  } else if (pdfUri) {
    await shareInvoicePdf(pdfUri, { dialogTitle: options.dialogTitle || 'Share Invoice PDF' });
  } else {
    throw new Error('No phone number or PDF provided for WhatsApp sharing');
  }
}

/**
 * Send an invoice on WhatsApp with one tap and no question dialog.
 * - PDF and message: open WhatsApp with the PDF and the message together.
 * - Message only (no PDF): open the WhatsApp chat with the message.
 * The direct PDF + message send needs a native share module. Until it is in the
 * build, the PDF goes through the Android share sheet.
 */
export async function sendInvoiceOnWhatsApp({ phone, pdfUri, message, invoiceData = {} } = {}) {
  const text = message || buildFallbackMessage(invoiceData);
  if (pdfUri) {
    await shareInvoicePdf(pdfUri, { dialogTitle: 'Send invoice on WhatsApp' });
    return;
  }
  if (!phone) {
    throw new Error('No phone number or PDF to send on WhatsApp');
  }
  await openWhatsAppChat(phone, text);
}
