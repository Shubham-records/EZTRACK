import { api } from '@/lib/api';
import { formatDisplayDate } from './generateInvoicePDF';

/**
 * Capitalize the first letter of each word in a string (title case).
 * Used to ensure proper gym name formatting regardless of how it was stored.
 */
function toTitleCase(str) {
    if (!str) return str;
    return String(str).replace(/\b\w/g, (c) => c.toUpperCase());
}

// Lines for the discount and the additional amount. Templates have no placeholder for them.
// A line is not added when the message already gives that amount.
function buildAmountLines(data, message) {
    const has = (label, amount) =>
        new RegExp(`${label}\\D{0,6}(${amount}|${amount.toLocaleString('en-IN')})(?![\\d,])`, 'i').test(message);
    const additional = (data.items || [])
        .filter((item) => item.description === 'Additional amount')
        .reduce((sum, item) => sum + (Number(item.amount) || 0), 0);
    const discount = Number(data.discount) || 0;
    let lines = '';
    if (additional > 0 && !has('additional amount', additional)) lines += `\nAdditional amount: ₹${additional.toLocaleString('en-IN')}`;
    if (discount > 0 && !has('discount', discount)) lines += `\nDiscount: ₹${discount.toLocaleString('en-IN')}`;
    return lines ? `\n${lines}` : '';
}

/**
 * Share invoice via WhatsApp with customizable template messages.
 * Mobile: Uses navigator.share() to attach PDF directly.
 * Desktop: Downloads PDF + opens WhatsApp Web with greeting message.
 *
 * @param {string} phoneNumber     — Customer phone/WhatsApp number
 * @param {Blob}   pdfBlob         — Generated invoice PDF blob
 * @param {Object} invoiceData     — Invoice data for template rendering
 * @param {string} templateMessage — Pre-rendered WhatsApp template (already has placeholders replaced)
 */
export async function shareViaWhatsApp(phoneNumber, pdfBlob, invoiceData, templateMessage) {
    if (!phoneNumber) {
        console.warn("No phone number provided for WhatsApp sharing");
        return;
    }

    const formattedPhone = formatPhoneForWhatsApp(phoneNumber);
    const customerName = invoiceData.customerName || invoiceData.memberName || 'Customer';
    const dateStr = new Date().toLocaleDateString().replace(/\//g, '-');
    const fileName = `Invoice_${customerName.replace(/\s+/g, '_')}_${dateStr}.pdf`;

    // Use the template message if provided, otherwise fall back to simple greeting
    const baseMessage = templateMessage || buildFallbackMessage(invoiceData);
    const message = baseMessage + buildAmountLines(invoiceData, baseMessage);

    // Try mobile sharing with file attachment first
    if (isMobileDevice() && pdfBlob && navigator.canShare) {
        try {
            const file = new File([pdfBlob], fileName, { type: 'application/pdf' });
            const shareData = {
                text: message,
                files: [file],
            };

            if (navigator.canShare(shareData)) {
                await navigator.share(shareData);
                return; // Successfully shared via mobile share sheet
            }
        } catch (err) {
            if (err.name !== 'AbortError') {
                console.warn('Mobile share failed, falling back to desktop method', err);
            } else {
                return; // User cancelled the share
            }
        }
    }

    // Desktop fallback: Download PDF + open WhatsApp Web
    if (pdfBlob) {
        downloadPDF(pdfBlob, fileName);
    }

    // Open WhatsApp Web with pre-filled message after a short delay
    setTimeout(() => {
        const whatsappUrl = `https://web.whatsapp.com/send?phone=${formattedPhone}&text=${encodeURIComponent(message)}`;
        window.open(whatsappUrl, '_blank');
    }, 800);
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

// Today in the local time zone as dd/MM/yyyy.
function todayText() {
    const d = new Date();
    return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
}

/**
 * Render a template string by replacing placeholders with actual data.
 * A placeholder without a value becomes an empty text.
 *
 * @param {string} template    — Template with {placeholders}
 * @param {Object} data        — Data to fill placeholders
 * @returns {string} rendered message
 */
export function renderTemplate(template, data) {
    if (!template) return '';
    // The plan ends on the next due date, as in the reminders. MembershipExpiryDate is the
    // end date of the admission fee, so it is only the last choice.
    const expiry = data.nextDueDate || data.NextDuedate || data.expiryDate || data.MembershipExpiryDate;
    const total = data.total ?? 0;
    const paidAmount = data.paidAmount ?? total;
    const values = {
        customerName: data.customerName || data.memberName || 'Valued Customer',
        gymName: toTitleCase(data.gymName),
        receiptNumber: data.receiptNumber,
        total,
        paidAmount,
        balance: roundAmount(data.balance ?? Math.max(0, (Number(total) || 0) - (Number(paidAmount) || 0))),
        expiryDate: formatDisplayDate(expiry),
        daysLeft: daysUntil(expiry),
        gymPhone: data.gymPhone,
        planType: data.planType || data.PlanType,
        planPeriod: data.planPeriod || data.PlanPeriod,
        date: data.date || formatDisplayDate(data.invoiceDate) || todayText(),
        paymentMode: data.paymentMode || 'CASH',
        branchName: data.branchName,
    };
    return template.replace(/\{(\w+)\}/g, (_, name) =>
        Object.prototype.hasOwnProperty.call(values, name) ? String(values[name] ?? '') : ''
    );
}

/**
 * Fetch the WhatsApp template for a given billing type.
 *
 * @param {string} templateType — "Admission", "Re-Admission", "Renewal", "Protein"
 * @returns {Promise<string>} messageTemplate
 */
export async function fetchWhatsAppTemplate(templateType) {
    try {
        const res = await api.get(`/api/whatsapp-templates/${encodeURIComponent(templateType)}`);
        if (res.ok) {
            return res.data.messageTemplate || '';
        }
    } catch (e) {
        console.error('Failed to fetch WhatsApp template', e);
    }
    return '';
}

/**
 * Fetch branch/gym details for invoice generation.
 *
 * @param {string} branchId — optional branch ID
 * @returns {Promise<Object>} branchDetails including logoBase64
 */
export async function fetchBranchDetailsForInvoice(branchId = null) {
    try {
        const url = branchId
            ? `/api/branch-details/for-invoice?branch_id=${branchId}`
            : '/api/branch-details/for-invoice';
        const res = await api.get(url);
        if (!res.ok) return {};
        const details = res.data || {};

        // Also fetch logo as base64
        if (details.hasLogo) {
            try {
                const logoRes = await api.get('/api/branch-details/logo/base64');
                if (logoRes.ok) {
                    details.logoBase64 = logoRes.data.logo;
                }
            } catch (e) {
                console.warn('Failed to fetch logo', e);
            }
        }

        return details;
    } catch (e) {
        console.error('Failed to fetch branch details', e);
        return {};
    }
}

/**
 * Convert an image Blob or File to a JPEG or PNG data URL for jsPDF.
 */
export async function blobToPdfImageDataUrl(blob) {
    if (!blob) return null;
    try {
        const rawDataUrl = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(typeof reader.result === 'string' ? reader.result : null);
            reader.onerror = () => reject(new Error('FileReader failed'));
            reader.readAsDataURL(blob);
        });
        if (!rawDataUrl) return null;
        if (rawDataUrl.startsWith('data:image/png') || rawDataUrl.startsWith('data:image/jpeg') || rawDataUrl.startsWith('data:image/jpg')) {
            return rawDataUrl;
        }
        // Re-encode WebP or other browser-supported image formats to JPEG for jsPDF.
        return await new Promise((resolve) => {
            const img = new Image();
            img.onload = () => {
                try {
                    const canvas = document.createElement('canvas');
                    canvas.width = img.naturalWidth || img.width || 200;
                    canvas.height = img.naturalHeight || img.height || 200;
                    const ctx = canvas.getContext('2d');
                    if (!ctx) return resolve(null);
                    ctx.drawImage(img, 0, 0);
                    resolve(canvas.toDataURL('image/jpeg', 0.9));
                } catch (_) {
                    resolve(null);
                }
            };
            img.onerror = () => resolve(null);
            img.src = rawDataUrl;
        });
    } catch (_) {
        return null;
    }
}

/**
 * Fetch the member photo with a 5-second timeout and return a data URL or null.
 */
export async function fetchMemberPhotoDataUrl(memberId, timeoutMs = 5000) {
    if (!memberId) return null;
    try {
        const res = await api.getBlob(`/api/members/${encodeURIComponent(memberId)}/image`, { timeoutMs });
        if (!res.ok || !res.blob || res.blob.size === 0) return null;
        return await blobToPdfImageDataUrl(res.blob);
    } catch (_) {
        return null;
    }
}


// ────────── Helpers ──────────

function formatPhoneForWhatsApp(phone) {
    let p = String(phone).replace(/\D/g, '');
    if (p.length === 10) p = '91' + p; // India country code
    return p;
}

function isMobileDevice() {
    return /Android|iPhone|iPad|iPod|webOS|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
}

function downloadPDF(blob, fileName) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 100);
}

function buildFallbackMessage(invoiceData) {
    const gymName = toTitleCase(localStorage.getItem('eztracker_jwt_gymName_control_token') || 'EZTRACK Gym');
    return `Hi ${invoiceData.customerName || 'there'}! 🙏 Thank you for choosing ${gymName}. Please find your invoice attached. Stay fit! 💪`;
}
