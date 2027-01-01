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
  savedMessage,
  numberErrors,
  toFieldText,
  intOrOmit,
  SettingsSubHeader,
  OfflineOnlineOnlyNotice,
  ensureOnlineOrToast,
  syncSettingsCache,
} from './settingsShared';

const pickFields = (src) => ({
  lowStockThreshold: toFieldText(src.lowStockThreshold),
  expiryWarningDays: toFieldText(src.expiryWarningDays),
});

export default function StockSettingsScreen({ navigation }) {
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
          showToast(api.extractErrorMessage(res.data, 'Failed to load stock settings'), 'error');
        }
      }
    } catch (_) {
      showToast('Failed to load stock settings', 'error');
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
      ['lowStockThreshold', 'Low Stock Threshold', form.lowStockThreshold, 'min1'],
      ['expiryWarningDays', 'Expiry Warning', form.expiryWarningDays, 'min1'],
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
        lowStockThreshold: intOrOmit(form.lowStockThreshold),
        expiryWarningDays: intOrOmit(form.expiryWarningDays),
      };
      const res = await api.put('/api/settings', payload, { skipOfflineQueue: true });
      if (res.ok && res.data) {
        await syncSettingsCache(res.data, gymId);
        const next = pickFields(res.data);
        setForm(next);
        setInitialForm(next);
        showToast(
          savedMessage('Stock settings saved successfully', [[form.lowStockThreshold, initialForm.lowStockThreshold], [form.expiryWarningDays, initialForm.expiryWarningDays]]),
          'success'
        );
      } else {
        showToast(api.extractErrorMessage(res.data, 'Failed to save stock settings'), 'error');
      }
    } catch (_) {
      showToast('Failed to save stock settings', 'error');
    } finally {
      setSaving(false);
    }
  };

  if (userRole === 'STAFF') {
    return (
      <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
        <SettingsSubHeader
          title="Stock Settings"
          onBack={() => navigation.goBack()}
          testIDPrefix="settings-stock"
        />
        <AccessDenied detail="Settings are only available to managers and owners." />
      </View>
    );
  }

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <SettingsSubHeader
        title="Stock Management Settings"
        subtitle="Low stock & expiry alerts"
        onBack={() => navigation.goBack()}
        testIDPrefix="settings-stock"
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
            <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>Inventory Thresholds</Text>

            <Input
              testID="settings-stock-low-threshold"
              label="Low Stock Threshold"
              keyboardType="numeric"
              value={form.lowStockThreshold}
              onChangeText={(t) => {
                setForm((p) => ({ ...p, lowStockThreshold: t.replace(/[^0-9]/g, '') }));
                setErrors((e) => ({ ...e, lowStockThreshold: undefined }));
              }}
              error={errors.lowStockThreshold}
              hint="Alert when quantity falls below this"
            />

            <Input
              testID="settings-stock-expiry-warning-days"
              label="Expiry Warning (Days)"
              keyboardType="numeric"
              value={form.expiryWarningDays}
              onChangeText={(t) => {
                setForm((p) => ({ ...p, expiryWarningDays: t.replace(/[^0-9]/g, '') }));
                setErrors((e) => ({ ...e, expiryWarningDays: undefined }));
              }}
              error={errors.expiryWarningDays}
              hint="Highlight products expiring within"
              containerStyle={{ marginBottom: 0 }}
            />
          </View>

          <Button
            testID="settings-stock-save-btn"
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
