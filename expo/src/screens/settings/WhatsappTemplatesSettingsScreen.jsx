import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
} from 'react-native';
import { useTheme } from '../../context/ThemeContext';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { api } from '../../services/api';
import { BILLING_CACHE_KEYS, loadBillingCache } from '../../services/billingCache';
import Input from '../../components/Input';
import Button from '../../components/Button';
import AccessDenied from '../../components/AccessDenied';
import { colors } from '../../theme/colors';
import {
  SettingsSubHeader,
  OfflineOnlineOnlyNotice,
  ensureOnlineOrToast,
  syncWhatsappTemplatesCache,
} from './settingsShared';

const WA_TEMPLATE_TYPES = [
  'Admission',
  'Re-Admission',
  'Renewal',
  'Protein',
  'Membership Expiring',
  'Membership Expired',
];

const PLACEHOLDERS = [
  '{customerName}',
  '{gymName}',
  '{total}',
  '{paidAmount}',
  '{balance}',
  '{planType}',
  '{planPeriod}',
  '{date}',
  '{paymentMode}',
  '{branchName}',
  '{daysLeft}',
  '{expiryDate}',
];

export default function WhatsappTemplatesSettingsScreen({ navigation }) {
  const { theme, isDark } = useTheme();
  const { userRole, gymId, gymInfo } = useAuth();
  const { showToast } = useToast();

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [waTemplates, setWaTemplates] = useState([]);
  const [activeType, setActiveType] = useState('Admission');
  const [editingTemplate, setEditingTemplate] = useState('');
  const [gymName, setGymName] = useState(gymInfo?.gymName || 'Your Gym');

  const fetchTemplates = useCallback(async () => {
    if (userRole === 'STAFF') {
      setLoading(false);
      return;
    }
    try {
      setLoading(true);
      const [tplRes, branchRes] = await Promise.all([
        api.get('/api/whatsapp-templates', { skipOfflineQueue: true }),
        api.get('/api/branch-details', { skipOfflineQueue: true }),
      ]);

      if (branchRes.ok && branchRes.data?.gymName) {
        setGymName(branchRes.data.gymName);
      } else {
        const cachedBranch = await loadBillingCache(BILLING_CACHE_KEYS.BRANCH_DETAILS, gymId);
        if (cachedBranch?.data?.gymName) setGymName(cachedBranch.data.gymName);
      }

      if (tplRes.ok && Array.isArray(tplRes.data)) {
        setWaTemplates(tplRes.data);
        await syncWhatsappTemplatesCache(tplRes.data, gymId);
      } else {
        const cached = await loadBillingCache('whatsapp_templates', gymId);
        if (Array.isArray(cached?.data)) {
          setWaTemplates(cached.data);
        } else if (tplRes.status !== 0) {
          showToast(api.extractErrorMessage(tplRes.data, 'Failed to load templates'), 'error');
        }
      }
    } catch (_) {
      showToast('Failed to load WhatsApp templates', 'error');
    } finally {
      setLoading(false);
    }
  }, [gymId, showToast, userRole]);

  useEffect(() => {
    fetchTemplates();
  }, [fetchTemplates]);

  useEffect(() => {
    const active = waTemplates.find((t) => t.templateType === activeType);
    setEditingTemplate(active?.messageTemplate || '');
  }, [activeType, waTemplates]);

  const savedForActive = useMemo(() => {
    const active = waTemplates.find((t) => t.templateType === activeType);
    return active?.messageTemplate || '';
  }, [activeType, waTemplates]);

  const isDirty = editingTemplate !== savedForActive;

  const livePreview = useMemo(() => {
    return (editingTemplate || '')
      .replace(/{customerName}/g, 'John Doe')
      .replace(/{gymName}/g, gymName || 'Your Gym')
      .replace(/{total}/g, '3,000')
      .replace(/{paidAmount}/g, '3,000')
      .replace(/{balance}/g, '0')
      .replace(/{planType}/g, 'Strength')
      .replace(/{planPeriod}/g, 'Monthly')
      .replace(/{date}/g, new Date().toLocaleDateString())
      .replace(/{paymentMode}/g, 'CASH')
      .replace(/{branchName}/g, 'Main Branch')
      .replace(/{daysLeft}/g, '3')
      .replace(/{expiryDate}/g, new Date(Date.now() + 3 * 86400000).toLocaleDateString());
  }, [editingTemplate, gymName]);

  const handleSaveTemplate = async () => {
    if (!(await ensureOnlineOrToast(showToast))) return;

    setSaving(true);
    try {
      const res = await api.put(
        `/api/whatsapp-templates/${encodeURIComponent(activeType)}`,
        { messageTemplate: editingTemplate },
        { skipOfflineQueue: true }
      );
      if (res.ok) {
        showToast('Template saved successfully', 'success');
        await fetchTemplates();
      } else {
        showToast(api.extractErrorMessage(res.data, 'Failed to save template'), 'error');
      }
    } catch (_) {
      showToast('Failed to save template', 'error');
    } finally {
      setSaving(false);
    }
  };

  if (userRole === 'STAFF') {
    return (
      <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
        <SettingsSubHeader
          title="WhatsApp Templates"
          onBack={() => navigation.goBack()}
          testIDPrefix="settings-wa"
        />
        <AccessDenied detail="Settings are only available to managers and owners." />
      </View>
    );
  }

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <SettingsSubHeader
        title="WhatsApp Message Templates"
        subtitle="Customize greeting messages with invoice PDFs"
        onBack={() => navigation.goBack()}
        testIDPrefix="settings-wa"
      />

      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator size="large" color={colors.primary} />
        </View>
      ) : (
        <ScrollView contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
          <OfflineOnlineOnlyNotice />

          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.typeTabs}>
            {WA_TEMPLATE_TYPES.map((type) => {
              const active = activeType === type;
              return (
                <TouchableOpacity
                  key={type}
                  testID={`settings-wa-type-${type.toLowerCase().replace(/\s+/g, '-')}`}
                  onPress={() => setActiveType(type)}
                  style={[
                    styles.typePill,
                    {
                      backgroundColor: active ? colors.primary : theme.colors.card,
                      borderColor: active ? colors.primary : theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.typePillText,
                      { color: active ? '#fff' : theme.colors.textMuted },
                    ]}
                  >
                    {type}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </ScrollView>

          <View style={[styles.card, { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder }]}>
            <Input
              testID="settings-wa-template-input"
              label="Message Template"
              placeholder="Type your WhatsApp message template here..."
              multiline
              numberOfLines={6}
              value={editingTemplate}
              onChangeText={setEditingTemplate}
              inputStyle={{ minHeight: 110 }}
            />

            <Text style={[styles.subLabel, { color: theme.colors.textMuted }]}>
              AVAILABLE PLACEHOLDERS (TAP TO INSERT)
            </Text>
            <View style={styles.placeholderWrap}>
              {PLACEHOLDERS.map((ph) => (
                <TouchableOpacity
                  key={ph}
                  testID={`settings-wa-placeholder-${ph.replace(/[{}]/g, '')}`}
                  onPress={() => setEditingTemplate((prev) => (prev ? `${prev} ${ph}` : ph))}
                  style={[styles.placeholderChip, { backgroundColor: colors.primaryMuted }]}
                >
                  <Text style={[styles.placeholderText, { color: colors.primary }]}>{ph}</Text>
                </TouchableOpacity>
              ))}
            </View>
          </View>

          <View style={[styles.card, { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder }]}>
            <Text style={[styles.subLabel, { color: theme.colors.textMuted }]}>LIVE PREVIEW</Text>
            <View
              testID="settings-wa-live-preview"
              style={[
                styles.previewBubble,
                { backgroundColor: isDark ? '#005C4B' : '#DCF8C6' },
              ]}
            >
              <Text style={[styles.previewText, { color: isDark ? '#ffffff' : '#18181b' }]}>
                {livePreview || 'Preview will appear here...'}
              </Text>
            </View>
            <Text style={[styles.previewHint, { color: theme.colors.textDim }]}>
              This is how the message will appear in WhatsApp (with actual customer data).
            </Text>
          </View>

          <Button
            testID="settings-wa-save-btn"
            title={saving ? 'Saving...' : 'Save Template'}
            loading={saving}
            disabled={!isDirty}
            onPress={handleSaveTemplate}
          />
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  scrollContent: { padding: 16, paddingBottom: 32, gap: 14 },
  typeTabs: { flexDirection: 'row', marginBottom: 2 },
  typePill: {
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 10,
    borderWidth: 1,
    marginRight: 8,
  },
  typePillText: { fontSize: 13, fontWeight: '600' },
  card: {
    borderRadius: 16,
    padding: 16,
    borderWidth: 1,
  },
  subLabel: {
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.5,
    marginBottom: 8,
  },
  placeholderWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  placeholderChip: {
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 8,
  },
  placeholderText: {
    fontSize: 12,
    fontWeight: '600',
  },
  previewBubble: {
    borderRadius: 12,
    padding: 14,
    minHeight: 100,
  },
  previewText: {
    fontSize: 14,
    lineHeight: 20,
  },
  previewHint: {
    fontSize: 11,
    marginTop: 8,
  },
});
