import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { View, Text, StyleSheet, ScrollView, ActivityIndicator, TouchableOpacity } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { colors } from '../../theme/colors';
import { useTheme } from '../../context/ThemeContext';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { api } from '../../services/api';
import { BILLING_CACHE_KEYS, loadBillingCache } from '../../services/billingCache';
import Input from '../../components/Input';
import SelectField from '../../components/SelectField';
import Button from '../../components/Button';
import AccessDenied from '../../components/AccessDenied';
import {
  SettingsLoadError,
  toFieldBool,
  keptTextOrOmit,
  numberErrors,
  savedMessage,
  toFieldText,
  intOrOmit,
  floatOrOmit,
  SettingsSubHeader,
  OfflineOnlineOnlyNotice,
  SettingSwitchRow,
  ensureOnlineOrToast,
  syncSettingsCache,
} from './settingsShared';

const CURRENCY_OPTIONS = [
  { label: 'INR (₹)', value: 'INR' },
  { label: 'USD ($)', value: 'USD' },
  { label: 'EUR (€)', value: 'EUR' },
];

const DATE_FORMAT_OPTIONS = [
  { label: 'DD/MM/YYYY', value: 'DD/MM/YYYY' },
  { label: 'MM/DD/YYYY', value: 'MM/DD/YYYY' },
  { label: 'YYYY-MM-DD', value: 'YYYY-MM-DD' },
];

const TIMEZONE_OPTIONS = [
  { label: 'Asia/Kolkata (IST)', value: 'Asia/Kolkata' },
  { label: 'UTC', value: 'UTC' },
];

const FY_START_OPTIONS = [
  { label: 'April', value: 'April' },
  { label: 'January', value: 'January' },
];

const pickFields = (src) => ({
  currency: toFieldText(src.currency),
  dateFormat: toFieldText(src.dateFormat),
  timezone: toFieldText(src.timezone),
  financialYearStart: toFieldText(src.financialYearStart),
  expiryRange: toFieldText(src.expiryRange),
  postExpiryGraceDays: toFieldText(src.postExpiryGraceDays),
  admissionExpiryDays: toFieldText(src.admissionExpiryDays),
  readmissionDiscount: toFieldText(src.readmissionDiscount),
  invoicePrefix: toFieldText(src.invoicePrefix),
  receiptPrefix: toFieldText(src.receiptPrefix),
  invoiceStartNumber: toFieldText(src.invoiceStartNumber),
  admissionFee: toFieldText(src.admissionFee),
  showLogoOnInvoice: toFieldBool(src.showLogoOnInvoice),
  whatsappSendMode: toFieldText(src.whatsappSendMode),
  whatsappLowBalance: toFieldText(src.whatsappLowBalance),
});

const SEND_MODES = [
  { value: 'MANUAL', label: 'Manual', help: 'You press Send in WhatsApp for each bill. It is free.' },
  {
    value: 'AUTO',
    label: 'Automatic',
    help: 'EZTRACK sends each new bill from your WhatsApp number. It uses your Fast2SMS credits.',
  },
];

export default function GeneralSettingsScreen({ navigation }) {
  const { theme } = useTheme();
  const { userRole, gymId } = useAuth();
  const { showToast } = useToast();

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState(null);
  const [initialForm, setInitialForm] = useState(null);
  const [errors, setErrors] = useState({});
  const [autoStatus, setAutoStatus] = useState(null);
  const isOwner = userRole === 'OWNER';

  useEffect(() => {
    if (userRole === 'STAFF') return undefined;
    let cancelled = false;
    api
      .get('/api/whatsapp/auto-status', { skipOfflineQueue: true })
      .then((res) => {
        if (cancelled) return;
        if (res.ok) setAutoStatus(res.data);
        // An old server has no automatic send. Hide the section.
        else if (res.status === 404) setAutoStatus({ noRoute: true });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [userRole]);

  const fetchSettings = useCallback(async () => {
    if (userRole === 'STAFF') {
      setLoading(false);
      return;
    }
    try {
      setLoading(true);
      const res = await api.get('/api/settings', { skipOfflineQueue: true });
      if (res.ok && res.data) {
        await syncSettingsCache(res.data, gymId);
        const next = pickFields(res.data);
        setForm(next);
        setInitialForm(next);
      } else {
        const cached = await loadBillingCache(BILLING_CACHE_KEYS.GYM_SETTINGS, gymId);
        if (cached?.data) {
          const next = pickFields(cached.data);
          setForm(next);
          setInitialForm(next);
        } else if (res.status !== 0) {
          showToast(api.extractErrorMessage(res.data, 'Failed to load settings'), 'error');
        }
      }
    } catch (_) {
      showToast('Failed to load settings', 'error');
    } finally {
      setLoading(false);
    }
  }, [gymId, showToast, userRole]);

  useEffect(() => {
    fetchSettings();
  }, [fetchSettings]);

  const isDirty = useMemo(
    () => form !== null && JSON.stringify(form) !== JSON.stringify(initialForm),
    [form, initialForm]
  );

  const handleSave = async () => {
    if (!(await ensureOnlineOrToast(showToast))) return;

    const nextErrors = numberErrors([
      ['expiryRange', 'Plan Expiry Alert', form.expiryRange, 'min1'],
      ['postExpiryGraceDays', 'Plan Expiry Grace', form.postExpiryGraceDays, 'min1'],
      ['admissionExpiryDays', 'Admission Expiry', form.admissionExpiryDays, 'min1'],
      ['readmissionDiscount', 'Readmission Discount', form.readmissionDiscount, 'percent'],
      ['invoiceStartNumber', 'Starting Invoice Number', form.invoiceStartNumber, 'min1'],
      ['admissionFee', 'Admission Fee', form.admissionFee, 'zero'],
      ['whatsappLowBalance', 'Low balance warning', form.whatsappLowBalance, 'zero'],
    ]);
    setErrors(nextErrors);
    const firstError = Object.values(nextErrors)[0];
    if (firstError) {
      showToast(firstError, 'error');
      return;
    }

    setSaving(true);
    try {
      const payload = {
        currency: form.currency || undefined,
        dateFormat: form.dateFormat || undefined,
        timezone: form.timezone || undefined,
        financialYearStart: form.financialYearStart || undefined,
        expiryRange: intOrOmit(form.expiryRange),
        postExpiryGraceDays: intOrOmit(form.postExpiryGraceDays),
        admissionExpiryDays: intOrOmit(form.admissionExpiryDays),
        readmissionDiscount: intOrOmit(form.readmissionDiscount),
        invoicePrefix: keptTextOrOmit(form.invoicePrefix),
        receiptPrefix: keptTextOrOmit(form.receiptPrefix),
        invoiceStartNumber: intOrOmit(form.invoiceStartNumber),
        admissionFee: floatOrOmit(form.admissionFee),
        showLogoOnInvoice: form.showLogoOnInvoice,
      };
      // Only an owner can change these. Send them only when they changed.
      if (isOwner && form.whatsappSendMode !== initialForm.whatsappSendMode) {
        payload.whatsappSendMode = form.whatsappSendMode;
      }
      if (isOwner && form.whatsappLowBalance !== initialForm.whatsappLowBalance) {
        payload.whatsappLowBalance = floatOrOmit(form.whatsappLowBalance);
      }
      const res = await api.put('/api/settings', payload, { skipOfflineQueue: true });
      if (res.ok && res.data) {
        await syncSettingsCache(res.data, gymId);
        const next = pickFields(res.data);
        setForm(next);
        setInitialForm(next);
        showToast(
          savedMessage('General settings saved successfully', [[form.expiryRange, initialForm.expiryRange], [form.postExpiryGraceDays, initialForm.postExpiryGraceDays], [form.admissionExpiryDays, initialForm.admissionExpiryDays], [form.readmissionDiscount, initialForm.readmissionDiscount], [form.invoiceStartNumber, initialForm.invoiceStartNumber], [form.admissionFee, initialForm.admissionFee], [form.invoicePrefix, initialForm.invoicePrefix], [form.receiptPrefix, initialForm.receiptPrefix], [form.whatsappLowBalance, initialForm.whatsappLowBalance]]),
          'success'
        );
      } else {
        showToast(api.extractErrorMessage(res.data, 'Failed to save general settings'), 'error');
      }
    } catch (_) {
      showToast('Failed to save general settings', 'error');
    } finally {
      setSaving(false);
    }
  };

  if (userRole === 'STAFF') {
    return (
      <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
        <SettingsSubHeader
          title="General Settings"
          onBack={() => navigation.goBack()}
          testIDPrefix="settings-general"
        />
        <AccessDenied detail="Settings are only available to managers and owners." />
      </View>
    );
  }

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <SettingsSubHeader
        title="General Settings"
        subtitle="Currency, dates, expiry & billing"
        onBack={() => navigation.goBack()}
        testIDPrefix="settings-general"
      />

      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator size="large" color={theme.colors.primary} />
        </View>
      ) : !form ? (
        <View style={styles.center}>
          <SettingsLoadError onRetry={fetchSettings} />
        </View>
      ) : (
        <ScrollView contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
          <OfflineOnlineOnlyNotice />

          <View style={[styles.card, { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder }]}>
            <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>Locale & Fiscal Year</Text>

            <SelectField
              testID="settings-general-currency"
              label="Currency"
              value={form.currency}
              options={CURRENCY_OPTIONS}
              onChange={(val) => setForm((p) => ({ ...p, currency: val }))}
            />

            <SelectField
              testID="settings-general-date-format"
              label="Date Format"
              value={form.dateFormat}
              options={DATE_FORMAT_OPTIONS}
              onChange={(val) => setForm((p) => ({ ...p, dateFormat: val }))}
            />

            <SelectField
              testID="settings-general-timezone"
              label="Timezone"
              value={form.timezone}
              options={TIMEZONE_OPTIONS}
              onChange={(val) => setForm((p) => ({ ...p, timezone: val }))}
            />

            <SelectField
              testID="settings-general-fy-start"
              label="Financial Year Start"
              value={form.financialYearStart}
              options={FY_START_OPTIONS}
              onChange={(val) => setForm((p) => ({ ...p, financialYearStart: val }))}
              containerStyle={{ marginBottom: 0 }}
            />
          </View>

          <View style={[styles.card, { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder }]}>
            <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>Membership Expiry & Grace</Text>

            <Input
              testID="settings-general-expiry-range"
              label="Plan Expiry Alert (Days before Due Date)"
              keyboardType="numeric"
              value={form.expiryRange}
              onChangeText={(t) => {
                setForm((p) => ({ ...p, expiryRange: t.replace(/[^0-9]/g, '') }));
                setErrors((e) => ({ ...e, expiryRange: undefined }));
              }}
              error={errors.expiryRange}
              hint='Days to consider members as "Expiring Soon"'
            />

            <Input
              testID="settings-general-grace-days"
              label="Plan Expiry Grace (Days after Due Date)"
              keyboardType="numeric"
              value={form.postExpiryGraceDays}
              onChangeText={(t) => {
                setForm((p) => ({ ...p, postExpiryGraceDays: t.replace(/[^0-9]/g, '') }));
                setErrors((e) => ({ ...e, postExpiryGraceDays: undefined }));
              }}
              error={errors.postExpiryGraceDays}
              hint='Days after expiry to keep in "Expiring Soon"'
            />

            <Input
              testID="settings-general-admission-expiry-days"
              label="Admission Expiry (Days after Due Date)"
              keyboardType="numeric"
              value={form.admissionExpiryDays}
              onChangeText={(t) => {
                setForm((p) => ({ ...p, admissionExpiryDays: t.replace(/[^0-9]/g, '') }));
                setErrors((e) => ({ ...e, admissionExpiryDays: undefined }));
              }}
              error={errors.admissionExpiryDays}
              hint="Days until admission is revoked"
            />

            <Input
              testID="settings-general-readmission-discount"
              label="Readmission Discount (%)"
              keyboardType="numeric"
              value={form.readmissionDiscount}
              onChangeText={(t) => {
                setForm((p) => ({ ...p, readmissionDiscount: t.replace(/[^0-9]/g, '') }));
                setErrors((e) => ({ ...e, readmissionDiscount: undefined }));
              }}
              error={errors.readmissionDiscount}
              hint="Discount for returning members"
              containerStyle={{ marginBottom: 0 }}
            />
          </View>

          <View style={[styles.card, { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder }]}>
            <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>Invoice Numbering</Text>

            <Input
              testID="settings-billing-invoice-prefix"
              label="Invoice Prefix"
              autoCapitalize="characters"
              value={form.invoicePrefix}
              onChangeText={(t) => setForm((p) => ({ ...p, invoicePrefix: t }))}
            />

            <Input
              testID="settings-billing-receipt-prefix"
              label="Receipt Prefix"
              autoCapitalize="characters"
              value={form.receiptPrefix}
              onChangeText={(t) => setForm((p) => ({ ...p, receiptPrefix: t }))}
            />

            <Input
              testID="settings-billing-invoice-start"
              label="Starting Invoice Number"
              keyboardType="numeric"
              value={form.invoiceStartNumber}
              onChangeText={(t) => {
                setErrors((e) => ({ ...e, invoiceStartNumber: undefined }));
                setForm((p) => ({ ...p, invoiceStartNumber: t.replace(/[^0-9]/g, '') }));
              }}
              error={errors.invoiceStartNumber}
              errorTestID="settings-billing-invoice-start-error"
              containerStyle={{ marginBottom: 0 }}
            />
          </View>

          <View style={[styles.card, { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder }]}>
            <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>Fees & Invoice Logo</Text>

            <Input
              testID="settings-billing-admission-fee"
              label="Admission Fee (₹)"
              keyboardType="decimal-pad"
              value={form.admissionFee}
              onChangeText={(t) => {
                setErrors((e) => ({ ...e, admissionFee: undefined }));
                setForm((p) => ({ ...p, admissionFee: t }));
              }}
              error={errors.admissionFee}
              errorTestID="settings-billing-admission-fee-error"
            />

            <SettingSwitchRow
              testID="settings-billing-show-logo"
              label="Show logo on invoices"
              value={form.showLogoOnInvoice}
              onValueChange={(val) => setForm((p) => ({ ...p, showLogoOnInvoice: val }))}
            />
          </View>

          {autoStatus?.noRoute ? null : (
          <View
            testID="whatsapp-send-mode"
            style={[styles.card, { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder }]}
          >
            <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>Send WhatsApp messages</Text>

            {SEND_MODES.map((item) => {
              const mode = form.whatsappSendMode || 'MANUAL';
              const selected = mode === item.value;
              const disabled = !isOwner || (item.value === 'AUTO' && !autoStatus?.ready && !selected);
              return (
                <TouchableOpacity
                  key={item.value}
                  testID={`whatsapp-send-mode-${item.value.toLowerCase()}`}
                  accessibilityRole="radio"
                  accessibilityState={{ selected, disabled }}
                  disabled={disabled}
                  onPress={() => setForm((p) => ({ ...p, whatsappSendMode: item.value }))}
                  style={[styles.modeRow, disabled && !selected && styles.modeOff]}
                >
                  <Ionicons
                    name={selected ? 'radio-button-on' : 'radio-button-off'}
                    size={20}
                    color={selected ? colors.primary : theme.colors.textMuted}
                  />
                  <View style={styles.modeText}>
                    <Text style={[styles.modeLabel, { color: theme.colors.text }]}>{item.label}</Text>
                    <Text style={[styles.modeHelp, { color: theme.colors.textMuted }]}>{item.help}</Text>
                  </View>
                </TouchableOpacity>
              );
            })}

            {autoStatus && !autoStatus.ready ? (
              <Text style={[styles.missing, { color: colors.warning, backgroundColor: colors.warningBg }]}>
                {['Automatic needs this first:', ...(autoStatus.missing || []).map((text) => `• ${text}`),
                  'Use the website: Settings > WhatsApp.'].join('\n')}
              </Text>
            ) : null}

            <Input
              testID="whatsapp-low-balance"
              label="Low balance warning (Rs)"
              keyboardType="decimal-pad"
              editable={isOwner}
              value={form.whatsappLowBalance}
              onChangeText={(t) => {
                setErrors((e) => ({ ...e, whatsappLowBalance: undefined }));
                setForm((p) => ({ ...p, whatsappLowBalance: t }));
              }}
              error={errors.whatsappLowBalance}
              containerStyle={{ marginBottom: 0 }}
            />
            {typeof autoStatus?.balance === 'number' ? (
              <Text style={[styles.modeHelp, { color: theme.colors.text, marginTop: 8 }]}>
                WhatsApp balance: Rs {autoStatus.balance.toLocaleString('en-IN')}
              </Text>
            ) : null}
            {!isOwner ? (
              <Text style={[styles.modeHelp, { color: theme.colors.textMuted, marginTop: 8 }]}>
                Only the owner can change these.
              </Text>
            ) : null}
          </View>
          )}

          <Button
            testID="settings-general-save-btn"
            title={saving ? 'Saving...' : 'Save Changes'}
            loading={saving}
            disabled={!isDirty}
            onPress={handleSave}
          />
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  scrollContent: { padding: 16, paddingBottom: 32, gap: 16 },
  card: {
    borderRadius: 16,
    padding: 16,
    borderWidth: 1,
  },
  sectionTitle: {
    fontSize: 15,
    fontWeight: '700',
    marginBottom: 14,
  },
  modeRow: { flexDirection: 'row', gap: 10, marginBottom: 12 },
  modeOff: { opacity: 0.5 },
  modeText: { flex: 1 },
  modeLabel: { fontSize: 14, fontWeight: '600' },
  modeHelp: { fontSize: 12 },
  missing: { fontSize: 13, padding: 12, borderRadius: 8, marginBottom: 12 },
});
