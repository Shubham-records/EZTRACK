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
  SettingsLoadError,
  toFieldBool,
  SettingsSubHeader,
  OfflineOnlineOnlyNotice,
  SettingSwitchRow,
  ensureOnlineOrToast,
  syncPtMatrixCache,
  syncSettingsCache,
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

export default function PtPricingSettingsScreen({ navigation }) {
  const { theme } = useTheme();
  const { userRole, gymId } = useAuth();
  const { showToast } = useToast();

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [retrying, setRetrying] = useState(false);

  const [enablePT, setEnablePT] = useState(null);
  const [initialEnablePT, setInitialEnablePT] = useState(null);

  const [matrix, setMatrix] = useState({});
  const [initialMatrix, setInitialMatrix] = useState({});
  const [serverPlans, setServerPlans] = useState(new Set());

  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [newPlanName, setNewPlanName] = useState('');
  const [planNameError, setPlanNameError] = useState('');

  const applySettings = useCallback(
    async (settingsRes) => {
      let data = null;
      if (settingsRes.ok && settingsRes.data) {
        await syncSettingsCache(settingsRes.data, gymId);
        data = settingsRes.data;
      } else {
        const cached = await loadBillingCache(BILLING_CACHE_KEYS.GYM_SETTINGS, gymId);
        data = cached?.data || null;
      }
      if (!data) return;
      const val = toFieldBool(data.enablePersonalTraining);
      setEnablePT(val);
      setInitialEnablePT(val);
    },
    [gymId]
  );

  const fetchData = useCallback(async () => {
    if (userRole === 'STAFF') {
      setLoading(false);
      return;
    }
    try {
      setLoading(true);
      const [settingsRes, ptRes] = await Promise.all([
        api.get('/api/settings', { skipOfflineQueue: true }),
        api.get('/api/settings/pricing/pt-matrix', { skipOfflineQueue: true }),
      ]);

      await applySettings(settingsRes);

      if (ptRes.ok && ptRes.data && typeof ptRes.data === 'object') {
        await syncPtMatrixCache(ptRes.data, gymId);
        const editable = matrixToEditable(ptRes.data);
        setMatrix(editable);
        setInitialMatrix(editable);
        setServerPlans(new Set(Object.keys(ptRes.data)));
      } else {
        const cachedPt = await loadBillingCache(BILLING_CACHE_KEYS.PT_MATRIX, gymId);
        if (cachedPt?.data && typeof cachedPt.data === 'object') {
          const editable = matrixToEditable(cachedPt.data);
          setMatrix(editable);
          setInitialMatrix(editable);
          setServerPlans(new Set(Object.keys(cachedPt.data)));
        } else if (ptRes.status !== 0) {
          showToast(api.extractErrorMessage(ptRes.data, 'Failed to load PT pricing matrix'), 'error');
        }
      }
    } catch (_) {
      showToast('Failed to load PT pricing', 'error');
    } finally {
      setLoading(false);
    }
  }, [applySettings, gymId, showToast, userRole]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  // Try again keeps unsaved matrix edits. Without edits, it loads the matrix too.
  const handleRetry = useCallback(async () => {
    if (JSON.stringify(matrix) === JSON.stringify(initialMatrix)) {
      await fetchData();
      return;
    }
    setRetrying(true);
    try {
      await applySettings(await api.get('/api/settings', { skipOfflineQueue: true }));
    } catch (_) {
      showToast('Failed to load settings', 'error');
    } finally {
      setRetrying(false);
    }
  }, [applySettings, fetchData, initialMatrix, matrix, showToast]);

  const isDirty = useMemo(
    () => enablePT !== initialEnablePT || JSON.stringify(matrix) !== JSON.stringify(initialMatrix),
    [enablePT, initialEnablePT, matrix, initialMatrix]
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
      showToast(`PT Plan "${trimmed}" already exists`, 'error');
      return;
    }
    const emptyPeriods = {};
    for (const p of PERIODS) emptyPeriods[p] = '';
    setMatrix((prev) => ({ ...prev, [trimmed]: emptyPeriods }));
    setNewPlanName('');
    setPlanNameError('');
    setIsAddModalOpen(false);
    showToast(`PT Plan "${trimmed}" added`, 'success');
  };

  const handleDeletePlan = (plan) => {
    Alert.alert('Delete PT Plan', `Delete PT plan "${plan}"?`, [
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
            showToast('PT plan removed', 'success');
            return;
          }
          if (!(await ensureOnlineOrToast(showToast))) return;
          try {
            const res = await api.delete(
              `/api/settings/pricing/pt-matrix/${encodeURIComponent(plan)}`,
              { skipOfflineQueue: true }
            );
            if (res.ok) {
              const fresh = await api.get('/api/settings/pricing/pt-matrix', {
                skipOfflineQueue: true,
              });
              if (fresh.ok && fresh.data) {
                await syncPtMatrixCache(fresh.data, gymId);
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
              showToast('PT plan deleted', 'success');
            } else {
              showToast(api.extractErrorMessage(res.data, 'Failed to delete PT plan'), 'error');
            }
          } catch (_) {
            showToast('Failed to delete PT plan', 'error');
          }
        },
      },
    ]);
  };

  const handleSave = async () => {
    if (!(await ensureOnlineOrToast(showToast))) return;

    setSaving(true);
    let ok = true;
    try {
      if (enablePT !== initialEnablePT) {
        const res = await api.put(
          '/api/settings',
          { enablePersonalTraining: enablePT },
          { skipOfflineQueue: true }
        );
        if (res.ok && res.data) {
          await syncSettingsCache(res.data, gymId);
          const saved = toFieldBool(res.data.enablePersonalTraining);
          setEnablePT(saved);
          setInitialEnablePT(saved);
        } else {
          ok = false;
          showToast(api.extractErrorMessage(res.data, 'Failed to save PT setting'), 'error');
        }
      }

      if (JSON.stringify(matrix) !== JSON.stringify(initialMatrix)) {
        const payloadMatrix = editableToPayload(matrix);
        const res = await api.post(
          '/api/settings/pricing/pt-matrix/bulk',
          { matrix: payloadMatrix },
          { skipOfflineQueue: true }
        );
        if (res.ok) {
          const fresh = await api.get('/api/settings/pricing/pt-matrix', {
            skipOfflineQueue: true,
          });
          if (fresh.ok && fresh.data) {
            await syncPtMatrixCache(fresh.data, gymId);
            const editable = matrixToEditable(fresh.data);
            setMatrix(editable);
            setInitialMatrix(editable);
            setServerPlans(new Set(Object.keys(fresh.data)));
          } else {
            await syncPtMatrixCache(payloadMatrix, gymId);
            setInitialMatrix(matrix);
          }
        } else {
          ok = false;
          showToast(api.extractErrorMessage(res.data, 'Failed to save PT pricing'), 'error');
        }
      }

      if (ok) {
        showToast('PT pricing saved successfully', 'success');
      }
    } catch (_) {
      showToast('Failed to save PT pricing', 'error');
    } finally {
      setSaving(false);
    }
  };

  if (userRole === 'STAFF') {
    return (
      <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
        <SettingsSubHeader
          title="PT Pricing Matrix"
          onBack={() => navigation.goBack()}
          testIDPrefix="settings-pt-pricing"
        />
        <AccessDenied detail="Settings are only available to managers and owners." />
      </View>
    );
  }

  const planNames = Object.keys(matrix);

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <SettingsSubHeader
        title="PT Pricing Matrix"
        subtitle="Personal training plans & rates"
        onBack={() => navigation.goBack()}
        testIDPrefix="settings-pt-pricing"
        rightAction={
          <TouchableOpacity
            testID="settings-pt-pricing-add-plan-btn"
            onPress={() => {
              setNewPlanName('');
              setPlanNameError('');
              setIsAddModalOpen(true);
            }}
            style={[styles.headerAddBtn, { backgroundColor: colors.primaryMuted }]}
          >
            <Ionicons name="add" size={18} color={colors.primary} />
            <Text style={[styles.headerAddText, { color: colors.primary }]}>Add PT Plan</Text>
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

          {enablePT === null && <SettingsLoadError onRetry={handleRetry} retrying={retrying} />}

          <SettingSwitchRow
            testID="settings-pt-enable-switch"
            label="Enable Personal Training"
            description="When enabled, billing forms will show an option to add personal training"
            value={enablePT}
            onValueChange={setEnablePT}
            disabled={enablePT === null}
          />

          {planNames.length === 0 ? (
            <View
              style={[
                styles.emptyCard,
                { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
              ]}
            >
              <Ionicons name="barbell-outline" size={36} color={theme.colors.textDim} />
              <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>No PT plans configured</Text>
              <Text style={[styles.emptySub, { color: theme.colors.textDim }]}>
                Tap "Add PT Plan" to start (e.g., 1-on-1, Group, Batch).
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
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                    <Ionicons name="barbell-outline" size={18} color={colors.primary} />
                    <Text style={[styles.planTitle, { color: theme.colors.text }]}>{plan}</Text>
                  </View>
                  <TouchableOpacity
                    testID={`settings-pt-pricing-delete-${plan}`}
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
                        testID={`settings-pt-pricing-${plan}-${period}`}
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

          <Button
            testID="settings-pt-pricing-save-btn"
            title={saving ? 'Saving...' : 'Save Changes'}
            loading={saving}
            disabled={!isDirty || enablePT === null}
            onPress={handleSave}
          />
        </ScrollView>
      )}

      <Modal
        visible={isAddModalOpen}
        onClose={() => setIsAddModalOpen(false)}
        isDirty={!!newPlanName.trim()}
        title="Add New PT Plan"
      >
        <Input
          testID="settings-pt-pricing-new-plan-input"
          label="Plan Name"
          placeholder="e.g. 1-on-1 Training"
          value={newPlanName}
          onChangeText={(t) => {
            setPlanNameError('');
            setNewPlanName(t);
          }}
          error={planNameError}
          errorTestID="settings-pt-pricing-new-plan-error"
          required
        />
        <Button
          testID="settings-pt-pricing-new-plan-submit"
          title="Add PT Plan"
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
