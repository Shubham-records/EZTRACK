import React, { useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  Alert,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../../context/ThemeContext';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { api } from '../../services/api';
import { BILLING_CACHE_KEYS, loadBillingCache } from '../../services/billingCache';
import Input from '../../components/Input';
import Button from '../../components/Button';
import Badge from '../../components/Badge';
import AccessDenied from '../../components/AccessDenied';
import { colors } from '../../theme/colors';
import {
  BILLING_TYPES,
  SettingsSubHeader,
  OfflineOnlineOnlyNotice,
  ensureOnlineOrToast,
  syncTermsCache,
} from './settingsShared';

export default function TermsSettingsScreen({ navigation }) {
  const { theme } = useTheme();
  const { userRole, gymId } = useAuth();
  const { showToast } = useToast();

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [terms, setTerms] = useState([]);
  const [editingTermId, setEditingTermId] = useState(null);
  const [termForm, setTermForm] = useState({ text: '', appliesTo: [] });

  const fetchTerms = useCallback(async () => {
    if (userRole === 'STAFF') {
      setLoading(false);
      return;
    }
    try {
      setLoading(true);
      const res = await api.get('/api/terms', { skipOfflineQueue: true });
      if (res.ok && Array.isArray(res.data)) {
        setTerms(res.data);
        await syncTermsCache(res.data, gymId);
      } else {
        const cachedLists = await Promise.all(
          BILLING_TYPES.map((t) => loadBillingCache(`${BILLING_CACHE_KEYS.TERMS_PREFIX}${t}`, gymId))
        );
        const byId = new Map();
        for (const c of cachedLists) {
          if (Array.isArray(c?.data)) {
            for (const item of c.data) {
              if (item?.id) byId.set(item.id, item);
            }
          }
        }
        if (byId.size > 0) {
          setTerms(Array.from(byId.values()));
        } else if (res.status !== 0) {
          showToast(api.extractErrorMessage(res.data, 'Failed to load terms'), 'error');
        }
      }
    } catch (_) {
      showToast('Failed to load terms', 'error');
    } finally {
      setLoading(false);
    }
  }, [gymId, showToast, userRole]);

  useEffect(() => {
    fetchTerms();
  }, [fetchTerms]);

  const toggleAppliesTo = (page) => {
    setTermForm((prev) => ({
      ...prev,
      appliesTo: prev.appliesTo.includes(page)
        ? prev.appliesTo.filter((p) => p !== page)
        : [...prev.appliesTo, page],
    }));
  };

  const handleEditTerm = (term) => {
    setEditingTermId(term.id);
    setTermForm({
      text: term.text || '',
      appliesTo: Array.isArray(term.appliesTo) ? [...term.appliesTo] : [],
    });
  };

  const handleCancelEdit = () => {
    setEditingTermId(null);
    setTermForm({ text: '', appliesTo: [] });
  };

  const handleSaveTerm = async () => {
    if (!termForm.text.trim() || termForm.appliesTo.length === 0) {
      showToast('Text and at least one billing page are required', 'error');
      return;
    }
    if (!(await ensureOnlineOrToast(showToast))) return;

    setSaving(true);
    try {
      const payload = {
        text: termForm.text,
        appliesTo: termForm.appliesTo,
        isActive: true,
        sortOrder: 0,
      };
      const res = editingTermId
        ? await api.put(`/api/terms/${editingTermId}`, payload, { skipOfflineQueue: true })
        : await api.post('/api/terms', payload, { skipOfflineQueue: true });

      if (res.ok) {
        const wasEditing = Boolean(editingTermId);
        handleCancelEdit();
        await fetchTerms();
        showToast(wasEditing ? 'Term updated' : 'Term added', 'success');
      } else {
        showToast(api.extractErrorMessage(res.data, 'Failed to save term'), 'error');
      }
    } catch (_) {
      showToast('Failed to save term', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteTerm = (term) => {
    Alert.alert('Delete Term', 'Are you sure you want to delete this term?', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: async () => {
          if (!(await ensureOnlineOrToast(showToast))) return;
          try {
            const res = await api.delete(`/api/terms/${term.id}`, { skipOfflineQueue: true });
            if (res.ok) {
              if (editingTermId === term.id) handleCancelEdit();
              await fetchTerms();
              showToast('Term deleted', 'success');
            } else {
              showToast(api.extractErrorMessage(res.data, 'Failed to delete term'), 'error');
            }
          } catch (_) {
            showToast('Failed to delete term', 'error');
          }
        },
      },
    ]);
  };

  if (userRole === 'STAFF') {
    return (
      <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
        <SettingsSubHeader
          title="Terms & Conditions"
          onBack={() => navigation.goBack()}
          testIDPrefix="settings-terms"
        />
        <AccessDenied detail="Settings are only available to managers and owners." />
      </View>
    );
  }

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <SettingsSubHeader
        title="Terms & Conditions"
        subtitle="Manage billing & invoice terms"
        onBack={() => navigation.goBack()}
        testIDPrefix="settings-terms"
      />

      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator size="large" color={colors.primary} />
        </View>
      ) : (
        <ScrollView contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
          <OfflineOnlineOnlyNotice />

          <View style={[styles.card, { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder }]}>
            <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>
              {editingTermId ? 'Edit Term' : 'Add New Term'}
            </Text>

            <Input
              testID="settings-terms-text-input"
              label="Term Text"
              placeholder="Enter term conditions here..."
              multiline
              numberOfLines={3}
              value={termForm.text}
              onChangeText={(t) => setTermForm((p) => ({ ...p, text: t }))}
              required
            />

            <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>
              Applies To <Text style={{ color: colors.danger }}>*</Text>
            </Text>
            <View style={styles.chipsWrap}>
              {BILLING_TYPES.map((page) => {
                const selected = termForm.appliesTo.includes(page);
                return (
                  <TouchableOpacity
                    key={page}
                    testID={`settings-terms-applies-${page.toLowerCase()}`}
                    onPress={() => toggleAppliesTo(page)}
                    style={[
                      styles.chip,
                      {
                        backgroundColor: selected ? colors.primaryMuted : theme.colors.surfaceElevated,
                        borderColor: selected ? colors.primary : theme.colors.border,
                      },
                    ]}
                  >
                    <Ionicons
                      name={selected ? 'checkbox' : 'square-outline'}
                      size={16}
                      color={selected ? colors.primary : theme.colors.textMuted}
                    />
                    <Text
                      style={[
                        styles.chipText,
                        { color: selected ? colors.primary : theme.colors.text },
                      ]}
                    >
                      {page}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            <View style={styles.formActions}>
              {editingTermId ? (
                <Button
                  testID="settings-terms-cancel-btn"
                  title="Cancel"
                  variant="outline"
                  onPress={handleCancelEdit}
                  style={{ flex: 1, marginRight: 8 }}
                />
              ) : null}
              <Button
                testID="settings-terms-save-btn"
                title={editingTermId ? 'Update Term' : 'Add Term'}
                loading={saving}
                disabled={!termForm.text.trim() || termForm.appliesTo.length === 0}
                onPress={handleSaveTerm}
                style={{ flex: 1 }}
              />
            </View>
          </View>

          {terms.length === 0 ? (
            <View
              style={[
                styles.emptyCard,
                { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
              ]}
            >
              <Text style={[styles.emptyText, { color: theme.colors.textDim }]}>
                No terms configured yet.
              </Text>
            </View>
          ) : (
            terms.map((term, idx) => (
              <View
                key={term.id}
                testID={`settings-terms-card-${term.id}`}
                style={[
                  styles.termCard,
                  { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
                ]}
              >
                <View style={styles.termTopRow}>
                  <View style={styles.termBadges}>
                    <View style={[styles.indexBadge, { backgroundColor: theme.colors.surfaceElevated }]}>
                      <Text style={[styles.indexText, { color: theme.colors.textMuted }]}>#{idx + 1}</Text>
                    </View>
                    {(term.appliesTo || []).map((page) => (
                      <Badge key={page} label={page} type="primary" size="sm" />
                    ))}
                  </View>
                  <View style={styles.termActions}>
                    <TouchableOpacity
                      testID={`settings-terms-edit-${term.id}`}
                      onPress={() => handleEditTerm(term)}
                      style={[styles.iconBtn, { backgroundColor: theme.colors.surfaceElevated }]}
                    >
                      <Ionicons name="create-outline" size={16} color={colors.primary} />
                    </TouchableOpacity>
                    <TouchableOpacity
                      testID={`settings-terms-delete-${term.id}`}
                      onPress={() => handleDeleteTerm(term)}
                      style={[styles.iconBtn, { backgroundColor: colors.dangerBg }]}
                    >
                      <Ionicons name="trash-outline" size={16} color={colors.danger} />
                    </TouchableOpacity>
                  </View>
                </View>
                <Text style={[styles.termText, { color: theme.colors.text }]}>{term.text}</Text>
              </View>
            ))
          )}
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  scrollContent: { padding: 16, paddingBottom: 32, gap: 14 },
  card: {
    borderRadius: 16,
    padding: 16,
    borderWidth: 1,
  },
  sectionTitle: { fontSize: 15, fontWeight: '700', marginBottom: 12 },
  fieldLabel: { fontSize: 13, fontWeight: '600', marginBottom: 8 },
  chipsWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 16 },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: 1,
  },
  chipText: { fontSize: 12, fontWeight: '600' },
  formActions: { flexDirection: 'row' },
  emptyCard: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 24,
    alignItems: 'center',
  },
  emptyText: { fontSize: 13 },
  termCard: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 14,
  },
  termTopRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    marginBottom: 8,
    gap: 8,
  },
  termBadges: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, flex: 1 },
  indexBadge: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: 6 },
  indexText: { fontSize: 11, fontWeight: '700' },
  termActions: { flexDirection: 'row', gap: 6 },
  iconBtn: {
    width: 30,
    height: 30,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  termText: { fontSize: 13, lineHeight: 19 },
});
