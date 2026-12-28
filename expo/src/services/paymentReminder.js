import * as Print from 'expo-print';
import * as FileSystem from 'expo-file-system/legacy';
import { api } from './api';
import { fetchBranchDetailsForInvoice } from './invoicePdf';
import { sendInvoiceOnWhatsApp } from './whatsappShare';

const escapeHtml = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]
  );

/** Build the reminder card. The page is 400 pt wide, so the text stays large in WhatsApp. */
export function buildReminderHtml(reminder, logoSrc = '') {
  const gymName = reminder.gymName || 'EZTRACK Gym';
  const amount = Number(reminder.amount || 0).toLocaleString('en-IN');
  const rows = [
    ['Name', reminder.customerName],
    ['For', reminder.purpose],
    ['Due date', reminder.dueDate],
  ].filter(([, value]) => value);
  const logo = logoSrc
    ? `<img class="logo" src="${escapeHtml(logoSrc)}" />`
    : `<div class="letter">${escapeHtml(gymName.trim().charAt(0).toUpperCase())}</div>`;

  return `<!DOCTYPE html><html><head><meta charset="utf-8" /><style>
    @page { margin: 0; }
    * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    body { margin: 0; padding: 20px 28px; font-family: Roboto, Arial, sans-serif; color: #18181b; text-align: center; }
    .logo { width: 72px; height: 72px; object-fit: contain; }
    .letter { width: 64px; height: 64px; line-height: 64px; margin: 0 auto; border-radius: 32px; background: #0f766e; color: #fff; font-size: 30px; font-weight: 700; }
    .gym { margin: 12px 0 14px; font-size: 23px; font-weight: 700; }
    .label { padding-top: 14px; border-top: 1px solid #d4d4d8; font-size: 15px; color: #71717a; }
    .amount { margin: 4px 0 14px; font-size: 44px; font-weight: 800; }
    table { width: 100%; border-collapse: collapse; font-size: 16px; }
    td { padding: 7px 0; border-top: 1px solid #ececef; text-align: right; font-weight: 600; }
    td:first-child { width: 90px; text-align: left; font-weight: 400; color: #71717a; }
    .brand { margin-top: 14px; font-size: 12px; color: #a1a1aa; }
  </style></head><body>
    ${logo}
    <div class="gym">${escapeHtml(gymName)}</div>
    <div class="label">Payment due</div>
    <div class="amount">\u20B9 ${amount}</div>
    <table>${rows.map(([k, v]) => `<tr><td>${k}</td><td>${escapeHtml(v)}</td></tr>`).join('')}</table>
    <div class="brand">Sent with EZTRACK</div>
  </body></html>`;
}

/** Send a payment reminder (image and message) for one pending balance. */
export async function sendPaymentReminder(balanceId, { gymId = null } = {}) {
  const res = await api.get(`/api/invoices/pending/${balanceId}/whatsapp-link`);
  if (!res.ok || !res.data?.phone) {
    throw new Error(api.extractErrorMessage(res.data, 'No phone number available'));
  }
  const reminder = res.data;
  const branch = await fetchBranchDetailsForInvoice(null, { gymId });
  const rawLogo = branch?.logoBase64 || '';
  const logoSrc = rawLogo && !rawLogo.startsWith('data:') ? `data:image/png;base64,${rawLogo}` : rawLogo;

  const { uri } = await Print.printToFileAsync({
    html: buildReminderHtml(reminder, logoSrc),
    width: 400,
    height: 560,
  });
  const pdfUri = `${FileSystem.cacheDirectory}Payment_Reminder.pdf`;
  await FileSystem.deleteAsync(pdfUri, { idempotent: true });
  await FileSystem.moveAsync({ from: uri, to: pdfUri });
  await sendInvoiceOnWhatsApp({ phone: reminder.phone, pdfUri, message: reminder.message });
}
