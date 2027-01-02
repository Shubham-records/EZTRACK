"use client";
import React, { useState } from 'react';
import { CheckCircle, Download, MessageCircle, Loader2, Send, Check, CheckCheck, XCircle, HelpCircle, Clock } from 'lucide-react';
import { useToast } from '@/context/ToastContext';
import ShareNotice from './ShareNotice';
import { generateInvoicePDF, invoiceReceiptNumber } from '../utils/generateInvoicePDF';
import { requireGymSettings, SETTINGS_LOAD_ERROR } from '../utils/formHelpers';
import {
  renderTemplate,
  fetchWhatsAppTemplate,
  fetchBranchDetailsForInvoice,
  fetchMemberPhotoDataUrl,
} from '../utils/whatsappShare';
import { useBillShare } from '../utils/useBillShare';
import { pdfToPngBlob } from '../utils/billImage';
import {
  useAutoBill,
  autoBillRow,
  lowBalanceBanner,
  retryAutoBill,
  isAutoBillRunning,
  createdBillId,
  SHARE_AGAIN_TEXT,
} from '../utils/autoBillSend';

const ROW_ICONS = {
  sending: Send,
  sent: Check,
  delivered: CheckCheck,
  failed: XCircle,
  unknown: HelpCircle,
  waiting: Clock,
};

const ROW_TONES = {
  green: 'text-emerald-700 dark:text-emerald-400',
  red: 'text-rose-700 dark:text-rose-400',
  amber: 'text-amber-700 dark:text-amber-400',
};

/**
 * Reusable post-billing modal allowing PDF download, WhatsApp sharing, or finishing.
 */
export default function BillingSuccessModal({
  isOpen,
  onClose,
  invoicePayload,
  branchDetails = null,
  fetchBranchDetails = null,
  gymSettings = null,
  termsPoints = [],
  phone = '',
  templateType = 'Admission',
  memberName = '',
  amount = null,
}) {
  const { showToast } = useToast();
  const [downloading, setDownloading] = useState(false);
  const whatsApp = useBillShare(isOpen ? invoicePayload : null);
  // Only the invoice that this save made.
  const invoiceId = isOpen ? createdBillId(invoicePayload, templateType === 'Protein') : null;
  // buildPdf is below. The hook calls these only after a render with an open bill.
  const auto = useAutoBill(
    invoiceId,
    async () => pdfToPngBlob((await buildPdf()).pdfBlob),
    async () => (await requireGymSettings(gymSettings)).whatsappSendMode
  );

  if (!isOpen || !invoicePayload) return null;

  const displayName = memberName || invoicePayload.customerName || 'Customer';
  const rawAmount = amount !== null && amount !== undefined ? amount : invoicePayload.total;
  const numericAmount = parseFloat(rawAmount);
  const formattedAmount = Number.isFinite(numericAmount) ? numericAmount.toLocaleString() : '0';
  // null: this save made no bill. A missing field is an old server.
  const noBill = templateType !== 'Protein' && invoicePayload.createdInvoiceId === null;
  const { sharing } = whatsApp;
  const isBusy = downloading || sharing;

  const resolveBranchDetails = async () => {
    if (branchDetails && Object.keys(branchDetails).length > 0) {
      return branchDetails;
    }
    const fetcher = fetchBranchDetails || fetchBranchDetailsForInvoice;
    return (await fetcher()) || {};
  };

  const errorText = (err, fallback) => (err?.message === SETTINGS_LOAD_ERROR ? err.message : fallback);

  const buildPdf = async () => {
    const pdfSettings = await requireGymSettings(gymSettings);
    const resolvedBranch = await resolveBranchDetails();
    let payloadForPdf = invoicePayload;
    if (!payloadForPdf.memberPhotoBase64 && payloadForPdf.memberId && payloadForPdf.hasImage !== false) {
      const memberPhotoBase64 = await fetchMemberPhotoDataUrl(payloadForPdf.memberId);
      if (memberPhotoBase64) {
        payloadForPdf = { ...payloadForPdf, memberPhotoBase64 };
      }
    }
    const doc = generateInvoicePDF(
      payloadForPdf,
      resolvedBranch,
      pdfSettings,
      termsPoints || []
    );
    return { pdfBlob: doc.output('blob'), resolvedBranch, pdfSettings };
  };

  const downloadPdfBlob = (pdfBlob) => {
    const safeName = String(displayName).trim() || 'Customer';
    const url = URL.createObjectURL(pdfBlob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `Invoice_${safeName}_${new Date().toLocaleDateString().replace(/\//g, '-')}.pdf`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 100);
  };

  const handleDownload = async () => {
    if (isBusy) return;
    setDownloading(true);
    try {
      const { pdfBlob } = await buildPdf();
      downloadPdfBlob(pdfBlob);
    } catch (err) {
      console.error('PDF generation failed', err);
      showToast(errorText(err, 'Failed to generate PDF'), 'error');
    } finally {
      setDownloading(false);
    }
  };

  const prepareShare = async () => {
    const { pdfBlob, resolvedBranch, pdfSettings } = await buildPdf();
    const template = await fetchWhatsAppTemplate(templateType);
    const message = renderTemplate(template, {
      ...invoicePayload,
      gymName:
        resolvedBranch.gymName ||
        localStorage.getItem('eztracker_jwt_gymName_control_token') ||
        '',
      receiptNumber: invoiceReceiptNumber(invoicePayload, pdfSettings),
      gymPhone: resolvedBranch.phone || resolvedBranch.whatsapp || '',
      branchName: invoicePayload.branchName || resolvedBranch.gymName || '',
    });
    return { pdfBlob, invoiceData: invoicePayload, message };
  };

  const shareFailed = (err) => {
    console.error(err);
    showToast(errorText(err, 'Failed to prepare the bill for WhatsApp'), 'error');
  };

  const handleWhatsApp = () => {
    if (isBusy) return;
    if (!phone) {
      showToast('No phone number found for WhatsApp sharing', 'error');
      return;
    }
    if (isAutoBillRunning(auto) && !window.confirm(SHARE_AGAIN_TEXT)) return;
    whatsApp.share(phone, prepareShare, shareFailed);
  };

  const isAuto = auto.mode === 'AUTO';
  const row = autoBillRow(auto);
  const RowIcon = row ? ROW_ICONS[row.icon] : null;
  const banner = lowBalanceBanner(auto);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4 animate-in fade-in duration-200"
      onClick={onClose}
    >
      <div
        className="bg-white dark:bg-zinc-900 rounded-2xl shadow-xl w-full max-w-sm border border-zinc-200 dark:border-zinc-800 overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="p-6 text-center">
          <div className="w-12 h-12 rounded-xl bg-emerald-100 dark:bg-emerald-900/30 text-emerald-600 dark:text-emerald-400 flex items-center justify-center mx-auto mb-4">
            <CheckCircle size={24} />
          </div>
          <h2 className="text-xl font-bold text-zinc-900 dark:text-white mb-1">{noBill ? 'Member saved' : 'Bill saved'}</h2>
          <p className="text-sm text-zinc-500 dark:text-zinc-400">
            <span className="font-semibold text-zinc-900 dark:text-white">{displayName}</span>
            {' · '}
            <span className="font-bold text-primary">₹{formattedAmount}</span>
          </p>

          {row && (
            <p
              role="status"
              data-testid="bill-wa-status"
              data-tone={row.tone}
              className={`mt-4 flex items-center justify-center gap-2 text-sm font-semibold ${ROW_TONES[row.tone]}`}
            >
              <RowIcon size={16} className="shrink-0" aria-hidden="true" />
              <span>{row.text}</span>
            </p>
          )}
          {auto.canRetry && (
            <button
              type="button"
              data-testid="bill-wa-retry"
              onClick={() => retryAutoBill(invoiceId)}
              className="mt-1 text-sm font-semibold underline text-zinc-700 dark:text-zinc-200"
            >
              Try again
            </button>
          )}
          {banner && (
            <p
              role="alert"
              data-testid="bill-wa-low-balance"
              className={`mt-3 text-sm text-left rounded-lg border p-3 ${
                banner.tone === 'red'
                  ? 'text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-900/20 border-rose-200 dark:border-rose-800'
                  : 'text-amber-700 dark:text-amber-400 bg-amber-50 dark:bg-amber-900/20 border-amber-200 dark:border-amber-800'
              }`}
            >
              {banner.text}
            </p>
          )}

          {noBill ? (
            <p data-testid="billing-no-bill" className="mt-4 text-sm font-semibold text-zinc-700 dark:text-zinc-200">
              Saved. No bill was made, because the total is Rs 0.
            </p>
          ) : (
            <>
              <div className="flex gap-3 mt-6">
                <button
                  type="button"
                  onClick={handleDownload}
                  disabled={isBusy}
                  data-testid="billing-download-btn"
                  className="flex-1 flex items-center justify-center gap-2 py-2.5 px-4 border-2 border-primary text-primary font-bold rounded-xl hover:bg-primary/5 transition-colors text-sm disabled:opacity-50"
                >
                  {downloading ? <Loader2 size={16} className="animate-spin" /> : <Download size={16} />}
                  {downloading ? 'Generating...' : 'Download'}
                </button>
                <button
                  type="button"
                  onClick={handleWhatsApp}
                  disabled={isBusy}
                  data-testid="billing-whatsapp-btn"
                  className={`flex-1 flex items-center justify-center gap-2 py-2.5 px-4 font-bold rounded-xl transition-colors text-sm disabled:opacity-50 ${
                    isAuto
                      ? 'border-2 border-zinc-300 dark:border-zinc-600 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                      : 'bg-primary hover:bg-teal-700 text-white shadow-sm'
                  }`}
                >
                  {sharing ? <Loader2 size={16} className="animate-spin" /> : <MessageCircle size={16} />}
                  {sharing ? 'Generating...' : isAuto ? 'Share from phone' : 'WhatsApp'}
                </button>
              </div>
              <ShareNotice
                result={whatsApp.result}
                onAction={() => whatsApp.runAction(shareFailed)}
                className="mt-4 text-left"
              />
            </>
          )}
        </div>

        <div className="px-6 py-4 bg-zinc-50 dark:bg-zinc-800/50 border-t border-zinc-100 dark:border-zinc-800 rounded-b-2xl">
          <button
            type="button"
            onClick={onClose}
            data-testid="billing-done-btn"
            className="w-full px-4 py-2.5 rounded-xl text-sm font-semibold text-zinc-700 dark:text-zinc-200 bg-zinc-200/70 dark:bg-zinc-700 hover:bg-zinc-200 dark:hover:bg-zinc-600 transition-colors"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
