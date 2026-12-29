import { Linking, Alert, Platform } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import EztrackWhatsApp from '../../modules/eztrack-whatsapp';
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

/** Add the discount and the additional amount of a bill to the message. */
export function appendBillExtras(message, invoiceData = {}) {
  const items = invoiceData.items || invoiceData.lineItems || [];
  const additional = items
    .filter((i) => i?.description === 'Additional amount')
    .reduce((sum, i) => sum + (Number(i.amount) || 0), 0);
  const discount = Number(invoiceData.discount) || 0;
  const lines = [];
  // Do not add a line that the message already has.
  const add = (line) => {
    if (!String(message).includes(line)) lines.push(line);
  };
  if (additional > 0) add(`Additional amount: ₹${additional.toLocaleString('en-IN')}`);
  if (discount > 0) add(`Discount: ₹${discount.toLocaleString('en-IN')}`);
  return lines.length ? `${message}\n\n${lines.join('\n')}` : message;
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
  const encoded = encodeURIComponent(message || '');
  // Open the WhatsApp app directly. Use the wa.me web link only when that fails.
  const appUrl = `whatsapp://send?phone=${formattedPhone}&text=${encoded}`;
  try {
    await Linking.openURL(appUrl);
    return appUrl;
  } catch (_) {
    const url = `https://wa.me/${formattedPhone}?text=${encoded}`;
    await Linking.openURL(url);
    return url;
  }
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

const WHATSAPP_PKG = 'com.whatsapp';
const WHATSAPP_BUSINESS_PKG = 'com.whatsapp.w4b';

async function isAppInstalled(pkg) {
  try {
    // Expo Go does not have this module, so load it only here.
    const RNShare = require('react-native-share').default;
    const res = await RNShare.isPackageInstalled(pkg);
    return Boolean(res?.isInstalled);
  } catch (_) {
    return false;
  }
}

// Ask the user to pick an app when both WhatsApp and WhatsApp Business exist.
function chooseWhatsAppApp() {
  return new Promise((resolve) => {
    Alert.alert('Send with', undefined, [
      { text: 'WhatsApp', onPress: () => resolve(WHATSAPP_PKG) },
      { text: 'WhatsApp Business', onPress: () => resolve(WHATSAPP_BUSINESS_PKG) },
      { text: 'Cancel', style: 'cancel', onPress: () => resolve(null) },
    ], { cancelable: true, onDismiss: () => resolve(null) });
  });
}

// WhatsApp reduces a photo to about 1600 px, so a larger image gives no gain.
const IMAGE_WIDTH = 1600;

/**
 * Send a bill or a reminder on WhatsApp as a PNG image with the message as its caption.
 * The image is made from the PDF. Open the customer's chat when the phone number is known.
 * If the native module is missing or fails, use the system share sheet with the PDF.
 */
export async function sendInvoiceOnWhatsApp({ phone, pdfUri, message, invoiceData = {} } = {}) {
  const text = appendBillExtras(message || buildFallbackMessage(invoiceData), invoiceData);
  if (!pdfUri) {
    if (!phone) throw new Error('No phone number or bill to send on WhatsApp');
    await openWhatsAppChat(phone, text);
    return;
  }

  if (Platform.OS === 'android' && EztrackWhatsApp?.sendImage) {
    const [hasWa, hasWaBiz] = await Promise.all([
      isAppInstalled(WHATSAPP_PKG),
      isAppInstalled(WHATSAPP_BUSINESS_PKG),
    ]);
    let packageName = null;
    if (hasWa && hasWaBiz) {
      packageName = await chooseWhatsAppApp();
      if (!packageName) return;
    } else if (hasWa) {
      packageName = WHATSAPP_PKG;
    } else if (hasWaBiz) {
      packageName = WHATSAPP_BUSINESS_PKG;
    }
    if (packageName) {
      try {
        const pngUri = await EztrackWhatsApp.pdfToPng(pdfUri, IMAGE_WIDTH);
        const contentUri = await FileSystem.getContentUriAsync(pngUri);
        await EztrackWhatsApp.sendImage(
          contentUri,
          text,
          formatPhoneForWhatsApp(phone) || null,
          packageName
        );
        return;
      } catch (_) {
        // Fall through to the share sheet.
      }
    }
  }

  await shareInvoicePdf(pdfUri, { dialogTitle: 'Send on WhatsApp' });
}
