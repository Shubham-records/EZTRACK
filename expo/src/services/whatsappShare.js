import { Linking, Alert, Platform } from 'react-native';
import { format } from 'date-fns';
import * as FileSystem from 'expo-file-system/legacy';
import EztrackWhatsApp from '../../modules/eztrack-whatsapp';
import { api } from './api';
import { saveWhatsAppTemplateCache, loadWhatsAppTemplateCache } from './financeCache';
import { fetchBranchDetailsForInvoice, formatDisplayDate } from './invoicePdf';

export { fetchBranchDetailsForInvoice };

export const NO_IMAGE_TEXT =
  'The bill image was not added. Only the text is in WhatsApp. Press Send there.';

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
export function buildFallbackMessage(invoiceData = {}, { withImage = true } = {}) {
  const gymName = toTitleCase(invoiceData.gymName || 'EZTRACK Gym');
  const attached = withImage ? ' Please find your invoice attached.' : '';
  return `Hi ${invoiceData.customerName || 'there'}! 🙏 Thank you for choosing ${gymName}.${attached} Stay fit! 💪`;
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

// Whole days from today to a date. Gives '' without a date and 0 for a past date.
function daysUntil(rawDate) {
  const match = formatDisplayDate(rawDate).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!match) return '';
  const today = new Date();
  const end = Date.UTC(Number(match[3]), Number(match[2]) - 1, Number(match[1]));
  const start = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  return String(Math.max(0, Math.round((end - start) / 86400000)));
}

// At most 2 decimals. A value that is not a number stays as it is.
const roundAmount = (value) =>
  Number.isFinite(Number(value)) ? Math.round(Number(value) * 100) / 100 : value;

/**
 * Render a WhatsApp template string by replacing placeholders with invoice/member values.
 * A placeholder without a value becomes an empty text.
 * Mirrors frontend/src/webapp/utils/whatsappShare.js renderTemplate.
 */
export function renderTemplate(template, data = {}) {
  if (!template) return '';
  // The plan ends on the next due date. MembershipExpiryDate is the end date of the admission fee.
  const expiry = data.nextDueDate || data.NextDuedate || data.expiryDate || data.MembershipExpiryDate;
  const total = data.total ?? 0;
  const paidAmount = data.paidAmount ?? total;
  const values = {
    customerName: data.customerName || data.memberName || 'Valued Customer',
    gymName: toTitleCase(data.gymName),
    receiptNumber: data.receiptNumber,
    total,
    paidAmount,
    balance: roundAmount(
      data.balance ?? Math.max(0, (Number(total) || 0) - (Number(paidAmount) || 0))
    ),
    expiryDate: formatDisplayDate(expiry),
    daysLeft: daysUntil(expiry),
    gymPhone: data.gymPhone,
    planType: data.planType || data.PlanType,
    planPeriod: data.planPeriod || data.PlanPeriod,
    date: data.date || formatDisplayDate(data.invoiceDate) || format(new Date(), 'dd/MM/yyyy'),
    paymentMode: data.paymentMode || 'CASH',
    branchName: data.branchName,
  };
  // A replacement function keeps a $ in a value as it is.
  return String(template).replace(/\{(\w+)\}/g, (_, name) =>
    Object.prototype.hasOwnProperty.call(values, name) ? String(values[name] ?? '') : ''
  );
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
 * The image is made from the PDF. The PDF itself is never sent.
 * Without the image, open the customer's chat with the text only.
 * Returns { imageAdded } or { cancelled: true }. The user must still press Send in WhatsApp.
 */
export async function sendInvoiceOnWhatsApp({ phone, pdfUri, message, invoiceData = {} } = {}) {
  const textFor = (withImage) =>
    appendBillExtras(message || buildFallbackMessage(invoiceData, { withImage }), invoiceData);

  if (pdfUri && Platform.OS === 'android' && EztrackWhatsApp?.sendImage) {
    const [hasWa, hasWaBiz] = await Promise.all([
      isAppInstalled(WHATSAPP_PKG),
      isAppInstalled(WHATSAPP_BUSINESS_PKG),
    ]);
    let packageName = null;
    if (hasWa && hasWaBiz) {
      packageName = await chooseWhatsAppApp();
      if (!packageName) return { cancelled: true };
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
          textFor(true),
          formatPhoneForWhatsApp(phone) || null,
          packageName
        );
        return { imageAdded: true };
      } catch (_) {
        // Open the chat with the text only.
      }
    }
  }

  if (!formatPhoneForWhatsApp(phone)) {
    throw new Error('No phone number. Add a phone number and try again.');
  }
  await openWhatsAppChat(phone, textFor(false));
  return { imageAdded: false };
}
