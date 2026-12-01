import React, { useState, useEffect, useCallback, useMemo } from 'react';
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
import Modal from '../../components/Modal';
import AccessDenied from '../../components/AccessDenied';
import { colors } from '../../theme/colors';
import {
  PERIODS,
  SettingsSubHeader,
  OfflineOnlineOnlyNotice,
  ensureOnlineOrToast,
  syncMemberMatrixCache,
} from './settingsShared';

const PLAN_NAME_REGEX = /^[A-Za-z0-9\s-]+$/;

const matrixToEditable = (raw = {}) => {
  const out = {};
  for (const [plan, periodsObj] of Object.entries(raw || {})) {
    out[plan] = {};
    for (const p of PERIODS) {
      const cfg = periodsObj?.[p];
      const price = cfg && typeof cfg === 'object' ? cfg.price : cfg;
      out[plan][p] = price !== undefined && price !== null && price !== '' ? String(price) : '';
    }
  }
  return out;
};

const editableToPayload = (editable = {}) => {
  const out = {};
  for (const [plan, periodsObj] of Object.entries(editable || {})) {
    out[plan] = {};
    for (const p of PERIODS) {
      const raw = periodsObj?.[p];
      if (raw !== undefined && raw !== '') {
        out[plan][p] = parseFloat(raw) || 0;
      }
    }
  }
  return out;
};

export default function MemberPricingSettingsScreen({ navigation }) {
  const { theme } = useTheme();
  const { userRole, gymId } = useAuth();
  const { showToast } = useToast();

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [matrix, setMatrix] = useState({});
  const [initialMatrix, setInitialMatrix] = useState({});
  const [serverPlans, setServerPlans] = useState(new Set());

  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [newPlanName, setNewPlanName] = useState('');
  const [planNameError, setPlanNameError] = useState('');

  const fetchMatrix = useCallback(async () => {
    if (userRole === 'STAFF') {
      setLoading(false);
      return;
    }
    try {
      setLoading(true);
      const res = await api.get('/api/settings/pricing/member-matrix', { skipOfflineQueue: true });
      if (res.ok && res.data && typeof res.data === 'object') {
        await syncMemberMatrixCache(res.data, gymId);
        const editable = matrixToEditable(res.data);
        setMatrix(editable);
        setInitialMatrix(editable);
        setServerPlans(new Set(Object.keys(res.data)));
      } else {
        const cached = await loadBillingCache(BILLING_CACHE_KEYS.MEMBER_MATRIX, gymId);
        if (cached?.data && typeof cached.data === 'object') {
          const editable = matrixToEditable(cached.data);
          setMatrix(editable);
          setInitialMatrix(editable);
          setServerPlans(new Set(Object.keys(cached.data)));
        } else if (res.status !== 0) {
          showToast(api.extractErrorMessage(res.data, 'Failed to load pricing matrix'), 'error');
        }
      }
    } catch (_) {
      showToast('Failed to load pricing matrix', 'error');
    } finally {
      setLoading(false);
    }
  }, [gymId, showToast, userRole]);

  useEffect(() => {
    fetchMatrix();
  }, [fetchMatrix]);

  const isDirty = useMemo(
    () => JSON.stringify(matrix) !== JSON.stringify(initialMatrix),
    [matrix, initialMatrix]
  );

  const handlePriceChange = (plan, period, val) => {
    const cleaned = val.replace(/[^0-9.]/g, '');
    setMatrix((prev) => ({
      ...prev,
      [plan]: {
        ...(prev[plan] || {}),
        [period]: cleaned,
      },
    }));
  };

  const handleAddPlan = () => {
    const trimmed = newPlanName.trim();
    if (!trimmed) {
      setPlanNameError('Plan name is required');
      return;
    }
    if (trimmed.length > 50 || !PLAN_NAME_REGEX.test(trimmed)) {
      setPlanNameError('Plan name must contain only letters, numbers, spaces, and hyphens (max 50)');
      return;
    }
    if (matrix[trimmed]) {
      showToast(`Plan "${trimmed}" already exists`, 'error');
      return;
    }
    const emptyPeriods = {};
    for (const p of PERIODS) emptyPeriods[p] = '';
    setMatrix((prev) => ({ ...prev, [trimmed]: emptyPeriods }));
    setNewPlanName('');
    setPlanNameError('');
    setIsAddModalOpen(false);
    showToast(`Plan "${trimmed}" added`, 'success');
  };

  const handleDeletePlan = (plan) => {
    Alert.alert(
      'Delete Plan',
      `Delete plan "${plan}"? This will hide it from future selections.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: async () => {
            if (!serverPlans.has(plan)) {
              setMatrix((prev) => {
                const next = { ...prev };
                delete next[plan];
                return next;
              });
              showToast('Plan removed', 'success');
              return;
            }
            if (!(await ensureOnlineOrToast(showToast))) return;
            try {
              const res = await api.delete(
                `/api/settings/pricing/member-matrix/${encodeURIComponent(plan)}`,
                { skipOfflineQueue: true }
              );
              if (res.ok) {
                const fresh = await api.get('/api/settings/pricing/member-matrix', {
                  skipOfflineQueue: true,
                });
                if (fresh.ok && fresh.data) {
                  await syncMemberMatrixCache(fresh.data, gymId);
                }
                setMatrix((prev) => {
                  const next = { ...prev };
                  delete next[plan];
                  return next;
                });
                setInitialMatrix((prev) => {
                  const next = { ...prev };
                  delete next[plan];
                  return next;
                });
                setServerPlans((prev) => {
                  const next = new Set(prev);
                  next.delete(plan);
                  return next;
                });
                showToast('Plan deleted', 'success');
              } else {
                showToast(api.extractErrorMessage(res.data, 'Failed to delete plan'), 'error');
              }
            } catch (_) {
              showToast('Failed to delete plan', 'error');
            }
          },
        },
      ]
    );
  };

  const handleSave = async () => {
    if (!(await ensureOnlineOrToast(showToast))) return;

    setSaving(true);
    try {
      const payloadMatrix = editableToPayload(matrix);
      const res = await api.post(
        '/api/settings/pricing/member-matrix/bulk',
        { matrix: payloadMatrix },
        { skipOfflineQueue: true }
      );
      if (res.ok) {
        const fresh = await api.get('/api/settings/pricing/member-matrix', {
          skipOfflineQueue: true,
        });
        if (fresh.ok && fresh.data) {
          await syncMemberMatrixCache(fresh.data, gymId);
          const editable = matrixToEditable(fresh.data);
          setMatrix(editable);
          setInitialMatrix(editable);
          setServerPlans(new Set(Object.keys(fresh.data)));
        } else {
          await syncMemberMatrixCache(payloadMatrix, gymId);
          setInitialMatrix(matrix);
        }
        showToast('Member pricing saved successfully', 'success');
      } else {
        showToast(api.extractErrorMessage(res.data, 'Failed to save pricing'), 'error');
      }
    } catch (_) {
      showToast('Failed to save pricing', 'error');
    } finally {
      setSaving(false);
    }
  };

  if (userRole === 'STAFF') {
    return (
      <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
        <SettingsSubHeader
          title="Member Pricing Matrix"
          onBack={() => navigation.goBack()}
          testIDPrefix="settings-member-pricing"
        />
        <AccessDenied detail="Settings are only available to managers and owners." />
      </View>
    );
  }

  const planNames = Object.keys(matrix);

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <SettingsSubHeader
        title="Member Pricing Matrix"
        subtitle="Set prices for each plan type"
        onBack={() => navigation.goBack()}
        testIDPrefix="settings-member-pricing"
        rightAction={
          <TouchableOpacity
            testID="settings-member-pricing-add-plan-btn"
            onPress={() => {
              setNewPlanName('');
              setPlanNameError('');
              setIsAddModalOpen(true);
            }}
            style={[styles.headerAddBtn, { backgroundColor: colors.primaryMuted }]}
          >
            <Ionicons name="add" size={18} color={colors.primary} />
            <Text style={[styles.headerAddText, { color: colors.primary }]}>Add Plan</Text>
          </TouchableOpacity>
        }
      />

      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator size="large" color={colors.primary} />
        </View>
      ) : (
        <ScrollView contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
          <OfflineOnlineOnlyNotice />

          {planNames.length === 0 ? (
            <View
              style={[
                styles.emptyCard,
                { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
              ]}
            >
              <Ionicons name="pricetag-outline" size={36} color={theme.colors.textDim} />
              <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>No plans configured</Text>
              <Text style={[styles.emptySub, { color: theme.colors.textDim }]}>
                Tap "Add Plan" to create your first membership plan.
              </Text>
            </View>
          ) : (
            planNames.map((plan) => (
              <View
                key={plan}
                style={[
                  styles.planCard,
                  { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
                ]}
              >
                <View style={styles.planHeader}>
                  <Text style={[styles.planTitle, { color: theme.colors.text }]}>{plan}</Text>
                  <TouchableOpacity
                    testID={`settings-member-pricing-delete-${plan}`}
                    onPress={() => handleDeletePlan(plan)}
                    style={[styles.deleteBtn, { backgroundColor: colors.dangerBg }]}
                  >
                    <Ionicons name="trash-outline" size={16} color={colors.danger} />
                  </TouchableOpacity>
                </View>

                <View style={styles.periodGrid}>
                  {PERIODS.map((period) => (
                    <View key={period} style={styles.periodCell}>
                      <Input
                        testID={`settings-member-pricing-${plan}-${period}`}
                        label={period}
                        placeholder="₹"
                        keyboardType="decimal-pad"
                        value={matrix[plan]?.[period] ?? ''}
                        onChangeText={(val) => handlePriceChange(plan, period, val)}
                        containerStyle={{ marginBottom: 10 }}
                      />
                    </View>
                  ))}
                </View>
              </View>
            ))
          )}

          {planNames.length > 0 && (
            <Button
              testID="settings-member-pricing-save-btn"
              title={saving ? 'Saving...' : 'Save Changes'}
              loading={saving}
              disabled={!isDirty}
              onPress={handleSave}
            />
          )}
        </ScrollView>
      )}

      <Modal
        visible={isAddModalOpen}
        onClose={() => setIsAddModalOpen(false)}
        isDirty={!!newPlanName.trim()}
        title="Add New Plan"
      >
        <Input
          testID="settings-member-pricing-new-plan-input"
          label="Plan Name"
          placeholder="e.g. Gold Membership"
          value={newPlanName}
          onChangeText={(t) => {
            setPlanNameError('');
            setNewPlanName(t);
          }}
          error={planNameError}
          errorTestID="settings-member-pricing-new-plan-error"
          required
        />
        <Button
          testID="settings-member-pricing-new-plan-submit"
          title="Add Plan"
          onPress={handleAddPlan}
          disabled={!newPlanName.trim()}
        />
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  scrollContent: { padding: 16, paddingBottom: 32, gap: 14 },
  headerAddBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 10,
    gap: 4,
  },
  headerAddText: { fontSize: 13, fontWeight: '700' },
  emptyCard: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 32,
    alignItems: 'center',
    gap: 8,
  },
  emptyTitle: { fontSize: 15, fontWeight: '700', marginTop: 4 },
  emptySub: { fontSize: 13, textAlign: 'center' },
  planCard: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 16,
  },
  planHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 12,
  },
  planTitle: { fontSize: 16, fontWeight: '700' },
  deleteBtn: {
    width: 32,
    height: 32,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  periodGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
  },
  periodCell: {
    width: '48%',
  },
});
