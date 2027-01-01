import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { View, StyleSheet, ScrollView, ActivityIndicator } from 'react-native';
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
  savedMessage,
  numberErrors,
  toFieldText,
  intOrOmit,
  SettingsSubHeader,
  OfflineOnlineOnlyNotice,
  SettingSwitchRow,
  ensureOnlineOrToast,
  syncSettingsCache,
} from './settingsShared';

const pickFields = (src) => ({
  enableWhatsAppReminders: toFieldBool(src.enableWhatsAppReminders),
  reminderDaysBefore: toFieldText(src.reminderDaysBefore),
});

export default function NotificationSettingsScreen({ navigation }) {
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
          showToast(api.extractErrorMessage(res.data, 'Failed to load notification settings'), 'error');
        }
      }
    } catch (_) {
      showToast('Failed to load notification settings', 'error');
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
      ['reminderDaysBefore', 'Reminder Days Before Expiry', form.reminderDaysBefore, 'min1'],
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
        enableWhatsAppReminders: form.enableWhatsAppReminders,
        reminderDaysBefore: intOrOmit(form.reminderDaysBefore),
      };
      const res = await api.put('/api/settings', payload, { skipOfflineQueue: true });
      if (res.ok && res.data) {
        await syncSettingsCache(res.data, gymId);
        const next = pickFields(res.data);
        setForm(next);
        setInitialForm(next);
        showToast(
          savedMessage('Notification settings saved successfully', [[form.reminderDaysBefore, initialForm.reminderDaysBefore]]),
          'success'
        );
      } else {
        showToast(api.extractErrorMessage(res.data, 'Failed to save notification settings'), 'error');
      }
    } catch (_) {
      showToast('Failed to save notification settings', 'error');
    } finally {
      setSaving(false);
    }
  };

  if (userRole === 'STAFF') {
    return (
      <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
        <SettingsSubHeader
          title="Notification Settings"
          onBack={() => navigation.goBack()}
          testIDPrefix="settings-notifications"
        />
        <AccessDenied detail="Settings are only available to managers and owners." />
      </View>
    );
  }

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <SettingsSubHeader
        title="Notification Settings"
        subtitle="WhatsApp expiry reminders"
        onBack={() => navigation.goBack()}
        testIDPrefix="settings-notifications"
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
              testID="settings-notifications-enable-wa"
              label="Enable WhatsApp Reminders"
              description="Generate WhatsApp links for expiry reminders"
              value={form.enableWhatsAppReminders}
              onValueChange={(val) => setForm((p) => ({ ...p, enableWhatsAppReminders: val }))}
            />

            {form.enableWhatsAppReminders && (
              <Input
                testID="settings-notifications-days-before"
                label="Reminder Days Before Expiry"
                keyboardType="numeric"
                value={form.reminderDaysBefore}
                onChangeText={(t) => {
                  setForm((p) => ({ ...p, reminderDaysBefore: t.replace(/[^0-9]/g, '') }));
                  setErrors((e) => ({ ...e, reminderDaysBefore: undefined }));
                }}
                error={errors.reminderDaysBefore}
                hint="Show reminder button this many days before expiry"
                containerStyle={{ marginBottom: 0 }}
              />
            )}
          </View>

          <Button
            testID="settings-notifications-save-btn"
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
