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

    const invoiceDate = invoiceData.invoiceDate
        ? new Date(invoiceData.invoiceDate).toLocaleDateString()
        : new Date().toLocaleDateString();
    doc.text(`Date: ${invoiceDate}`, pageWidth - 14, headerY + 12 * FS, { align: 'right' });

    if (invoiceData.id) {
        const receiptNo = (gymSettings?.invoicePrefix || 'EZT-') + invoiceData.id.slice(0, 8).toUpperCase();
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
    let detailY = dividerY + 8;
    doc.setTextColor(0);
    doc.setFontSize(10 * FS);

    // Left column: Billed To
    doc.setFont(undefined, 'bold');
    doc.text('BILLED TO:', 14, detailY);
    doc.setFont(undefined, 'normal');
    doc.setFontSize(9 * FS);

    detailY += 6 * FS;
    const customerName = invoiceData.customerName || invoiceData.memberName || 'N/A';
    doc.text(`Name: ${customerName}`, 14, detailY);

    if (invoiceData.clientNumber || invoiceData.MembershipReceiptnumber) {
        detailY += 5 * FS;
        doc.text(`Client #: ${invoiceData.clientNumber || invoiceData.MembershipReceiptnumber}`, 14, detailY);
    }

    if (invoiceData.customerPhone || invoiceData.Mobile) {
        detailY += 5 * FS;
        const phone = String(invoiceData.customerPhone || invoiceData.Mobile);
        doc.text(`Mobile: ${phone}`, 14, detailY);
    }

    if (invoiceData.customerWhatsapp || invoiceData.Whatsapp) {
        detailY += 5 * FS;
        const wa = String(invoiceData.customerWhatsapp || invoiceData.Whatsapp);
        doc.text(`WhatsApp: ${wa}`, 14, detailY);
    }

    if (invoiceData.customerAddress || invoiceData.Address) {
        detailY += 5 * FS;
        const fullAddr = String(invoiceData.customerAddress || invoiceData.Address);
        // Full address, wrapped so it stays in the left column.
        const addrLines = doc.splitTextToSize(`Address: ${sanitize(fullAddr)}`, 85);
        doc.text(addrLines, 14, detailY);
        detailY += (addrLines.length - 1) * 4 * FS;
    }

    if (invoiceData.Aadhaar) {
        detailY += 5 * FS;
        const aadhaar = String(invoiceData.Aadhaar);
        const maskedAadhaar = aadhaar.length >= 4 ? '********' + aadhaar.slice(-4) : aadhaar;
        doc.text(`Aadhaar: ${maskedAadhaar}`, 14, detailY);
    }

    // Right column: Membership Details
    let rightY = dividerY + 8;
    const rightX = 110;

    const hasMembershipDetails = invoiceData.planType || invoiceData.PlanType || invoiceData.planPeriod || invoiceData.PlanPeriod;

    if (hasMembershipDetails) {
        doc.setFontSize(10 * FS);
        doc.setFont(undefined, 'bold');
        doc.text('MEMBERSHIP DETAILS:', rightX, rightY);
        doc.setFont(undefined, 'normal');
        doc.setFontSize(9 * FS);

        rightY += 6 * FS;
        if (invoiceData.billType || invoiceData.Billtype || invoiceData.editReason) {
            doc.text(`Type: ${invoiceData.billType || invoiceData.Billtype || invoiceData.editReason}`, rightX, rightY);
            rightY += 5 * FS;
        }
        if (invoiceData.planType || invoiceData.PlanType) {
            doc.text(`Plan: ${invoiceData.planType || invoiceData.PlanType}`, rightX, rightY);
            rightY += 5 * FS;
        }
        if (invoiceData.planPeriod || invoiceData.PlanPeriod) {
            doc.text(`Duration: ${invoiceData.planPeriod || invoiceData.PlanPeriod}`, rightX, rightY);
            rightY += 5 * FS;
        }
        if (invoiceData.dateOfJoining || invoiceData.DateOfJoining) {
            doc.text(`Join Date: ${invoiceData.dateOfJoining || invoiceData.DateOfJoining}`, rightX, rightY);
            rightY += 5 * FS;
        }
        if (invoiceData.expiryDate || invoiceData.MembershipExpiryDate) {
            doc.text(`Expiry: ${invoiceData.expiryDate || invoiceData.MembershipExpiryDate}`, rightX, rightY);
            rightY += 5 * FS;
        }
        if (invoiceData.nextDueDate || invoiceData.NextDuedate) {
            doc.text(`Next Due: ${invoiceData.nextDueDate || invoiceData.NextDuedate}`, rightX, rightY);
            rightY += 5 * FS;
        }
    }

    // ──────────────── ITEMS TABLE ────────────────
    const tableStartY = Math.max(detailY, rightY) + 10;

    const tableData = [];
    let subTotal = 0;

    if (invoiceData.items && Array.isArray(invoiceData.items)) {
        invoiceData.items.forEach(item => {
            const qty = item.quantity || 1;
            const rate = item.rate || item.amount || 0;
            const amount = item.amount || (qty * rate);
            tableData.push([
                item.description || 'Item',
                qty,
                `Rs ${Number(rate).toLocaleString()}`,
                `Rs ${Number(amount).toLocaleString()}`
            ]);
            subTotal += amount;
        });
    } else if (invoiceData.lineItems && Array.isArray(invoiceData.lineItems) && invoiceData.lineItems.length > 0) {
        // Backend returns lineItems (relational model)
        invoiceData.lineItems.forEach(item => {
            const qty = item.quantity || 1;
            const rate = parseFloat(item.rate || item.amount || 0);
            const amount = parseFloat(item.amount || (qty * rate));
            tableData.push([
                item.description || 'Item',
                qty,
                `Rs ${Number(rate).toLocaleString()}`,
                `Rs ${Number(amount).toLocaleString()}`
            ]);
            subTotal += amount;
        });
    } else {
        // Fallback: build items from invoice fields
        const desc = invoiceData.editReason || invoiceData.billType || 'Membership Fees';
        const total = invoiceData.total || 0;
        tableData.push([desc, 1, `Rs ${Number(total).toLocaleString()}`, `Rs ${Number(total).toLocaleString()}`]);
        subTotal = total;
    }

    autoTable(doc, {
        startY: tableStartY,
        head: [['Description', 'Qty', 'Rate (Rs)', 'Amount (Rs)']],
        body: tableData,
        theme: 'grid',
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

    // ──────────────── PAYMENT SUMMARY ────────────────
    let summaryY = (doc.lastAutoTable?.finalY || doc.previousAutoTable?.finalY || tableStartY + 30) + 10;

    // Summary box on the right side
    const summaryX = 105;
    const summaryWidth = pageWidth - 14 - summaryX;

    doc.setFillColor(248, 248, 248);
    doc.roundedRect(summaryX, summaryY - 6, summaryWidth, 46 * FS, 3, 3, 'F');

    doc.setFontSize(10 * FS);
    doc.setFont(undefined, 'bold');
    doc.setTextColor(0);
    doc.text('Payment Summary', summaryX + 4, summaryY + 2 * FS);

    doc.setFont(undefined, 'normal');
    doc.setFontSize(9 * FS);
    let sy = summaryY + 10 * FS;

    // Sub Total
    doc.text('Sub Total:', summaryX + 4, sy);
    doc.text(`Rs ${Number(subTotal).toLocaleString()}`, pageWidth - 18, sy, { align: 'right' });
    sy += 6 * FS;

    // GST
    if (gymSettings?.enableGST && invoiceData.tax) {
        doc.text(`GST (${gymSettings.memberGSTPercent || 18}%):`, summaryX + 4, sy);
        doc.text(`Rs ${Number(invoiceData.tax).toLocaleString()}`, pageWidth - 18, sy, { align: 'right' });
        sy += 6 * FS;
    }

    // Discount
    if (invoiceData.discount && invoiceData.discount > 0) {
        doc.setTextColor(0); // black
        doc.text('Discount:', summaryX + 4, sy);
        doc.text(`-Rs ${Number(invoiceData.discount).toLocaleString()}`, pageWidth - 18, sy, { align: 'right' });
        doc.setTextColor(0);
        sy += 6 * FS;
    }

    // Total
    doc.setFont(undefined, 'bold');
    doc.setFontSize(11 * FS);
    doc.text('TOTAL:', summaryX + 4, sy);
    doc.text(`Rs ${Number(invoiceData.total || subTotal).toLocaleString()}`, pageWidth - 18, sy, { align: 'right' });
    doc.setFont(undefined, 'normal');
    doc.setFontSize(9 * FS);
    sy += 6 * FS;

    // Paid / Balance
    if (invoiceData.paidAmount !== undefined) {
        doc.text('Paid:', summaryX + 4, sy);
        doc.text(`Rs ${Number(invoiceData.paidAmount).toLocaleString()}`, pageWidth - 18, sy, { align: 'right' });
        sy += 6 * FS;

        const balance = (invoiceData.total || subTotal) - invoiceData.paidAmount;
        if (balance > 0) {
            doc.setTextColor(220, 38, 38);
            doc.setFont(undefined, 'bold');
            doc.text('Balance Due:', summaryX + 4, sy);
            doc.text(`Rs ${Number(balance).toLocaleString()}`, pageWidth - 18, sy, { align: 'right' });
            doc.setTextColor(0);
            doc.setFont(undefined, 'normal');
            sy += 6 * FS;
        }
    }

    // Payment Mode
    doc.text(`Mode: ${invoiceData.paymentMode || 'CASH'}`, summaryX + 4, sy);

    // ──────────────── TERMS & CONDITIONS ────────────────
    // Start below the summary box (top summaryY - 6, height 46 * FS) so the line does not touch it.
    let termsY = Math.max(sy + 15, summaryY - 6 + 46 * FS + 10, (doc.lastAutoTable?.finalY || 0) + 20);

    if (termsPoints && termsPoints.length > 0) {
        if (termsY > 255) {
            doc.addPage();
            termsY = 20;
        }

        doc.setDrawColor(200);
        doc.line(14, termsY - 4, pageWidth - 14, termsY - 4);

        doc.setFont(undefined, 'bold');
        doc.setFontSize(9 * FS);
        doc.setTextColor(0);
        doc.text('Terms & Conditions:', 14, termsY);
        doc.setFont(undefined, 'normal');
        doc.setFontSize(7 * FS);
        doc.setTextColor(100);

        termsY += 5 * FS;
        termsPoints.forEach((term) => {
            // Convert HTML to plain text with line breaks preserved
            const plainText = sanitize(htmlToPlainText(term.text));
            if (!plainText) return;

            // Split into lines by single or double newlines
            const lines = plainText.split(/\n/);
            lines.forEach((line) => {
                const trimmed = line.trim();
                // blank line = paragraph gap
                if (!trimmed) {
                    termsY += 2 * FS;
                    return;
                }
                const wrapped = doc.splitTextToSize(trimmed, pageWidth - 28);
                if (termsY + (wrapped.length * 3.5 * FS) > 280) {
                    doc.addPage();
                    termsY = 20;
                }
                doc.text(wrapped, 14, termsY);
                termsY += (wrapped.length * 3.5 * FS);
            });
            termsY += 3 * FS; // Extra space between term entries
        });
    }

    // ──────────────── FOOTER ────────────────
    doc.setFontSize(7 * FS);
    doc.setTextColor(150);
    doc.text('Generated by EZTRACK', 14, 290);
    doc.text('Authorized Signatory', pageWidth - 14, 290, { align: 'right' });

    return doc;
}
