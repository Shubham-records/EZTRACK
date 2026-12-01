import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { View, Text, StyleSheet, ScrollView, ActivityIndicator } from 'react-native';
import { useTheme } from '../../context/ThemeContext';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { api } from '../../services/api';
import { BILLING_CACHE_KEYS, loadBillingCache } from '../../services/billingCache';
import Input from '../../components/Input';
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

const pickFields = (src = {}) => ({
  invoicePrefix: src.invoicePrefix ?? DEFAULT_SETTINGS.invoicePrefix,
  receiptPrefix: src.receiptPrefix ?? DEFAULT_SETTINGS.receiptPrefix,
  invoiceStartNumber: String(src.invoiceStartNumber ?? DEFAULT_SETTINGS.invoiceStartNumber),
  admissionFee: String(src.admissionFee ?? DEFAULT_SETTINGS.admissionFee),
  reAdmissionFee: String(src.reAdmissionFee ?? DEFAULT_SETTINGS.reAdmissionFee),
  showLogoOnInvoice:
    src.showLogoOnInvoice !== undefined
      ? Boolean(src.showLogoOnInvoice)
      : DEFAULT_SETTINGS.showLogoOnInvoice,
});

export default function BillingSettingsScreen({ navigation }) {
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
          showToast(api.extractErrorMessage(res.data, 'Failed to load billing settings'), 'error');
        }
      }
    } catch (_) {
      showToast('Failed to load billing settings', 'error');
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
    const reAdmFee = parseFloat(form.reAdmissionFee);
    const startNum = parseInt(form.invoiceStartNumber, 10);
    const nextErrors = {};
    if (form.admissionFee !== '' && (Number.isNaN(admFee) || admFee < 0)) {
      nextErrors.admissionFee = 'Admission fee must be 0 or greater';
    }
    if (form.reAdmissionFee !== '' && (Number.isNaN(reAdmFee) || reAdmFee < 0)) {
      nextErrors.reAdmissionFee = 'Re-Admission fee must be 0 or greater';
    }
    if (form.invoiceStartNumber !== '' && (Number.isNaN(startNum) || startNum < 0)) {
      nextErrors.invoiceStartNumber = 'Starting invoice number must be 0 or greater';
    }
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;

    setSaving(true);
    try {
      const payload = {
        invoicePrefix: form.invoicePrefix,
        receiptPrefix: form.receiptPrefix,
        invoiceStartNumber: Number.isNaN(startNum) ? 1 : startNum,
        admissionFee: Number.isNaN(admFee) ? 0 : admFee,
        reAdmissionFee: Number.isNaN(reAdmFee) ? 0 : reAdmFee,
        showLogoOnInvoice: form.showLogoOnInvoice,
      };
      const res = await api.put('/api/settings', payload, { skipOfflineQueue: true });
      if (res.ok && res.data) {
        await syncSettingsCache(res.data, gymId);
        const next = pickFields(res.data);
        setForm(next);
        setInitialForm(next);
        showToast('Billing & invoice settings saved successfully', 'success');
      } else {
        showToast(api.extractErrorMessage(res.data, 'Failed to save billing settings'), 'error');
      }
    } catch (_) {
      showToast('Failed to save billing settings', 'error');
    } finally {
      setSaving(false);
    }
  };

  if (userRole === 'STAFF') {
    return (
      <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
        <SettingsSubHeader
          title="Billing & Invoice Settings"
          onBack={() => navigation.goBack()}
          testIDPrefix="settings-billing"
        />
        <AccessDenied detail="Settings are only available to managers and owners." />
      </View>
    );
  }

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <SettingsSubHeader
        title="Billing & Invoice Settings"
        subtitle="Prefixes, default fees & invoice logo"
        onBack={() => navigation.goBack()}
        testIDPrefix="settings-billing"
      />

      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator size="large" color={theme.colors.primary} />
        </View>
      ) : (
        <ScrollView contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
          <OfflineOnlineOnlyNotice />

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
            <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>Default Fees</Text>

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

            <Input
              testID="settings-billing-readmission-fee"
              label="Re-Admission Fee (₹)"
              keyboardType="decimal-pad"
              value={form.reAdmissionFee}
              onChangeText={(t) => {
                setErrors((e) => ({ ...e, reAdmissionFee: undefined }));
                setForm((p) => ({ ...p, reAdmissionFee: t }));
              }}
              error={errors.reAdmissionFee}
              errorTestID="settings-billing-readmission-fee-error"
            />

            <SettingSwitchRow
              testID="settings-billing-show-logo"
              label="Show logo on invoices"
              value={form.showLogoOnInvoice}
              onValueChange={(val) => setForm((p) => ({ ...p, showLogoOnInvoice: val }))}
            />
          </View>

          <Button
            testID="settings-billing-save-btn"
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
