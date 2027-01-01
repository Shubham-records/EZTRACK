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

const pickFields = (src) => ({
  invoicePrefix: toFieldText(src.invoicePrefix),
  receiptPrefix: toFieldText(src.receiptPrefix),
  invoiceStartNumber: toFieldText(src.invoiceStartNumber),
  admissionFee: toFieldText(src.admissionFee),
  reAdmissionFee: toFieldText(src.reAdmissionFee),
  showLogoOnInvoice: toFieldBool(src.showLogoOnInvoice),
});

export default function BillingSettingsScreen({ navigation }) {
  const { theme } = useTheme();
  const { userRole, gymId } = useAuth();
  const { showToast } = useToast();

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState(null);
  const [initialForm, setInitialForm] = useState(null);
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
    () => form !== null && JSON.stringify(form) !== JSON.stringify(initialForm),
    [form, initialForm]
  );

  const handleSave = async () => {
    if (!(await ensureOnlineOrToast(showToast))) return;

    const nextErrors = numberErrors([
      ['invoiceStartNumber', 'Starting Invoice Number', form.invoiceStartNumber, 'min1'],
      ['admissionFee', 'Admission Fee', form.admissionFee, 'zero'],
      ['reAdmissionFee', 'Re-Admission Fee', form.reAdmissionFee, 'zero'],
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
        invoicePrefix: keptTextOrOmit(form.invoicePrefix),
        receiptPrefix: keptTextOrOmit(form.receiptPrefix),
        invoiceStartNumber: intOrOmit(form.invoiceStartNumber),
        admissionFee: floatOrOmit(form.admissionFee),
        reAdmissionFee: floatOrOmit(form.reAdmissionFee),
        showLogoOnInvoice: form.showLogoOnInvoice,
      };
      const res = await api.put('/api/settings', payload, { skipOfflineQueue: true });
      if (res.ok && res.data) {
        await syncSettingsCache(res.data, gymId);
        const next = pickFields(res.data);
        setForm(next);
        setInitialForm(next);
        showToast(
          savedMessage('Billing & invoice settings saved successfully', [[form.invoiceStartNumber, initialForm.invoiceStartNumber], [form.admissionFee, initialForm.admissionFee], [form.reAdmissionFee, initialForm.reAdmissionFee], [form.invoicePrefix, initialForm.invoicePrefix], [form.receiptPrefix, initialForm.receiptPrefix]]),
          'success'
        );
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
      ) : !form ? (
        <View style={styles.center}>
          <SettingsLoadError onRetry={fetchSettings} />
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
