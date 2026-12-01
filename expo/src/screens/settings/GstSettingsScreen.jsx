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
  enableGST: Boolean(src.enableGST ?? DEFAULT_SETTINGS.enableGST),
  memberGSTPercent: String(src.memberGSTPercent ?? DEFAULT_SETTINGS.memberGSTPercent),
  proteinGSTPercent: String(src.proteinGSTPercent ?? DEFAULT_SETTINGS.proteinGSTPercent),
  gstin: src.gstin || '',
  showGSTBreakup: src.showGSTBreakup !== undefined ? Boolean(src.showGSTBreakup) : DEFAULT_SETTINGS.showGSTBreakup,
  hsnService: src.hsnService ?? DEFAULT_SETTINGS.hsnService,
  hsnGoods: src.hsnGoods ?? DEFAULT_SETTINGS.hsnGoods,
});

export default function GstSettingsScreen({ navigation }) {
  const { theme } = useTheme();
  const { userRole, gymId } = useAuth();
  const { showToast } = useToast();

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState(() => pickFields(DEFAULT_SETTINGS));
  const [initialForm, setInitialForm] = useState(() => pickFields(DEFAULT_SETTINGS));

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
    () => JSON.stringify(form) !== JSON.stringify(initialForm),
    [form, initialForm]
  );

  const handleSave = async () => {
    if (!(await ensureOnlineOrToast(showToast))) return;

    setSaving(true);
    try {
      const payload = {
        enableGST: form.enableGST,
        memberGSTPercent: parseFloat(form.memberGSTPercent) || 0,
        proteinGSTPercent: parseFloat(form.proteinGSTPercent) || 0,
        gstin: form.gstin.trim(),
        showGSTBreakup: form.showGSTBreakup,
        hsnService: form.hsnService.trim(),
        hsnGoods: form.hsnGoods.trim(),
      };
      const res = await api.put('/api/settings', payload, { skipOfflineQueue: true });
      if (res.ok && res.data) {
        await syncSettingsCache(res.data, gymId);
        const next = pickFields(res.data);
        setForm(next);
        setInitialForm(next);
        showToast('GST & tax settings saved successfully', 'success');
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
                <Input
                  testID="settings-gst-member-percent"
                  label="Member GST %"
                  keyboardType="decimal-pad"
                  value={form.memberGSTPercent}
                  onChangeText={(t) => setForm((p) => ({ ...p, memberGSTPercent: t }))}
                />

                <Input
                  testID="settings-gst-protein-percent"
                  label="Protein GST %"
                  keyboardType="decimal-pad"
                  value={form.proteinGSTPercent}
                  onChangeText={(t) => setForm((p) => ({ ...p, proteinGSTPercent: t }))}
                />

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
                  label="Show GST breakup on invoices"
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
});
