import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { View, Text, StyleSheet, ScrollView, ActivityIndicator } from 'react-native';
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
  DEFAULT_SETTINGS,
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

const pickFields = (src = {}) => ({
  currency: src.currency || DEFAULT_SETTINGS.currency,
  dateFormat: src.dateFormat || DEFAULT_SETTINGS.dateFormat,
  timezone: src.timezone || DEFAULT_SETTINGS.timezone,
  financialYearStart: src.financialYearStart || DEFAULT_SETTINGS.financialYearStart,
  expiryRange: String(src.expiryRange ?? DEFAULT_SETTINGS.expiryRange),
  postExpiryGraceDays: String(src.postExpiryGraceDays ?? DEFAULT_SETTINGS.postExpiryGraceDays),
  admissionExpiryDays: String(src.admissionExpiryDays ?? DEFAULT_SETTINGS.admissionExpiryDays),
  readmissionDiscount: String(src.readmissionDiscount ?? DEFAULT_SETTINGS.readmissionDiscount),
  invoicePrefix: src.invoicePrefix ?? DEFAULT_SETTINGS.invoicePrefix,
  receiptPrefix: src.receiptPrefix ?? DEFAULT_SETTINGS.receiptPrefix,
  invoiceStartNumber: String(src.invoiceStartNumber ?? DEFAULT_SETTINGS.invoiceStartNumber),
  admissionFee: String(src.admissionFee ?? DEFAULT_SETTINGS.admissionFee),
  showLogoOnInvoice:
    src.showLogoOnInvoice !== undefined
      ? Boolean(src.showLogoOnInvoice)
      : DEFAULT_SETTINGS.showLogoOnInvoice,
});

export default function GeneralSettingsScreen({ navigation }) {
  const { theme } = useTheme();
  const { userRole, gymId } = useAuth();
  const { showToast } = useToast();

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState(() => pickFields(DEFAULT_SETTINGS));
  const [initialForm, setInitialForm] = useState(() => pickFields(DEFAULT_SETTINGS));
  const [errors, setErrors] = useState({});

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
    () => JSON.stringify(form) !== JSON.stringify(initialForm),
    [form, initialForm]
  );

  const handleSave = async () => {
    if (!(await ensureOnlineOrToast(showToast))) return;

    const admFee = parseFloat(form.admissionFee);
    const startNum = parseInt(form.invoiceStartNumber, 10);
    const nextErrors = {};
    if (form.admissionFee !== '' && (Number.isNaN(admFee) || admFee < 0)) {
      nextErrors.admissionFee = 'Admission fee must be 0 or greater';
    }
    if (form.invoiceStartNumber !== '' && (Number.isNaN(startNum) || startNum < 0)) {
      nextErrors.invoiceStartNumber = 'Starting invoice number must be 0 or greater';
    }
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;

    setSaving(true);
    try {
      const payload = {
        currency: form.currency,
        dateFormat: form.dateFormat,
        timezone: form.timezone,
        financialYearStart: form.financialYearStart,
        expiryRange: parseInt(form.expiryRange, 10) || 0,
        postExpiryGraceDays: parseInt(form.postExpiryGraceDays, 10) || 0,
        admissionExpiryDays: parseInt(form.admissionExpiryDays, 10) || 0,
        readmissionDiscount: parseInt(form.readmissionDiscount, 10) || 0,
        invoicePrefix: form.invoicePrefix,
        receiptPrefix: form.receiptPrefix,
        invoiceStartNumber: Number.isNaN(startNum) ? 1 : startNum,
        admissionFee: Number.isNaN(admFee) ? 0 : admFee,
        showLogoOnInvoice: form.showLogoOnInvoice,
      };
      const res = await api.put('/api/settings', payload, { skipOfflineQueue: true });
      if (res.ok && res.data) {
        await syncSettingsCache(res.data, gymId);
        const next = pickFields(res.data);
        setForm(next);
        setInitialForm(next);
        showToast('General settings saved successfully', 'success');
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
              onChangeText={(t) => setForm((p) => ({ ...p, expiryRange: t.replace(/[^0-9]/g, '') }))}
              hint='Days to consider members as "Expiring Soon"'
            />

            <Input
              testID="settings-general-grace-days"
              label="Plan Expiry Grace (Days after Due Date)"
              keyboardType="numeric"
              value={form.postExpiryGraceDays}
              onChangeText={(t) => setForm((p) => ({ ...p, postExpiryGraceDays: t.replace(/[^0-9]/g, '') }))}
              hint='Days after expiry to keep in "Expiring Soon"'
            />

            <Input
              testID="settings-general-admission-expiry-days"
              label="Admission Expiry (Days after Due Date)"
              keyboardType="numeric"
              value={form.admissionExpiryDays}
              onChangeText={(t) => setForm((p) => ({ ...p, admissionExpiryDays: t.replace(/[^0-9]/g, '') }))}
              hint="Days until admission is revoked"
            />

            <Input
              testID="settings-general-readmission-discount"
              label="Readmission Discount (%)"
              keyboardType="numeric"
              value={form.readmissionDiscount}
              onChangeText={(t) => setForm((p) => ({ ...p, readmissionDiscount: t.replace(/[^0-9]/g, '') }))}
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
});
