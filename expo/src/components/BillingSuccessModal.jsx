import React, { useState } from 'react';
import {
  Modal as RNModal,
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  KeyboardAvoidingView,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../context/ThemeContext';
import { useAuth } from '../context/AuthContext';
import { useToast, ToastViewport } from '../context/ToastContext';
import { api } from '../services/api';
import {
  fetchInvoicePdfContext,
  generateInvoicePdf,
  shareInvoicePdf,
} from '../services/invoicePdf';
import {
  fetchWhatsAppTemplate,
  renderTemplate,
  shareViaWhatsApp,
  sendInvoiceOnWhatsApp,
} from '../services/whatsappShare';
import Button from './Button';
import { colors } from '../theme/colors';

function formatTemplateDate(rawDate) {
  if (!rawDate) return new Date().toLocaleDateString('en-IN');
  const parsed = new Date(rawDate);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toLocaleDateString('en-IN');
  }
  return String(rawDate);
}

export default function BillingSuccessModal({
  visible,
  onClose,
  invoicePayload,
  member = null,
  invoiceId = null,
  termsPoints = null,
  phone = '',
  templateType = 'Admission',
  memberName = '',
  amount = null,
}) {
  const { theme } = useTheme();
  const { gymId, gymInfo } = useAuth();
  const { showToast } = useToast();
  const insets = useSafeAreaInsets();
  const [downloading, setDownloading] = useState(false);
  const [sharing, setSharing] = useState(false);

  const isVisible = Boolean(visible && invoicePayload);
  const isBusy = downloading || sharing;

  const displayName =
    memberName || invoicePayload?.customerName || member?.Name || 'Customer';
  const rawAmount =
    amount !== null && amount !== undefined ? amount : invoicePayload?.total;
  const numericAmount = parseFloat(rawAmount);
  const formattedAmount = Number.isFinite(numericAmount)
    ? numericAmount.toLocaleString('en-IN')
    : '0';

  const resolveInvoiceData = async () => {
    const base = invoicePayload || {};
    const hasItems = Array.isArray(base.items) && base.items.length > 0;
    const hasTotal = base.total !== undefined && base.total !== null;
    const targetInvoiceId =
      invoiceId || base.invoiceId || (!base.memberId && base.id ? base.id : null);

    if ((!hasItems || !hasTotal) && targetInvoiceId) {
      try {
        const res = await api.get(`/api/invoices/${encodeURIComponent(targetInvoiceId)}`, {
          skipOfflineQueue: true,
        });
        if (res.ok && res.data) {
          return { ...base, ...res.data };
        }
      } catch (_) {}
    }
    // Keep the invoice id so the PDF receipt number matches the Invoices page.
    return { ...base, invoiceId: base.invoiceId || invoiceId || undefined };
  };

  const buildPdfAndContext = async () => {
    const resolvedInvoice = await resolveInvoiceData();
    const ctx = await fetchInvoicePdfContext({
      branchId: resolvedInvoice.branchId || null,
      gymId,
    });
    // Terms can change after the bill screen loads.
    const resolvedTerms =
      Array.isArray(ctx.termsPoints) && ctx.termsPoints.length > 0
        ? ctx.termsPoints
        : Array.isArray(termsPoints)
          ? termsPoints
          : [];
    const pdfUri = await generateInvoicePdf(resolvedInvoice, {
      member,
      branchDetails: ctx.branchDetails,
      gymSettings: ctx.gymSettings,
      termsPoints: resolvedTerms,
      gymId,
      gymName: gymInfo?.gymName,
    });
    return { pdfUri, ctx, resolvedInvoice };
  };

  const handleDownload = async () => {
    if (isBusy || !invoicePayload) return;
    setDownloading(true);
    try {
      const { pdfUri } = await buildPdfAndContext();
      await shareInvoicePdf(pdfUri, {
        dialogTitle: `Invoice - ${displayName}`,
      });
    } catch (err) {
      showToast(err?.message || 'Failed to generate PDF', 'error');
    } finally {
      setDownloading(false);
    }
  };

  const handleWhatsApp = async () => {
    if (isBusy || !invoicePayload) return;
    setSharing(true);
    try {
      const { pdfUri, ctx, resolvedInvoice } = await buildPdfAndContext();
      const targetPhone =
        phone ||
        member?.Whatsapp ||
        member?.Mobile ||
        resolvedInvoice.customerWhatsapp ||
        resolvedInvoice.customerPhone ||
        '';
      const total = Number(resolvedInvoice.total) || 0;
      const paidAmount =
        resolvedInvoice.paidAmount !== undefined && resolvedInvoice.paidAmount !== null
          ? Number(resolvedInvoice.paidAmount) || 0
          : total;
      const balance =
        resolvedInvoice.balance !== undefined && resolvedInvoice.balance !== null
          ? Math.max(0, Number(resolvedInvoice.balance) || 0)
          : Math.max(0, total - paidAmount);

      const template = await fetchWhatsAppTemplate(templateType, { gymId });
      const templatePayload = {
        ...resolvedInvoice,
        customerName: displayName,
        customerWhatsapp: targetPhone,
        gymName: ctx.branchDetails?.gymName || gymInfo?.gymName || 'EZTRACK Gym',
        total,
        paidAmount,
        balance,
        paymentMode: resolvedInvoice.paymentMode || 'CASH',
        branchName: ctx.branchDetails?.gymName || '',
        planType:
          resolvedInvoice.planType ||
          resolvedInvoice.PlanType ||
          member?.PlanType ||
          '',
        planPeriod:
          resolvedInvoice.planPeriod ||
          resolvedInvoice.PlanPeriod ||
          member?.PlanPeriod ||
          '',
        expiryDate:
          resolvedInvoice.expiryDate ||
          resolvedInvoice.MembershipExpiryDate ||
          member?.MembershipExpiryDate ||
          '',
        receiptNumber:
          resolvedInvoice.receiptNumber ||
          resolvedInvoice.clientNumber ||
          member?.MembershipReceiptnumber ||
          '',
        date: formatTemplateDate(resolvedInvoice.invoiceDate),
      };
      const renderedMsg = template ? renderTemplate(template, templatePayload) : '';
      await sendInvoiceOnWhatsApp({
        phone: targetPhone,
        pdfUri,
        message: renderedMsg,
        invoiceData: templatePayload,
      });
    } catch (err) {
      showToast(err?.message || 'Failed to share via WhatsApp', 'error');
    } finally {
      setSharing(false);
    }
  };

  const handleDone = () => {
    onClose?.();
  };

  return (
    <RNModal
      visible={isVisible}
      transparent
      animationType="fade"
      onRequestClose={handleDone}
    >
      <KeyboardAvoidingView
        behavior="padding"
        style={[
          styles.backdrop,
          {
            paddingTop: Math.max(insets.top, 16),
            paddingBottom: Math.max(insets.bottom, 16),
          },
        ]}
      >
        <TouchableOpacity
          style={StyleSheet.absoluteFill}
          activeOpacity={1}
          onPress={handleDone}
        />

        <View
          style={[
            styles.card,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <View style={styles.content}>
            <View style={[styles.iconBadge, { backgroundColor: colors.successBg }]}>
              <Ionicons name="checkmark-circle" size={34} color={colors.success} />
            </View>

            <Text style={[styles.title, { color: theme.colors.text }]}>Bill saved</Text>

            <Text style={[styles.summaryText, { color: theme.colors.textMuted }]}>
              <Text style={[styles.memberName, { color: theme.colors.text }]}>
                {displayName}
              </Text>
              {' · '}
              <Text style={[styles.amountText, { color: colors.primary }]}>
                ₹{formattedAmount}
              </Text>
            </Text>

            <View style={styles.actionsRow}>
              <Button
                testID="billing-download-btn"
                title="Download"
                variant="outline"
                loading={downloading}
                disabled={isBusy}
                onPress={handleDownload}
                icon={
                  <Ionicons
                    name="download-outline"
                    size={16}
                    color={colors.primary}
                  />
                }
                style={{ flex: 1, borderColor: colors.primary }}
                textStyle={{ color: colors.primary }}
              />
              <Button
                testID="billing-whatsapp-btn"
                title="WhatsApp"
                loading={sharing}
                disabled={isBusy}
                onPress={handleWhatsApp}
                icon={<Ionicons name="logo-whatsapp" size={16} color={colors.white} />}
                style={{
                  flex: 1,
                  backgroundColor: '#059669',
                  borderColor: '#059669',
                }}
              />
            </View>
          </View>

          <View
            style={[
              styles.footer,
              {
                backgroundColor: theme.colors.surfaceElevated,
                borderTopColor: theme.colors.border,
              },
            ]}
          >
            <Button
              testID="billing-done-btn"
              title="Done"
              variant="secondary"
              onPress={handleDone}
              style={{
                width: '100%',
                backgroundColor: theme.colors.card,
                borderColor: theme.colors.borderSubtle,
              }}
            />
          </View>
        </View>
      </KeyboardAvoidingView>
      <ToastViewport />
    </RNModal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.7)',
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 16,
  },
  card: {
    width: '100%',
    maxWidth: 400,
    borderRadius: 20,
    borderWidth: 1,
    overflow: 'hidden',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.35,
    shadowRadius: 16,
    elevation: 10,
  },
  content: {
    padding: 24,
    alignItems: 'center',
  },
  iconBadge: {
    width: 60,
    height: 60,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 14,
  },
  title: {
    fontSize: 20,
    fontWeight: '700',
    letterSpacing: -0.3,
    marginBottom: 6,
    textAlign: 'center',
  },
  summaryText: {
    fontSize: 14,
    textAlign: 'center',
  },
  memberName: {
    fontWeight: '700',
  },
  amountText: {
    fontWeight: '800',
  },
  actionsRow: {
    flexDirection: 'row',
    gap: 12,
    width: '100%',
    marginTop: 22,
  },
  footer: {
    paddingHorizontal: 20,
    paddingVertical: 14,
    borderTopWidth: 1,
  },
});
