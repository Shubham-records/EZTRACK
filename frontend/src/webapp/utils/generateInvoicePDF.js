import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';

// Capitalize the first letter of each word (title case) for gym name display
function toTitleCase(str) {
    if (!str) return str;
    return String(str).replace(/\b\w/g, (c) => c.toUpperCase());
}

// Strip emojis and non-ASCII chars that jsPDF default font can't render
function sanitize(str) {
    if (!str) return '';
    return String(str).replace(/[^\x20-\x7E\xA0-\xFF\n\r]/g, '').trim();
}

// Convert HTML content to structured plain text preserving line breaks
function htmlToPlainText(html) {
    if (!html) return '';
    let text = String(html);
    // Replace block-level tags with newlines
    text = text.replace(/<br\s*\/?>/gi, '\n');
    text = text.replace(/<\/p>/gi, '\n\n');
    text = text.replace(/<\/div>/gi, '\n');
    text = text.replace(/<\/h[1-6]>/gi, '\n');
    text = text.replace(/<\/li>/gi, '\n');
    text = text.replace(/<li[^>]*>/gi, '  - ');
    text = text.replace(/<\/tr>/gi, '\n');
    text = text.replace(/<\/blockquote>/gi, '\n');
    // Strip remaining HTML tags
    text = text.replace(/<[^>]+>/g, '');
    // Decode HTML entities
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
    // Collapse multiple blank lines to max 2
    text = text.replace(/\n{3,}/g, '\n\n');
    return text.trim();
}

// The receipt number on the PDF. The WhatsApp message uses the same number.
export function invoiceReceiptNumber(invoiceData, gymSettings) {
    if (!invoiceData?.id) return '';
    return (gymSettings?.invoicePrefix ?? '') + String(invoiceData.id).slice(0, 8).toUpperCase();
}

// Format ISO or DD/MM/YYYY dates for display.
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

// Format currency with negative sign before Rs.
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
    if (digits.length >= 4) return '********' + digits.slice(-4);
    return s.length >= 4 ? '********' + s.slice(-4) : s;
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
    if (invoiceData.planType || invoiceData.PlanType || invoiceData.planPeriod || invoiceData.PlanPeriod) {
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
        const ptItem = rawItems.find((it) => String(it?.description || '').startsWith('Personal Training - '));
        if (ptItem) {
            return String(ptItem.description).replace(/^Personal Training -\s*/, '').trim();
        }
    }
    return '';
}

/**
 * Generate a comprehensive invoice PDF with gym branding, all billing details,
 * and terms & conditions.
 *
 * @param {Object} invoiceData     — Invoice data (items, total, customer, dates, etc.)
 * @param {Object} branchDetails   — Gym/branch details (name, logo, address, phone, etc.)
 * @param {Object} gymSettings     — GymSettings (GST, prefix, etc.)
 * @param {Array}  termsPoints     — Array of {text} for T&C
 * @returns {jsPDF} doc
 */
// Font scale for the whole invoice (user request: 1.5x). Line steps scale with it.
const FS = 1.5;

// Print one line; shrink the font (not below minSize) until the text fits maxWidth.
function fitText(doc, text, x, y, maxWidth, size, minSize, opts = {}) {
    let s = size;
    doc.setFontSize(s);
    while (s > minSize && doc.getTextWidth(text) > maxWidth) {
        s -= 0.5;
        doc.setFontSize(s);
    }
    doc.text(text, x, y, opts);
}

export function generateInvoicePDF(invoiceData, branchDetails = {}, gymSettings = {}, termsPoints = []) {
    termsPoints = termsForBill(termsPoints, invoiceData);
    const doc = new jsPDF();
    const pageWidth = doc.internal.pageSize.getWidth();

    // ──────────────── HEADER ────────────────
    const gymName = toTitleCase(branchDetails.gymName || localStorage.getItem('eztracker_jwt_gymName_control_token') || 'EZTRACK Gym');
    let headerY = 14;

    // Logo (if base64 provided in branchDetails.logoBase64)
    let logoEndX = 14;
    if (branchDetails.logoBase64) {
        try {
            doc.addImage(branchDetails.logoBase64, 'PNG', 14, headerY, 30, 30);
            logoEndX = 48;
        } catch (e) {
            console.warn('Failed to add logo to PDF', e);
        }
    } else {
        // Demo logo box: tells the gym owner that a logo can be set in Settings > Branch details.
        doc.setDrawColor(190);
        doc.setLineDashPattern([1, 1], 0);
        doc.rect(14, headerY, 30, 30);
        doc.setLineDashPattern([], 0);
        doc.setFontSize(7 * FS);
        doc.setTextColor(150);
        doc.text('YOUR', 29, headerY + 13, { align: 'center' });
        doc.text('LOGO', 29, headerY + 19, { align: 'center' });
        logoEndX = 48;
    }

    doc.setFontSize(18 * FS);
    doc.setFont(undefined, 'bold');
    doc.setTextColor(0); // Black
    const headerTextWidth = pageWidth - 14 - 58 - logoEndX; // keep clear of the INVOICE column
    fitText(doc, sanitize(gymName), logoEndX, headerY + 6 * FS, headerTextWidth, 18 * FS, 10);

    // Slogan
    if (branchDetails.slogan) {
        doc.setFontSize(8 * FS);
        doc.setFont(undefined, 'italic');
        doc.setTextColor(120);
        fitText(doc, sanitize(branchDetails.slogan), logoEndX, headerY + 12 * FS, headerTextWidth, 8 * FS, 7);
    }

    // Address line
    doc.setFont(undefined, 'normal');
    doc.setFontSize(8 * FS);
    doc.setTextColor(100);
    const addressParts = [branchDetails.address, branchDetails.city, branchDetails.state, branchDetails.pincode].filter(Boolean);
    // Demo text when not set, so the owner knows where to configure it.
    fitText(doc,
        sanitize(addressParts.length > 0 ? addressParts.join(', ') : 'Gym address (set in Settings > Branch details)'),
        logoEndX, headerY + 17 * FS, headerTextWidth, 8 * FS, 7
    );

    // Contact line
    const contactParts = [];
    if (branchDetails.phone) contactParts.push(`Ph: ${branchDetails.phone}`);
    if (branchDetails.whatsapp) contactParts.push(`WA: ${branchDetails.whatsapp}`);
    if (branchDetails.website) contactParts.push(branchDetails.website);
    fitText(doc,
        sanitize(contactParts.length > 0 ? contactParts.join('  |  ') : 'Ph: gym phone (set in Settings > Branch details)'),
        logoEndX, headerY + 21 * FS, headerTextWidth, 8 * FS, 7
    );

    // GSTIN
    if (gymSettings?.gstin) {
        fitText(doc, `GSTIN: ${gymSettings.gstin}`, logoEndX, headerY + 25 * FS, headerTextWidth, 8 * FS, 7);
    }

    // ──────────────── RIGHT SIDE: INVOICE META ────────────────
    doc.setFontSize(14 * FS);
    doc.setFont(undefined, 'bold');
    doc.setTextColor(0);
    doc.text('INVOICE', pageWidth - 14, headerY + 6 * FS, { align: 'right' });

    doc.setFontSize(9 * FS);
    doc.setFont(undefined, 'normal');
    doc.setTextColor(80);

    const invoiceDate = formatDisplayDate(invoiceData.invoiceDate) || new Date().toLocaleDateString('en-IN');
    doc.text(`Date: ${invoiceDate}`, pageWidth - 14, headerY + 12 * FS, { align: 'right' });

    if (invoiceData.id) {
        const receiptNo = invoiceReceiptNumber(invoiceData, gymSettings);
        doc.text(`Receipt: ${receiptNo}`, pageWidth - 14, headerY + 17 * FS, { align: 'right' });
    }

    if (invoiceData.status) {
        doc.setFont(undefined, 'bold');
        doc.setTextColor(0); // Always black for B&W
        doc.text(`Status: ${invoiceData.status}`, pageWidth - 14, headerY + 22 * FS, { align: 'right' });
    }

    // ──────────────── DIVIDER ────────────────
    const dividerY = headerY + 30 * FS;
    doc.setDrawColor(200);
    doc.setLineWidth(0.5);
    doc.line(14, dividerY, pageWidth - 14, dividerY);

    // ──────────────── CUSTOMER DETAILS + MEMBERSHIP DETAILS ────────────────
    const sectionTopY = dividerY + 7;
    const lineStep = 4.3 * FS;
    let detailY = sectionTopY;
    doc.setTextColor(0);
    doc.setFontSize(10 * FS);

    // Left column: Billed To
    doc.setFont(undefined, 'bold');
    doc.text('BILLED TO:', 14, detailY);
    doc.setFont(undefined, 'normal');
    doc.setFontSize(9 * FS);

    detailY += 5.5 * FS;

    // Place the member photo to the left of the text block when available.
    const photoSize = 26;
    const photoGap = 4;
    let hasPhoto = false;
    let photoBottomY = detailY;
    if (invoiceData.memberPhotoBase64 && typeof invoiceData.memberPhotoBase64 === 'string') {
        try {
            const imgFormat = invoiceData.memberPhotoBase64.startsWith('data:image/png') ? 'PNG' : 'JPEG';
            const photoTopY = detailY - 3.5;
            doc.addImage(invoiceData.memberPhotoBase64, imgFormat, 14, photoTopY, photoSize, photoSize);
            hasPhoto = true;
            photoBottomY = photoTopY + photoSize;
        } catch (e) {
            console.warn('Failed to add member photo to PDF', e);
        }
    }

    const leftTextX = hasPhoto ? 14 + photoSize + photoGap : 14;
    const leftMaxWidth = 103 - leftTextX; // keep a gap before the right column (x = 110)

    const PDF_SEP = '  \u2022  ';
    const printLeftLine = (label, rawVal) => {
        if (rawVal === null || rawVal === undefined) return;
        const val = sanitize(rawVal);
        if (!val) return;
        fitText(doc, `${label}: ${val}`, leftTextX, detailY, leftMaxWidth, 9 * FS, 7.5);
        detailY += lineStep;
    };

    // Wrap long text so that it stays readable and inside the column.
    const printWrapped = (text) => {
        doc.setFontSize(9 * FS);
        const wrappedLines = doc.splitTextToSize(text, leftMaxWidth);
        doc.text(wrappedLines, leftTextX, detailY);
        detailY += lineStep + (wrappedLines.length - 1) * 9 * FS * doc.getLineHeightFactor() / doc.internal.scaleFactor;
    };

    const nameVal = sanitize(invoiceData.customerName || invoiceData.memberName || invoiceData.Name);
    const rawClientNum = invoiceData.clientNumber ?? invoiceData.MembershipReceiptnumber;
    const clientVal = rawClientNum !== null && rawClientNum !== undefined ? sanitize(rawClientNum) : '';
    if (nameVal && clientVal) {
        printWrapped(`Name: ${nameVal} (Client #: ${clientVal})`);
    } else if (nameVal) {
        printWrapped(`Name: ${nameVal}`);
    } else if (clientVal) {
        fitText(doc, `Client #: ${clientVal}`, leftTextX, detailY, leftMaxWidth, 9 * FS, 7.5);
        detailY += lineStep;
    }

    const phoneVal = sanitize(invoiceData.customerPhone || invoiceData.Mobile);
    const waVal = sanitize(invoiceData.customerWhatsapp || invoiceData.Whatsapp);
    const phoneDigits = phoneVal.replace(/\D/g, '');
    const waDigits = waVal.replace(/\D/g, '');
    if (phoneDigits.length >= 10 && waDigits.length >= 10 && phoneDigits.slice(-10) === waDigits.slice(-10)) {
        fitText(doc, `Mobile / WhatsApp: ${phoneVal}`, leftTextX, detailY, leftMaxWidth, 9 * FS, 7.5);
        detailY += lineStep;
    } else {
        if (phoneVal) printLeftLine('Mobile', phoneVal);
        if (waVal) printLeftLine('WhatsApp', waVal);
    }

    const genderVal = sanitize(formatGender(invoiceData.gender ?? invoiceData.Gender));
    const ageRaw = invoiceData.age ?? invoiceData.Age;
    const ageVal = ageRaw !== null && ageRaw !== undefined && String(ageRaw).trim() !== '' ? sanitize(String(ageRaw)) : '';
    if (genderVal && ageVal) {
        fitText(doc, `Gender: ${genderVal}${PDF_SEP}Age: ${ageVal}`, leftTextX, detailY, leftMaxWidth, 9 * FS, 7.5);
        detailY += lineStep;
    } else if (genderVal) {
        printLeftLine('Gender', genderVal);
    } else if (ageVal) {
        printLeftLine('Age', ageVal);
    }

    const rawAddr = invoiceData.customerAddress || invoiceData.Address;
    if (rawAddr && sanitize(rawAddr)) {
        printWrapped(`Address: ${sanitize(rawAddr)}`);
    }

    printLeftLine('Aadhaar', maskAadhaarLast4(invoiceData.Aadhaar));

    if (hasPhoto) {
        detailY = Math.max(detailY, photoBottomY + 2);
    }

    // Resolve line items early so PT plan can be inferred when re-downloading.
    const rawItems = Array.isArray(invoiceData.items) && invoiceData.items.length > 0
        ? invoiceData.items
        : Array.isArray(invoiceData.lineItems) && invoiceData.lineItems.length > 0
        ? invoiceData.lineItems
        : null;

    // Right column: Membership Details
    let rightY = sectionTopY;
    const rightX = 110;
    const rightMaxWidth = pageWidth - 14 - rightX;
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

    if (billCategory !== 'protein' && hasMembershipFields) {
        doc.setFontSize(10 * FS);
        doc.setFont(undefined, 'bold');
        doc.text('MEMBERSHIP DETAILS:', rightX, rightY);
        doc.setFont(undefined, 'normal');
        doc.setFontSize(9 * FS);

        rightY += 5.5 * FS;

        const printRightLine = (label, rawVal) => {
            if (rawVal === null || rawVal === undefined) return;
            const val = sanitize(rawVal);
            if (!val) return;
            fitText(doc, `${label}: ${val}`, rightX, rightY, rightMaxWidth, 9 * FS, 7.5);
            rightY += lineStep;
        };

        const printTypeAndPlan = (typeRaw, planRaw) => {
            const typeVal = typeRaw !== null && typeRaw !== undefined ? sanitize(typeRaw) : '';
            const planSan = planRaw !== null && planRaw !== undefined ? sanitize(planRaw) : '';
            if (typeVal && planSan) {
                fitText(doc, `Type: ${typeVal}${PDF_SEP}Plan: ${planSan}`, rightX, rightY, rightMaxWidth, 9 * FS, 7.5);
                rightY += lineStep;
            } else if (typeVal) {
                printRightLine('Type', typeVal);
            } else if (planSan) {
                printRightLine('Plan', planSan);
            }
        };

        const planVal = invoiceData.planType || invoiceData.PlanType;
        const periodVal = invoiceData.planPeriod || invoiceData.PlanPeriod;

        if (billCategory === 'renewal') {
            printTypeAndPlan(invoiceData.billType || invoiceData.Billtype || invoiceData.invoiceType || 'Renewal', planVal);
            printRightLine('Duration', periodVal);
            printRightLine('Renewal Date', formatDisplayDate(invoiceData.dateOfRenewal || invoiceData.DateOfRenewal || invoiceData.invoiceDate));
            printRightLine('Next Due', formatDisplayDate(invoiceData.nextDueDate || invoiceData.NextDuedate));
            printRightLine('Renewal Receipt No', invoiceData.renewalReceiptNumber ?? invoiceData.RenewalReceiptNumber);
            printRightLine('PT Plan', ptPlanLabel);
        } else if (billCategory === 're-admission') {
            printTypeAndPlan(invoiceData.billType || invoiceData.Billtype || invoiceData.invoiceType || 'Re-Admission', planVal);
            printRightLine('Duration', periodVal);
            printRightLine('Join Date', formatDisplayDate(invoiceData.dateOfJoining || invoiceData.DateOfJoining));
            printRightLine('Re-join Date', formatDisplayDate(invoiceData.dateOfReJoin || invoiceData.DateOfReJoin));
            printRightLine('Next Due', formatDisplayDate(invoiceData.nextDueDate || invoiceData.NextDuedate));
            printRightLine('PT Plan', ptPlanLabel);
        } else {
            printTypeAndPlan(invoiceData.billType || invoiceData.Billtype || invoiceData.invoiceType || 'Admission', planVal);
            printRightLine('Duration', periodVal);
            printRightLine('Join Date', formatDisplayDate(invoiceData.dateOfJoining || invoiceData.DateOfJoining));
            printRightLine('Next Due', formatDisplayDate(invoiceData.nextDueDate || invoiceData.NextDuedate));
            printRightLine('PT Plan', ptPlanLabel);
        }
    }

    // ──────────────── ITEMS TABLE ────────────────
    const tableStartY = Math.max(detailY, rightY) + 6;

    const tableData = [];
    let positiveSubTotal = 0;
    let lineDiscountSum = 0;

    if (rawItems) {
        rawItems.forEach((item) => {
            const qty = item.quantity || 1;
            const rate = parseFloat(item.rate ?? item.amount ?? 0);
            const amount = parseFloat(item.amount ?? (qty * rate));
            const desc = item.description || 'Item';
            const isDiscountLine = amount < 0 || String(desc).trim().toLowerCase() === 'discount';
            if (isDiscountLine) {
                lineDiscountSum += Math.abs(amount);
            } else {
                positiveSubTotal += amount;
            }
            tableData.push([
                desc,
                qty,
                formatMoney(rate),
                formatMoney(amount)
            ]);
        });
    } else {
        // Fallback: build one row from invoice fields
        const planVal = invoiceData.planType || invoiceData.PlanType;
        const periodVal = invoiceData.planPeriod || invoiceData.PlanPeriod;
        const desc = planVal
            ? (periodVal ? `${planVal} - ${periodVal}` : planVal)
            : (invoiceData.editReason || invoiceData.billType || 'Membership Fees');
        const fallbackTotal = Number(invoiceData.total) || 0;
        tableData.push([desc, 1, formatMoney(fallbackTotal), formatMoney(fallbackTotal)]);
        positiveSubTotal = fallbackTotal;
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
    const finalTotal = invoiceData.total !== undefined && invoiceData.total !== null
        ? Number(invoiceData.total)
        : Math.max(0, subTotal - discount + tax);

    autoTable(doc, {
        startY: tableStartY,
        head: [['Description', 'Qty', 'Rate (Rs)', 'Amount (Rs)']],
        body: tableData,
        theme: 'grid',
        styles: { cellPadding: 2 },
        headStyles: {
            fillColor: [40, 40, 40],   // Dark grey/black header
            textColor: [255, 255, 255],
            fontStyle: 'bold',
            fontSize: 9 * FS,
        },
        bodyStyles: { fontSize: 9 * FS, textColor: [0, 0, 0] },
        columnStyles: {
            0: { cellWidth: 'auto' },
            1: { halign: 'center', cellWidth: 20 },
            2: { halign: 'right', cellWidth: 40 },
            3: { halign: 'right', cellWidth: 40 },
        },
        margin: { left: 14, right: 14 },
    });

    // ──────────────── PAYMENT SUMMARY BAR ────────────────
    const pageHeight = doc.internal.pageSize.getHeight();
    let barY = (doc.lastAutoTable?.finalY || doc.previousAutoTable?.finalY || tableStartY + 30) + 4;

    const segments = [
        { text: `Sub Total: ${formatMoney(subTotal)}`, bold: false, color: [0, 0, 0] },
    ];
    if (discount > 0) {
        segments.push({ text: `Discount: -${formatMoney(discount)}`, bold: false, color: [0, 0, 0] });
    }
    if ((gymSettings?.enableGST && tax > 0) || tax > 0) {
        segments.push({
            text: `GST: ${formatMoney(tax)}`,
            bold: false,
            color: [0, 0, 0],
        });
    }
    segments.push({ text: `TOTAL: ${formatMoney(finalTotal)}`, bold: true, color: [0, 0, 0] });
    const gst = gymSettings?.showGSTBreakup !== false ? includedGst(invoiceData, finalTotal) : null;
    if (gst) {
        // The total already has this GST. Do not add it.
        segments.push({ text: `${gst.label}: ${formatMoney(gst.amount)}`, bold: false, color: [0, 0, 0] });
    }

    const hasPaidAmount = invoiceData.paidAmount !== undefined && invoiceData.paidAmount !== null && invoiceData.paidAmount !== '';
    if (hasPaidAmount) {
        const paidNum = Number(invoiceData.paidAmount) || 0;
        segments.push({ text: `Paid: ${formatMoney(paidNum)}`, bold: false, color: [0, 0, 0] });
        const balance = Math.max(0, finalTotal - paidNum);
        if (balance > 0) {
            segments.push({ text: `Balance Due: ${formatMoney(balance)}`, bold: true, color: [220, 38, 38] });
        }
    }
    segments.push({ text: `Mode: ${sanitize(invoiceData.paymentMode || 'CASH')}`, bold: false, color: [0, 0, 0] });

    const barX = 14;
    const barW = pageWidth - 28;
    const padX = 4;
    const innerW = barW - 2 * padX;
    const minGap = 4;

    const measureSegments = (size) => {
        doc.setFontSize(size);
        return segments.map((seg) => {
            doc.setFont(undefined, seg.bold ? 'bold' : 'normal');
            return { ...seg, width: doc.getTextWidth(seg.text) };
        });
    };

    let chosenSize = 9 * FS;
    let measured = measureSegments(chosenSize);
    let fitsOneRow = false;
    for (let s = 9 * FS; s >= 10; s -= 0.5) {
        const m = measureSegments(s);
        const totalW = m.reduce((acc, seg) => acc + seg.width, 0);
        const needed = totalW + Math.max(0, m.length - 1) * minGap;
        chosenSize = s;
        measured = m;
        if (needed <= innerW) {
            fitsOneRow = true;
            break;
        }
    }

    const rowFits = (row) => {
        if (row.length <= 1) return true;
        const w = row.reduce((acc, seg) => acc + seg.width, 0);
        return w + (row.length - 1) * minGap <= innerW;
    };

    let barRows = [measured];
    if (!fitsOneRow) {
        let splitIdx = Math.ceil(measured.length / 2);
        // Use the largest font that fits both rows.
        for (let s = 9 * FS; s >= 8; s -= 0.5) {
            chosenSize = s;
            measured = measureSegments(s);
            if (rowFits(measured.slice(0, splitIdx)) && rowFits(measured.slice(splitIdx))) break;
        }
        while (splitIdx > 1 && !rowFits(measured.slice(0, splitIdx))) {
            splitIdx -= 1;
        }
        while (splitIdx < measured.length - 1 && !rowFits(measured.slice(splitIdx))) {
            splitIdx += 1;
        }
        barRows = [measured.slice(0, splitIdx), measured.slice(splitIdx)];
    }

    const barH = barRows.length === 1 ? 10 : 16;
    if (barY + barH > pageHeight - 15) {
        doc.addPage();
        barY = 20;
    }

    doc.setFillColor(248, 250, 252);
    doc.setDrawColor(229, 231, 235);
    doc.setLineWidth(0.3);
    doc.roundedRect(barX, barY, barW, barH, 1.5, 1.5, 'FD');

    const drawBarRow = (rowSegs, rowCenterY) => {
        if (rowSegs.length === 0) return;
        doc.setFontSize(chosenSize);
        const baselineY = rowCenterY + chosenSize * 0.12;
        if (rowSegs.length === 1) {
            const seg = rowSegs[0];
            doc.setFont(undefined, seg.bold ? 'bold' : 'normal');
            doc.setTextColor(...seg.color);
            doc.text(seg.text, barX + padX, baselineY);
            return;
        }
        const rowTextW = rowSegs.reduce((acc, seg) => acc + seg.width, 0);
        const gap = (innerW - rowTextW) / (rowSegs.length - 1);
        let curX = barX + padX;
        rowSegs.forEach((seg, idx) => {
            doc.setFont(undefined, seg.bold ? 'bold' : 'normal');
            doc.setTextColor(...seg.color);
            doc.text(seg.text, curX, baselineY);
            if (idx < rowSegs.length - 1) {
                const sepX = curX + seg.width + gap / 2;
                doc.setDrawColor(209, 213, 219);
                doc.setLineWidth(0.25);
                doc.line(sepX, rowCenterY - 2.3, sepX, rowCenterY + 2.3);
                curX += seg.width + gap;
            }
        });
    };

    if (barRows.length === 1) {
        drawBarRow(barRows[0], barY + 5);
    } else {
        drawBarRow(barRows[0], barY + 5);
        drawBarRow(barRows[1], barY + 11);
    }
    doc.setTextColor(0);
    doc.setFont(undefined, 'normal');

    const summaryBarBottom = barY + barH;

    // Footer geometry computed early so terms avoid overlapping the footer area.
    const footerRightX = pageWidth - 14;
    const sigLineWidth = 52;
    const maxSigW = 46;
    const maxSigH = 14.5;
    const signatoryName = sanitize(branchDetails?.authorizedSignatory || '');
    const createdBy = sanitize(invoiceData?.createdBy || '');
    const signatureImage = typeof branchDetails?.signatureImage === 'string' ? branchDetails.signatureImage.trim() : '';
    const sigAreaHeight = signatureImage ? 16 : 11;
    const hasTwoFooterLines = Boolean(signatoryName || createdBy);
    const footerHeight = sigAreaHeight + (hasTwoFooterLines ? 9 : 4.5);
    const pageBottomY = pageHeight - 10;
    const bottomAlignedTopY = pageBottomY - footerHeight;

    // ──────────────── TERMS & CONDITIONS ────────────────
    let termsY = summaryBarBottom + 8;
    const termItems = (termsPoints || [])
        .flatMap((term) => htmlToPlainText(term?.text || '').split(/\r?\n/))
        .map((line) => sanitize(line))
        .filter(Boolean);

    if (termItems.length > 0) {
        const colCount = Math.min(3, termItems.length);
        const colGap = 6;
        const colWidth = (pageWidth - 28 - colGap * (colCount - 1)) / colCount;
        const termFontSize = 6.5 * FS;
        const termLineStep = 3.1 * FS;
        const termItemGap = 1.5;

        doc.setFont(undefined, 'normal');
        doc.setFontSize(termFontSize);
        const prepared = termItems.map((text) => {
            const lines = doc.splitTextToSize(text, colWidth);
            return { lines, height: lines.length * termLineStep };
        });

        const canPack = (items, limit, maxCols) => {
            let cols = 1;
            let curH = 0;
            for (let i = 0; i < items.length; i += 1) {
                const h = items[i].height;
                if (h > limit + 1e-6) return false;
                const addH = curH === 0 ? h : termItemGap + h;
                if (curH + addH <= limit + 1e-6) {
                    curH += addH;
                } else {
                    cols += 1;
                    if (cols > maxCols) return false;
                    curH = h;
                }
            }
            return true;
        };

        const packColumns = (items, maxCols) => {
            let lo = Math.max(...items.map((it) => it.height));
            let hi = items.reduce((sum, it, idx) => sum + it.height + (idx > 0 ? termItemGap : 0), 0);
            for (let iter = 0; iter < 40; iter += 1) {
                const mid = (lo + hi) / 2;
                if (canPack(items, mid, maxCols)) {
                    hi = mid;
                } else {
                    lo = mid;
                }
            }
            const columns = Array.from({ length: maxCols }, () => []);
            const colHeights = Array(maxCols).fill(0);
            let colIdx = 0;
            for (let i = 0; i < items.length; i += 1) {
                const h = items[i].height;
                const addH = colHeights[colIdx] === 0 ? h : termItemGap + h;
                if (colHeights[colIdx] + addH <= hi + 1e-6 || colIdx === maxCols - 1) {
                    columns[colIdx].push(items[i]);
                    colHeights[colIdx] += addH;
                } else {
                    colIdx += 1;
                    columns[colIdx].push(items[i]);
                    colHeights[colIdx] = h;
                }
            }
            return { columns, maxColHeight: Math.max(...colHeights) };
        };

        const titleStep = 5 * FS;
        const fullPack = packColumns(prepared, colCount);
        if (termsY + titleStep + fullPack.maxColHeight > bottomAlignedTopY - 8) {
            doc.addPage();
            termsY = 20;
        }

        doc.setFont(undefined, 'bold');
        doc.setFontSize(9 * FS);
        doc.setTextColor(0);
        doc.text('Terms & Conditions:', 14, termsY);

        let colTopY = termsY + titleStep;
        const maxPageBottom = pageHeight - 15;
        let remaining = prepared;

        while (remaining.length > 0) {
            const availH = maxPageBottom - colTopY;
            let chunkCount = remaining.length;
            let chunkPack = packColumns(remaining, colCount);

            if (chunkPack.maxColHeight > availH + 1e-6) {
                if (remaining[0].height > availH + 1e-6) {
                    const maxLines = Math.max(1, Math.floor(availH / termLineStep));
                    const first = remaining[0];
                    remaining = [
                        { lines: first.lines.slice(0, maxLines), height: maxLines * termLineStep },
                        { lines: first.lines.slice(maxLines), height: (first.lines.length - maxLines) * termLineStep },
                        ...remaining.slice(1),
                    ].filter((it) => it.lines.length > 0);
                }
                let loK = 1;
                let hiK = remaining.length;
                while (loK < hiK) {
                    const midK = Math.ceil((loK + hiK) / 2);
                    if (canPack(remaining.slice(0, midK), availH, colCount)) {
                        loK = midK;
                    } else {
                        hiK = midK - 1;
                    }
                }
                chunkCount = loK;
                chunkPack = packColumns(remaining.slice(0, chunkCount), colCount);
            }

            doc.setFont(undefined, 'normal');
            doc.setFontSize(termFontSize);
            doc.setTextColor(0);

            let pageEndY = colTopY;
            chunkPack.columns.forEach((colItems, cIdx) => {
                const colX = 14 + cIdx * (colWidth + colGap);
                let cy = colTopY;
                colItems.forEach((item, idx) => {
                    item.lines.forEach((ln, li) => {
                        doc.text(ln, colX, cy + li * termLineStep);
                    });
                    cy += item.height + (idx < colItems.length - 1 ? termItemGap : 0);
                });
                if (cy > pageEndY) pageEndY = cy;
            });

            termsY = pageEndY;
            remaining = remaining.slice(chunkCount);
            if (remaining.length > 0) {
                doc.addPage();
                colTopY = 20;
            }
        }
    }

    // ──────────────── FOOTER ────────────────
    const contentEndY = termItems.length > 0 ? termsY : summaryBarBottom;

    if (contentEndY + 8 > bottomAlignedTopY) {
        doc.addPage();
    }
    const footerTopY = bottomAlignedTopY;
    const lineY = footerTopY + sigAreaHeight;

    if (signatureImage) {
        let sigFormat = null;
        if (signatureImage.startsWith('data:image/png;base64,')) sigFormat = 'PNG';
        else if (signatureImage.startsWith('data:image/jpeg;base64,')) sigFormat = 'JPEG';

        if (sigFormat) {
            try {
                const props = doc.getImageProperties(signatureImage);
                if (props && props.width > 0 && props.height > 0) {
                    const scale = Math.min(maxSigW / props.width, maxSigH / props.height);
                    const drawW = props.width * scale;
                    const drawH = props.height * scale;
                    const drawX = footerRightX - (sigLineWidth / 2) - (drawW / 2);
                    const drawY = lineY - 1.5 - drawH;
                    doc.addImage(signatureImage, sigFormat, drawX, drawY, drawW, drawH);
                }
            } catch (e) {
                console.warn('Failed to add signature image to PDF', e);
            }
        }
    }

    doc.setDrawColor(160);
    doc.setLineWidth(0.3);
    doc.line(footerRightX - sigLineWidth, lineY, footerRightX, lineY);

    const firstBaselineY = lineY + 4.5;
    const secondBaselineY = hasTwoFooterLines ? firstBaselineY + 4.5 : firstBaselineY;

    if (signatoryName) {
        doc.setFont(undefined, 'bold');
        doc.setTextColor(40);
        fitText(doc, signatoryName, footerRightX, firstBaselineY, 80, 8 * FS, 6.5, { align: 'right' });
    }

    doc.setFont(undefined, 'normal');
    doc.setFontSize(7 * FS);
    doc.setTextColor(120);
    doc.text('Authorized Signatory', footerRightX, secondBaselineY, { align: 'right' });

    doc.setFont(undefined, 'normal');
    doc.setFontSize(7 * FS);
    doc.setTextColor(150);
    doc.text('Generated by EZTRACK', 14, createdBy ? firstBaselineY : secondBaselineY);

    if (createdBy) {
        doc.setFont(undefined, 'normal');
        doc.setTextColor(100);
        fitText(doc, `Bill created by: ${createdBy}`, 14, secondBaselineY, 95, 7 * FS, 6.5);
    }

    return doc;
}
