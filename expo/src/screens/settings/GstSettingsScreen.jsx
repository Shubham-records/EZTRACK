import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { View, Text, StyleSheet, ScrollView, ActivityIndicator } from 'react-native';
import { useTheme } from '../../context/ThemeContext';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { api } from '../../services/api';
import { BILLING_CACHE_KEYS, loadBillingCache } from '../../services/billingCache';
import Input from '../../components/Input';
import { colors } from '../../theme/colors';
import Button from '../../components/Button';
import AccessDenied from '../../components/AccessDenied';
import {
  SettingsLoadError,
  toFieldBool,
  textOrOmit,
  keptTextOrOmit,
  numberErrors,
  savedMessage,
  toFieldText,
  floatOrOmit,
  SettingsSubHeader,
  OfflineOnlineOnlyNotice,
  SettingSwitchRow,
  ensureOnlineOrToast,
  syncSettingsCache,
} from './settingsShared';

const pickFields = (src) => ({
  enableGST: toFieldBool(src.enableGST),
  admissionGSTPercent: toFieldText(src.admissionGSTPercent),
  reAdmissionGSTPercent: toFieldText(src.reAdmissionGSTPercent),
  renewalGSTPercent: toFieldText(src.renewalGSTPercent),
  proteinGSTPercent: toFieldText(src.proteinGSTPercent),
  gstin: toFieldText(src.gstin),
  showGSTBreakup: toFieldBool(src.showGSTBreakup),
  hsnService: toFieldText(src.hsnService),
  hsnGoods: toFieldText(src.hsnGoods),
});

// Each row is [key, label, testID].
const PERCENT_FIELDS = [
  ['admissionGSTPercent', 'Admission GST %', 'settings-gst-admission-percent'],
  ['reAdmissionGSTPercent', 'Re-Admission GST %', 'settings-gst-readmission-percent'],
  ['renewalGSTPercent', 'Renewal GST %', 'settings-gst-renewal-percent'],
  ['proteinGSTPercent', 'Protein GST %', 'settings-gst-protein-percent'],
];

export default function GstSettingsScreen({ navigation }) {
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
          showToast(api.extractErrorMessage(res.data, 'Failed to load GST settings'), 'error');
        }
      }
    } catch (_) {
      showToast('Failed to load GST settings', 'error');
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

    const nextErrors = numberErrors(
      PERCENT_FIELDS.map(([key, label]) => [key, label, form[key], 'percent'])
    );
    setErrors(nextErrors);
    const firstError = Object.values(nextErrors)[0];
    if (firstError) {
      showToast(firstError, 'error');
      return;
    }

    setSaving(true);
    try {
      const payload = {
        enableGST: form.enableGST,
        ...Object.fromEntries(PERCENT_FIELDS.map(([key]) => [key, floatOrOmit(form[key])])),
        gstin: textOrOmit(form.gstin.trim(), initialForm.gstin),
        showGSTBreakup: form.showGSTBreakup,
        hsnService: keptTextOrOmit(form.hsnService.trim()),
        hsnGoods: keptTextOrOmit(form.hsnGoods.trim()),
      };
      const res = await api.put('/api/settings', payload, { skipOfflineQueue: true });
      if (res.ok && res.data) {
        await syncSettingsCache(res.data, gymId);
        const next = pickFields(res.data);
        setForm(next);
        setInitialForm(next);
        showToast(
          savedMessage('GST & tax settings saved successfully', [...PERCENT_FIELDS.map(([key]) => [form[key], initialForm[key]]), [form.hsnService, initialForm.hsnService], [form.hsnGoods, initialForm.hsnGoods]]),
          'success'
        );
      } else {
        showToast(api.extractErrorMessage(res.data, 'Failed to save GST settings'), 'error');
      }
    } catch (_) {
      showToast('Failed to save GST settings', 'error');
    } finally {
      setSaving(false);
    }
  };

  if (userRole === 'STAFF') {
    return (
      <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
        <SettingsSubHeader
          title="GST & Tax"
          onBack={() => navigation.goBack()}
          testIDPrefix="settings-gst"
        />
        <AccessDenied detail="Settings are only available to managers and owners." />
      </View>
    );
  }

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <SettingsSubHeader
        title="GST & Tax Configuration"
        subtitle="GST rates, GSTIN & HSN codes"
        onBack={() => navigation.goBack()}
        testIDPrefix="settings-gst"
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
            <SettingSwitchRow
              testID="settings-gst-enable"
              label="Enable GST Calculation"
              value={form.enableGST}
              onValueChange={(val) => setForm((p) => ({ ...p, enableGST: val }))}
            />

            {form.enableGST && (
              <>
                {PERCENT_FIELDS.map(([key, label, testID]) => (
                  <Input
                    key={key}
                    testID={testID}
                    label={label}
                    keyboardType="decimal-pad"
                    value={form[key]}
                    onChangeText={(t) => {
                      setForm((p) => ({ ...p, [key]: t }));
                      setErrors((e) => ({ ...e, [key]: undefined }));
                    }}
                    error={errors[key]}
                  />
                ))}
                <Text style={[styles.help, { color: theme.colors.textMuted }]}>
                  GST is included in the price. The member pays the same total. 0 means no GST for that bill type. New bills use these values. Old bills do not change.
                </Text>

                {!form.gstin.trim() && (
                  <Text
                    testID="settings-gst-gstin-note"
                    style={[styles.note, { color: colors.warning, backgroundColor: colors.warningBg }]}
                  >
                    Enter your GSTIN. Turn on GST only if the gym has a GST registration.
                  </Text>
                )}

                <Input
                  testID="settings-gst-gstin"
                  label="GSTIN"
                  placeholder="Enter your GSTIN"
                  autoCapitalize="characters"
                  value={form.gstin}
                  onChangeText={(t) => setForm((p) => ({ ...p, gstin: t }))}
                />

                <SettingSwitchRow
                  testID="settings-gst-show-breakup"
                  label="Show GST on bills"
                  value={form.showGSTBreakup}
                  onValueChange={(val) => setForm((p) => ({ ...p, showGSTBreakup: val }))}
                />

                <Input
                  testID="settings-gst-hsn-service"
                  label="HSN Code (Services - Memberships)"
                  value={form.hsnService}
                  onChangeText={(t) => setForm((p) => ({ ...p, hsnService: t }))}
                />

                <Input
                  testID="settings-gst-hsn-goods"
                  label="HSN Code (Goods - Proteins)"
                  value={form.hsnGoods}
                  onChangeText={(t) => setForm((p) => ({ ...p, hsnGoods: t }))}
                  containerStyle={{ marginBottom: 0 }}
                />
              </>
            )}
          </View>

          <Button
            testID="settings-gst-save-btn"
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
  help: { fontSize: 12, marginBottom: 12 },
  note: { fontSize: 13, padding: 12, borderRadius: 8, marginBottom: 12 },
});
