import React, { useState, useMemo, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  FlatList,
  TouchableOpacity,
  RefreshControl,
  Alert,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../../context/ThemeContext';
import { useSync } from '../../context/SyncContext';
import { useToast } from '../../context/ToastContext';
import { OUTBOX_STATUS, isOutcomeUnknown, isUploadEntityType } from '../../services/outbox';
import { getBackgroundSyncStatus } from '../../services/backgroundSync';
import Header from '../../components/Header';
import Badge from '../../components/Badge';
import Button from '../../components/Button';
import Input from '../../components/Input';
import Modal from '../../components/Modal';
import MobileDrawer from '../../components/MobileDrawer';
import { colors } from '../../theme/colors';

const STATUS_META = {
  [OUTBOX_STATUS.PENDING]: { label: 'Pending', type: 'warning' },
  [OUTBOX_STATUS.SYNCING]: { label: 'Syncing', type: 'info' },
  [OUTBOX_STATUS.DONE]: { label: 'Synced', type: 'success' },
  [OUTBOX_STATUS.FAILED]: { label: 'Failed', type: 'danger' },
  [OUTBOX_STATUS.CONFLICT]: { label: 'Conflict', type: 'danger' },
  [OUTBOX_STATUS.NEEDS_REVIEW]: { label: 'Needs Review', type: 'warning' },
};

const ENTITY_LABELS = {
  member: 'Add Member',
  expense: 'Add Expense',
  supplement_stock: 'Supplement Stock',
  supplement_invoice: 'Supplement Invoice',
  write: 'Write',
};

const STATUS_PRIORITY = {
  [OUTBOX_STATUS.NEEDS_REVIEW]: 0,
  [OUTBOX_STATUS.CONFLICT]: 1,
  [OUTBOX_STATUS.FAILED]: 2,
  [OUTBOX_STATUS.SYNCING]: 3,
  [OUTBOX_STATUS.PENDING]: 4,
  [OUTBOX_STATUS.DONE]: 5,
};

const formatTimestamp = (iso) => {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString('en-IN', {
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return String(iso);
  }
};

export default function SyncStatusScreen({ navigation }) {
  const { theme } = useTheme();
  const {
    isOnline,
    isSyncing,
    items,
    counts,
    pendingCount,
    failedCount,
    flush,
    retry,
    updateAndRetry,
    discard,
    clearCompleted,
    refreshOutbox,
  } = useSync();
  const { showToast } = useToast();

  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [filter, setFilter] = useState('ALL'); // 'ALL' | 'ISSUES' | 'PENDING' | 'DONE'
  const [editingItem, setEditingItem] = useState(null);
  const [editFields, setEditFields] = useState({});
  const [savingEdit, setSavingEdit] = useState(false);
  const [bgSyncLabel, setBgSyncLabel] = useState('Background sync: checking...');

  const refreshBgSyncStatus = useCallback(async () => {
    const status = await getBackgroundSyncStatus();
    setBgSyncLabel(status.label);
  }, []);

  useEffect(() => {
    let active = true;
    getBackgroundSyncStatus().then((status) => {
      if (active) setBgSyncLabel(status.label);
    });
    return () => {
      active = false;
    };
  }, []);

  const groupStats = useMemo(() => {
    const map = {};
    for (const item of items) {
      if (!item.group_id) continue;
      if (!map[item.group_id]) {
        map[item.group_id] = { hasSyncing: false, hasDone: false };
      }
      if (item.status === OUTBOX_STATUS.SYNCING) {
        map[item.group_id].hasSyncing = true;
      }
      if (item.status === OUTBOX_STATUS.DONE) {
        map[item.group_id].hasDone = true;
      }
    }
    return map;
  }, [items]);

  const sortedItems = useMemo(() => {
    const list = [...items].filter((item) => {
      if (filter === 'ISSUES') {
        return (
          item.status === OUTBOX_STATUS.FAILED ||
          item.status === OUTBOX_STATUS.CONFLICT ||
          item.status === OUTBOX_STATUS.NEEDS_REVIEW
        );
      }
      if (filter === 'PENDING') {
        return item.status === OUTBOX_STATUS.PENDING || item.status === OUTBOX_STATUS.SYNCING;
      }
      if (filter === 'DONE') {
        return item.status === OUTBOX_STATUS.DONE;
      }
      return true;
    });
    return list.sort((a, b) => {
      const pa = STATUS_PRIORITY[a.status] ?? 9;
      const pb = STATUS_PRIORITY[b.status] ?? 9;
      if (pa !== pb) return pa - pb;
      return String(b.created_at || '').localeCompare(String(a.created_at || ''));
    });
  }, [items, filter]);

  const onRefresh = async () => {
    setRefreshing(true);
    try {
      await Promise.all([refreshOutbox(), refreshBgSyncStatus()]);
      if (isOnline && pendingCount > 0) {
        await flush({ ignoreBackoff: true });
      }
    } finally {
      setRefreshing(false);
    }
  };

  const handleSyncNow = async () => {
    if (!isOnline) {
      showToast('You are offline. Sync will run automatically when connected.', 'warning');
      return;
    }
    await flush({ ignoreBackoff: true });
  };

  const executeRetry = async (item) => {
    const ok = await retry(item.id, {
      newKey: item.status === OUTBOX_STATUS.NEEDS_REVIEW,
    });
    if (ok) {
      showToast(
        isOnline ? 'Retrying sync...' : 'Queued for retry when online',
        'info'
      );
    }
  };

  const handleRetry = (item) => {
    if (item.status === OUTBOX_STATUS.NEEDS_REVIEW) {
      Alert.alert(
        'Retry With New Key?',
        'The server outcome for this request is unknown. Retrying with a new key may create a duplicate. Please check whether the record already exists before retrying.',
        [
          { text: 'Cancel', style: 'cancel' },
          {
            text: 'Retry Anyway',
            style: 'destructive',
            onPress: () => {
              executeRetry(item);
            },
          },
        ]
      );
      return;
    }
    executeRetry(item);
  };

  const handleDiscard = async (item) => {
    const groupInfo = item.group_id ? groupStats[item.group_id] : null;
    if (item.status === OUTBOX_STATUS.SYNCING || groupInfo?.hasSyncing) {
      return;
    }
    if (
      item.group_id &&
      item.status !== OUTBOX_STATUS.DONE &&
      !isUploadEntityType(item.entity_type) &&
      groupInfo?.hasDone
    ) {
      Alert.alert(
        'Cannot Discard Step',
        'Stock for this sale has already synced. Please fix or retry this invoice instead of discarding.'
      );
      return;
    }
    const result = await discard(item.id);
    if (result?.ok) {
      showToast('Removed from sync queue', 'info');
    } else if (result?.reason === 'partial_group_done') {
      Alert.alert(
        'Cannot Discard Step',
        result.message ||
          'Stock for this sale has already synced. Please fix or retry this invoice instead of discarding.'
      );
    } else if (result?.reason === 'syncing') {
      showToast(result.message || 'Cannot discard while syncing', 'warning');
    }
  };

  const showEditModal = (item) => {
    const body = item.parsedBody || {};
    if (item.entity_type === 'member') {
      setEditFields({
        mode: 'member',
        Name: String(body.Name ?? ''),
        Mobile: String(body.Mobile ?? ''),
        LastPaymentAmount: String(body.LastPaymentAmount ?? ''),
        Remark: String(body.Remark ?? ''),
      });
    } else if (item.entity_type === 'expense') {
      setEditFields({
        mode: 'expense',
        amount: String(body.amount ?? ''),
        description: String(body.description ?? ''),
        notes: String(body.notes ?? ''),
      });
    } else if (item.entity_type === 'supplement_stock') {
      const qty = Math.abs(Number(body.adjustment || 1));
      setEditFields({
        mode: 'supplement_stock',
        quantity: String(qty),
      });
    } else if (item.entity_type === 'supplement_invoice') {
      setEditFields({
        mode: 'supplement_invoice',
        customerName: String(body.customerName ?? ''),
        customerPhone: String(body.customerPhone ?? ''),
      });
    } else {
      setEditFields({
        mode: 'json',
        jsonText: JSON.stringify(body, null, 2),
      });
    }
    setEditingItem(item);
  };

  const openEditModal = (item) => {
    if (isOutcomeUnknown(item)) {
      Alert.alert(
        'Outcome Unknown',
        'Editing and retrying this item sends a new key and may create a duplicate if the original request already succeeded. Please check whether the record already exists first.',
        [
          { text: 'Cancel', style: 'cancel' },
          {
            text: 'Edit Anyway',
            onPress: () => showEditModal(item),
          },
        ]
      );
      return;
    }
    showEditModal(item);
  };

  const handleSaveEditAndRetry = async () => {
    if (!editingItem) return;
    const orig = editingItem.parsedBody || {};
    let nextBody = { ...orig };

    if (editFields.mode === 'member') {
      if (!editFields.Name?.trim()) {
        showToast('Member name is required', 'error');
        return;
      }
      if (!editFields.Mobile?.trim() || editFields.Mobile.trim().length < 10) {
        showToast('Valid 10-digit mobile number is required', 'error');
        return;
      }
      nextBody = {
        ...orig,
        Name: editFields.Name.trim(),
        Mobile: editFields.Mobile.trim(),
        LastPaymentAmount: parseFloat(editFields.LastPaymentAmount) || 0,
        Remark: editFields.Remark?.trim() || null,
      };
    } else if (editFields.mode === 'expense') {
      const amt = parseFloat(editFields.amount);
      if (Number.isNaN(amt) || amt <= 0) {
        showToast('Enter a valid positive amount', 'error');
        return;
      }
      if (!editFields.description?.trim()) {
        showToast('Description is required', 'error');
        return;
      }
      nextBody = {
        ...orig,
        amount: amt,
        description: editFields.description.trim(),
        notes: editFields.notes?.trim() || undefined,
      };
    } else if (editFields.mode === 'supplement_stock') {
      const qty = parseInt(editFields.quantity, 10);
      if (Number.isNaN(qty) || qty <= 0) {
        showToast('Enter a valid positive quantity', 'error');
        return;
      }
      nextBody = {
        ...orig,
        adjustment: -qty,
      };
    } else if (editFields.mode === 'supplement_invoice') {
      if (!editFields.customerName?.trim()) {
        showToast('Customer name is required', 'error');
        return;
      }
      nextBody = {
        ...orig,
        customerName: editFields.customerName.trim(),
        customerPhone: editFields.customerPhone?.trim() || null,
      };
    } else {
      try {
        nextBody = JSON.parse(editFields.jsonText || '{}');
      } catch {
        showToast('Invalid JSON payload', 'error');
        return;
      }
    }

    setSavingEdit(true);
    try {
      await updateAndRetry(editingItem.id, nextBody);
      setEditingItem(null);
      showToast(
        isOnline ? 'Updated and retrying sync...' : 'Updated and queued for sync',
        'info'
      );
    } finally {
      setSavingEdit(false);
    }
  };

  const renderItem = ({ item }) => {
    const meta = STATUS_META[item.status] || { label: item.status, type: 'info' };
    const isDone = item.status === OUTBOX_STATUS.DONE;
    const isSyncingItem = item.status === OUTBOX_STATUS.SYNCING;
    const groupInfo = item.group_id ? groupStats[item.group_id] : null;
    const isDiscardDisabled = isSyncingItem || Boolean(groupInfo?.hasSyncing);
    const canRetry = !isDone && !isSyncingItem;
    const canEdit =
      item.status === OUTBOX_STATUS.FAILED ||
      item.status === OUTBOX_STATUS.CONFLICT;

    return (
      <View
        testID={`sync-item-${item.id}`}
        style={[
          styles.card,
          {
            backgroundColor: theme.colors.card,
            borderColor:
              item.status === OUTBOX_STATUS.FAILED || item.status === OUTBOX_STATUS.CONFLICT
                ? 'rgba(239, 68, 68, 0.35)'
                : item.status === OUTBOX_STATUS.NEEDS_REVIEW
                ? 'rgba(245, 158, 11, 0.45)'
                : theme.colors.cardBorder,
          },
        ]}
      >
        <View style={styles.cardTop}>
          <View style={styles.titleCol}>
            <Text style={[styles.itemLabel, { color: theme.colors.text }]} numberOfLines={2}>
              {item.label || `${item.method} ${item.path}`}
            </Text>
            <View style={styles.metaRow}>
              <Text style={[styles.entityTag, { color: colors.primary }]}>
                {ENTITY_LABELS[item.entity_type] || item.entity_type || 'Write'}
              </Text>
              {item.group_id ? (
                <Text style={[styles.metaDot, { color: theme.colors.textDim }]}>
                  • Step {Number(item.seq || 0) + 1}
                </Text>
              ) : null}
              <Text style={[styles.metaDot, { color: theme.colors.textDim }]}>
                • {formatTimestamp(item.created_at)}
              </Text>
            </View>
          </View>
          <Badge label={meta.label} type={meta.type} size="sm" />
        </View>

        {item.attempts > 0 && !isDone && (
          <Text style={[styles.attemptsText, { color: theme.colors.textMuted }]}>
            Attempts: {item.attempts}
          </Text>
        )}

        {item.status === OUTBOX_STATUS.NEEDS_REVIEW && (
          <View style={[styles.warningBox, { backgroundColor: colors.warningBg }]}>
            <Ionicons name="help-circle-outline" size={16} color={colors.warning} style={{ marginRight: 6 }} />
            <Text style={[styles.warningText, { color: colors.warning }]}>
              Server outcome unknown. Verify whether this was already saved before retrying with a new key.
            </Text>
          </View>
        )}

        {item.last_error ? (
          <View style={[styles.errorBox, { backgroundColor: colors.dangerBg }]}>
            <Ionicons name="alert-circle-outline" size={15} color={colors.danger} style={{ marginRight: 6, marginTop: 1 }} />
            <Text style={[styles.errorText, { color: colors.danger }]}>
              {item.last_error}
            </Text>
          </View>
        ) : null}

        {!isDone && (
          <View style={styles.actionsRow}>
            {canRetry && (
              <TouchableOpacity
                testID={`sync-retry-${item.id}`}
                onPress={() => handleRetry(item)}
                style={[styles.actionBtn, { backgroundColor: colors.primaryMuted, borderColor: 'rgba(22, 163, 74, 0.35)' }]}
                activeOpacity={0.8}
              >
                <Ionicons name="refresh-outline" size={14} color={colors.primary} style={{ marginRight: 4 }} />
                <Text style={[styles.actionText, { color: colors.primary }]}>
                  {item.status === OUTBOX_STATUS.NEEDS_REVIEW ? 'Retry (New Key)' : 'Retry'}
                </Text>
              </TouchableOpacity>
            )}

            {canEdit && (
              <TouchableOpacity
                testID={`sync-edit-${item.id}`}
                onPress={() => openEditModal(item)}
                style={[styles.actionBtn, { backgroundColor: theme.colors.surfaceElevated, borderColor: theme.colors.border }]}
                activeOpacity={0.8}
              >
                <Ionicons name="create-outline" size={14} color={theme.colors.text} style={{ marginRight: 4 }} />
                <Text style={[styles.actionText, { color: theme.colors.text }]}>Edit</Text>
              </TouchableOpacity>
            )}

            <TouchableOpacity
              testID={`sync-discard-${item.id}`}
              onPress={() => handleDiscard(item)}
              disabled={isDiscardDisabled}
              style={[
                styles.actionBtn,
                {
                  backgroundColor: colors.dangerBg,
                  borderColor: 'rgba(239, 68, 68, 0.3)',
                  opacity: isDiscardDisabled ? 0.45 : 1,
                },
              ]}
              activeOpacity={0.8}
            >
              <Ionicons name="trash-outline" size={14} color={colors.danger} style={{ marginRight: 4 }} />
              <Text style={[styles.actionText, { color: colors.danger }]}>Discard</Text>
            </TouchableOpacity>
          </View>
        )}
      </View>
    );
  };

  return (
    <View
      testID="sync-status-screen"
      style={[styles.container, { backgroundColor: theme.colors.background }]}
    >
      <Header
        title="Sync Queue"
        onOpenDrawer={() => setIsDrawerOpen(true)}
        rightAction={
          <TouchableOpacity
            onPress={handleSyncNow}
            disabled={!isOnline || isSyncing}
            style={[
              styles.syncNowIconBtn,
              { opacity: !isOnline || isSyncing ? 0.5 : 1 },
            ]}
            accessibilityLabel="Sync Now"
            testID="sync-now-icon-btn"
          >
            <Ionicons
              name="sync"
              size={18}
              color={colors.white}
            />
          </TouchableOpacity>
        }
      />

      <MobileDrawer
        isOpen={isDrawerOpen}
        onClose={() => setIsDrawerOpen(false)}
        navigation={navigation}
        currentRoute="SyncStatus"
      />

      {/* Summary Bar */}
      <View style={[styles.summaryCard, { backgroundColor: theme.colors.surface, borderBottomColor: theme.colors.border }]}>
        <View style={styles.summaryRow}>
          <View style={styles.connectionPill}>
            <View
              style={[
                styles.dot,
                { backgroundColor: isOnline ? colors.success : colors.warning },
              ]}
            />
            <Text style={[styles.connectionText, { color: theme.colors.text }]}>
              {isSyncing ? 'Syncing...' : isOnline ? 'Online' : 'Offline'}
            </Text>
          </View>

          <View style={styles.summaryCounts}>
            <Text style={[styles.summaryStat, { color: colors.warning }]}>
              {pendingCount} pending
            </Text>
            <Text style={[styles.summaryStat, { color: colors.danger }]}>
              {failedCount} issues
            </Text>
            <Text style={[styles.summaryStat, { color: colors.success }]}>
              {counts.done} synced
            </Text>
          </View>
        </View>

        <View style={styles.bgSyncRow}>
          <Ionicons
            name="time-outline"
            size={13}
            color={theme.colors.textDim}
            style={{ marginRight: 5 }}
          />
          <Text
            testID="background-sync-status"
            style={[styles.bgSyncText, { color: theme.colors.textDim }]}
          >
            {bgSyncLabel}
          </Text>
        </View>

        <View style={styles.summaryActions}>
          <Button
            title={isSyncing ? 'Syncing...' : 'Sync Now'}
            size="sm"
            loading={isSyncing}
            disabled={!isOnline || pendingCount === 0}
            testID="sync-now-btn"
            onPress={handleSyncNow}
            style={{ flex: 1, marginRight: counts.done > 0 ? 8 : 0 }}
          />
          {counts.done > 0 && (
            <Button
              title="Clear Synced"
              size="sm"
              variant="outline"
              onPress={clearCompleted}
              style={{ flex: 1 }}
            />
          )}
        </View>

        {/* Filter Pills */}
        <View style={styles.filterRow}>
          {[
            { key: 'ALL', label: `All (${items.length})` },
            { key: 'ISSUES', label: `Issues (${failedCount})` },
            { key: 'PENDING', label: `Pending (${pendingCount})` },
            { key: 'DONE', label: `Synced (${counts.done})` },
          ].map((pill) => {
            const active = filter === pill.key;
            return (
              <TouchableOpacity
                key={pill.key}
                onPress={() => setFilter(pill.key)}
                style={[
                  styles.filterPill,
                  {
                    backgroundColor: active ? colors.primary : theme.colors.surfaceElevated,
                    borderColor: active ? colors.primary : theme.colors.border,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.filterPillText,
                    { color: active ? colors.white : theme.colors.textMuted },
                  ]}
                >
                  {pill.label}
                </Text>
              </TouchableOpacity>
            );
          })}
        </View>
      </View>

      <FlatList
        data={sortedItems}
        keyExtractor={(item) => item.id}
        renderItem={renderItem}
        contentContainerStyle={styles.listContent}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            tintColor={colors.primary}
            colors={[colors.primary]}
          />
        }
        ListEmptyComponent={
          <View style={styles.emptyContainer}>
            <Ionicons name="checkmark-done-circle-outline" size={52} color={colors.success} />
            <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>
              All caught up
            </Text>
            <Text style={[styles.emptySubtitle, { color: theme.colors.textDim }]}>
              Offline changes waiting to sync or needing attention will appear here.
            </Text>
          </View>
        }
      />

      {/* Edit & Retry Modal */}
      <Modal
        visible={!!editingItem}
        onClose={() => setEditingItem(null)}
        title="Edit & Retry"
        subtitle={editingItem?.label}
      >
        {editingItem && (
          <View>
            {editFields.mode === 'member' && (
              <>
                <Input
                  label="Full Name"
                  value={editFields.Name}
                  onChangeText={(t) => setEditFields((p) => ({ ...p, Name: t }))}
                  required
                />
                <Input
                  label="Mobile Number"
                  keyboardType="phone-pad"
                  value={editFields.Mobile}
                  onChangeText={(t) => setEditFields((p) => ({ ...p, Mobile: t }))}
                  required
                />
                <Input
                  label="Fee Paid (₹)"
                  keyboardType="numeric"
                  value={editFields.LastPaymentAmount}
                  onChangeText={(t) => setEditFields((p) => ({ ...p, LastPaymentAmount: t }))}
                />
                <Input
                  label="Remarks"
                  value={editFields.Remark}
                  onChangeText={(t) => setEditFields((p) => ({ ...p, Remark: t }))}
                />
              </>
            )}

            {editFields.mode === 'expense' && (
              <>
                <Input
                  label="Amount (₹)"
                  keyboardType="numeric"
                  value={editFields.amount}
                  onChangeText={(t) => setEditFields((p) => ({ ...p, amount: t }))}
                  required
                />
                <Input
                  label="Description"
                  value={editFields.description}
                  onChangeText={(t) => setEditFields((p) => ({ ...p, description: t }))}
                  required
                />
                <Input
                  label="Notes"
                  value={editFields.notes}
                  onChangeText={(t) => setEditFields((p) => ({ ...p, notes: t }))}
                />
              </>
            )}

            {editFields.mode === 'supplement_stock' && (
              <Input
                label="Quantity"
                keyboardType="numeric"
                value={editFields.quantity}
                onChangeText={(t) => setEditFields((p) => ({ ...p, quantity: t }))}
                required
              />
            )}

            {editFields.mode === 'supplement_invoice' && (
              <>
                <Input
                  label="Customer Name"
                  value={editFields.customerName}
                  onChangeText={(t) => setEditFields((p) => ({ ...p, customerName: t }))}
                  required
                />
                <Input
                  label="Customer Mobile"
                  keyboardType="phone-pad"
                  value={editFields.customerPhone}
                  onChangeText={(t) => setEditFields((p) => ({ ...p, customerPhone: t }))}
                />
              </>
            )}

            {editFields.mode === 'json' && (
              <Input
                label="Payload (JSON)"
                value={editFields.jsonText}
                onChangeText={(t) => setEditFields((p) => ({ ...p, jsonText: t }))}
                multiline
                numberOfLines={6}
              />
            )}

            <Button
              title="Save & Retry"
              loading={savingEdit}
              onPress={handleSaveEditAndRetry}
              style={{ marginTop: 8 }}
            />
          </View>
        )}
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  syncNowIconBtn: {
    backgroundColor: colors.primary,
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
  },
  summaryCard: {
    padding: 14,
    borderBottomWidth: 1,
  },
  summaryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 6,
  },
  bgSyncRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 10,
  },
  bgSyncText: {
    fontSize: 11,
    fontWeight: '600',
  },
  connectionPill: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    marginRight: 6,
  },
  connectionText: {
    fontSize: 13,
    fontWeight: '700',
  },
  summaryCounts: {
    flexDirection: 'row',
    gap: 10,
  },
  summaryStat: {
    fontSize: 12,
    fontWeight: '700',
  },
  summaryActions: {
    flexDirection: 'row',
    marginBottom: 10,
  },
  filterRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  filterPill: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 9999,
    borderWidth: 1,
  },
  filterPillText: {
    fontSize: 11,
    fontWeight: '600',
  },
  listContent: {
    padding: 16,
    paddingBottom: 32,
  },
  card: {
    borderRadius: 14,
    borderWidth: 1,
    padding: 14,
    marginBottom: 12,
  },
  cardTop: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    gap: 8,
  },
  titleCol: {
    flex: 1,
  },
  itemLabel: {
    fontSize: 14,
    fontWeight: '700',
  },
  metaRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    marginTop: 4,
    gap: 4,
  },
  entityTag: {
    fontSize: 11,
    fontWeight: '700',
  },
  metaDot: {
    fontSize: 11,
  },
  attemptsText: {
    fontSize: 11,
    marginTop: 6,
  },
  warningBox: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    padding: 8,
    borderRadius: 8,
    marginTop: 8,
  },
  warningText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 16,
  },
  errorBox: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    padding: 8,
    borderRadius: 8,
    marginTop: 8,
  },
  errorText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 16,
  },
  actionsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 10,
  },
  actionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
  },
  actionText: {
    fontSize: 12,
    fontWeight: '600',
  },
  emptyContainer: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 64,
    paddingHorizontal: 24,
  },
  emptyTitle: {
    fontSize: 16,
    fontWeight: '700',
    marginTop: 12,
  },
  emptySubtitle: {
    fontSize: 13,
    textAlign: 'center',
    marginTop: 4,
  },
});
