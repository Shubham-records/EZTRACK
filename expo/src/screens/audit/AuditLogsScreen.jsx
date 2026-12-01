import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  View,
  Text,
  StyleSheet,
  FlatList,
  TouchableOpacity,
  RefreshControl,
  ActivityIndicator,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../../context/ThemeContext';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { useSync } from '../../context/SyncContext';
import { api } from '../../services/api';
import Header from '../../components/Header';
import SelectField from '../../components/SelectField';
import Badge from '../../components/Badge';
import MobileDrawer from '../../components/MobileDrawer';
import AccessDenied from '../../components/AccessDenied';
import { colors } from '../../theme/colors';

const PAGE_SIZE = 20;

const ENTITY_OPTIONS = [
  { label: 'All Entities', value: '' },
  { label: 'Members', value: 'Member' },
  { label: 'Proteins', value: 'ProteinStock' },
  { label: 'Invoices', value: 'Invoice' },
  { label: 'Expenses', value: 'Expense' },
  { label: 'Pending Balances', value: 'PendingBalance' },
];

const ACTION_OPTIONS = [
  { label: 'All Actions', value: '' },
  { label: 'Created', value: 'CREATE' },
  { label: 'Updated', value: 'UPDATE' },
  { label: 'Deleted', value: 'DELETE' },
];

function formatRelativeDate(dateStr) {
  if (!dateStr) return '-';
  const date = new Date(dateStr);
  if (Number.isNaN(date.getTime())) return String(dateStr);
  const diffMs = Date.now() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMs / 3600000);
  const diffDays = Math.floor(diffMs / 86400000);

  if (diffMins < 60) return `${Math.max(0, diffMins)}m ago`;
  if (diffHours < 24) return `${diffHours}h ago`;
  if (diffDays < 7) return `${diffDays}d ago`;
  return date.toLocaleDateString();
}

function getActionMeta(action) {
  switch (action) {
    case 'CREATE':
      return { icon: 'add', color: colors.success, badgeType: 'success' };
    case 'UPDATE':
      return { icon: 'create-outline', color: colors.info, badgeType: 'info' };
    case 'DELETE':
      return { icon: 'trash-outline', color: colors.danger, badgeType: 'danger' };
    default:
      return { icon: 'time-outline', color: colors.warning, badgeType: 'warning' };
  }
}

export default function AuditLogsScreen({ navigation }) {
  const { theme } = useTheme();
  const { userRole } = useAuth();
  const { showToast } = useToast();
  const { isOnline } = useSync();

  const isOwner = userRole === 'OWNER';

  const [logs, setLogs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [forbidden, setForbidden] = useState(!isOwner);
  const [expandedLogId, setExpandedLogId] = useState(null);
  const [entityType, setEntityType] = useState('');
  const [actionFilter, setActionFilter] = useState('');
  const [page, setPage] = useState(1);
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);

  const fetchLogs = useCallback(async () => {
    if (!isOwner) {
      setForbidden(true);
      setLogs([]);
      setLoading(false);
      setRefreshing(false);
      return;
    }
    try {
      setLoading(true);
      let url = '/api/audit/?limit=200';
      if (entityType) url += `&entity_type=${encodeURIComponent(entityType)}`;
      if (actionFilter) url += `&action=${encodeURIComponent(actionFilter)}`;

      const res = await api.get(url, { skipOfflineQueue: true });
      if (res.status === 403) {
        setForbidden(true);
        setLogs([]);
        return;
      }
      if (res.ok && Array.isArray(res.data)) {
        setForbidden(false);
        setLogs(res.data);
      } else if (res.status === 0) {
        showToast('Could not load audit logs. Check your connection.', 'error');
      } else {
        showToast(api.extractErrorMessage(res.data, 'Failed to load audit logs'), 'error');
      }
    } catch (_) {
      showToast('Could not load audit logs. Check your connection.', 'error');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [actionFilter, entityType, isOwner, showToast]);

  useEffect(() => {
    setPage(1);
    setExpandedLogId(null);
    fetchLogs();
  }, [fetchLogs]);

  const onRefresh = () => {
    setRefreshing(true);
    fetchLogs();
  };

  const totalPages = Math.max(1, Math.ceil(logs.length / PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);
  const paginatedLogs = useMemo(() => {
    const start = (currentPage - 1) * PAGE_SIZE;
    return logs.slice(start, start + PAGE_SIZE);
  }, [logs, currentPage]);

  const renderChanges = (log) => {
    if (!log.changes || typeof log.changes !== 'object') return null;
    const changedFields = Object.keys(log.changes);
    if (changedFields.length === 0) return null;

    return (
      <View
        testID={`audit-log-diff-${log.id}`}
        style={[
          styles.diffContainer,
          { backgroundColor: theme.colors.surfaceElevated, borderColor: theme.colors.border },
        ]}
      >
        <Text style={[styles.diffHeader, { color: theme.colors.textDim }]}>CHANGED FIELDS</Text>
        {changedFields.map((field) => {
          const change = log.changes[field];
          const before =
            change && typeof change === 'object' && 'from' in change ? change.from : null;
          const after =
            change && typeof change === 'object' && 'to' in change ? change.to : change;

          return (
            <View key={field} style={styles.diffRow}>
              <Text style={[styles.diffField, { color: theme.colors.text }]}>{field}:</Text>
              <View style={styles.diffValuesWrap}>
                {log.action === 'UPDATE' && (
                  <>
                    <Text style={styles.diffBefore}>{JSON.stringify(before) || 'null'}</Text>
                    <Text style={[styles.diffArrow, { color: theme.colors.textDim }]}>→</Text>
                  </>
                )}
                <Text style={styles.diffAfter}>{JSON.stringify(after) || 'null'}</Text>
              </View>
            </View>
          );
        })}
      </View>
    );
  };

  const renderLogItem = ({ item }) => {
    const meta = getActionMeta(item.action);
    const isExpanded = expandedLogId === item.id;
    const hasChanges =
      item.changes && typeof item.changes === 'object' && Object.keys(item.changes).length > 0;

    return (
      <TouchableOpacity
        testID={`audit-log-row-${item.id}`}
        activeOpacity={0.75}
        onPress={() => setExpandedLogId(isExpanded ? null : item.id)}
        style={[
          styles.card,
          { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
        ]}
      >
        <View style={styles.rowTop}>
          <View style={[styles.iconCircle, { backgroundColor: `${meta.color}18` }]}>
            <Ionicons name={meta.icon} size={16} color={meta.color} />
          </View>

          <View style={{ flex: 1 }}>
            <View style={styles.titleLine}>
              <Badge label={item.action || 'LOG'} type={meta.badgeType} size="sm" />
              <Text style={[styles.entityType, { color: theme.colors.text }]}>
                {item.entityType}
              </Text>
              {item.entityId ? (
                <Text style={[styles.entityId, { color: theme.colors.textDim }]} numberOfLines={1}>
                  {item.entityId}
                </Text>
              ) : null}
            </View>

            <View style={styles.metaLine}>
              <View style={styles.metaItem}>
                <Ionicons name="time-outline" size={12} color={theme.colors.textDim} />
                <Text style={[styles.metaText, { color: theme.colors.textDim }]}>
                  {formatRelativeDate(item.createdAt)}
                </Text>
              </View>
              {item.userName ? (
                <View style={styles.metaItem}>
                  <Ionicons name="person-outline" size={12} color={theme.colors.textDim} />
                  <Text style={[styles.metaText, { color: theme.colors.textDim }]}>
                    {item.userName}
                  </Text>
                </View>
              ) : null}
            </View>
          </View>

          {hasChanges ? (
            <Ionicons
              name={isExpanded ? 'chevron-down' : 'chevron-forward'}
              size={18}
              color={theme.colors.textDim}
            />
          ) : null}
        </View>

        {isExpanded && renderChanges(item)}
      </TouchableOpacity>
    );
  };

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <Header
        title="Audit Logs"
        onOpenDrawer={() => setIsDrawerOpen(true)}
        rightAction={
          isOwner ? (
            <TouchableOpacity
              testID="audit-refresh-btn"
              onPress={fetchLogs}
              style={[styles.refreshBtn, { backgroundColor: theme.colors.surfaceElevated }]}
              accessibilityLabel="Refresh Audit Logs"
            >
              <Ionicons name="refresh" size={18} color={theme.colors.text} />
            </TouchableOpacity>
          ) : null
        }
      />

      <MobileDrawer
        isOpen={isDrawerOpen}
        onClose={() => setIsDrawerOpen(false)}
        navigation={navigation}
        currentRoute="AuditLogs"
      />

      {forbidden || !isOwner ? (
        <AccessDenied detail="Audit logs are only available to the gym owner." />
      ) : (
        <>
          {!isOnline && (
            <View
              testID="audit-offline-banner"
              style={[
                styles.offlineBanner,
                { backgroundColor: colors.warningBg, borderColor: 'rgba(245, 158, 11, 0.35)' },
              ]}
            >
              <Ionicons name="cloud-offline-outline" size={16} color={colors.warning} />
              <Text style={[styles.offlineText, { color: colors.warning }]}>
                You are offline. Audit logs require an internet connection.
              </Text>
            </View>
          )}

          {/* Filters */}
          <View style={styles.filtersRow}>
            <View style={{ flex: 1 }}>
              <SelectField
                testID="audit-entity-filter"
                label="Entity"
                value={entityType}
                options={ENTITY_OPTIONS}
                onChange={(val) => setEntityType(val)}
                containerStyle={{ marginBottom: 0 }}
              />
            </View>
            <View style={{ flex: 1 }}>
              <SelectField
                testID="audit-action-filter"
                label="Action"
                value={actionFilter}
                options={ACTION_OPTIONS}
                onChange={(val) => setActionFilter(val)}
                containerStyle={{ marginBottom: 0 }}
              />
            </View>
          </View>

          <FlatList
            data={paginatedLogs}
            keyExtractor={(item, idx) => item.id?.toString() || String(idx)}
            renderItem={renderLogItem}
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
              !loading ? (
                <View style={styles.emptyContainer}>
                  <Ionicons name="document-text-outline" size={44} color={theme.colors.textDim} />
                  <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>
                    No audit logs found
                  </Text>
                  <Text style={[styles.emptySub, { color: theme.colors.textDim }]}>
                    Track all changes made in the system
                  </Text>
                </View>
              ) : (
                <View style={{ paddingVertical: 40 }}>
                  <ActivityIndicator size="large" color={colors.primary} />
                </View>
              )
            }
            ListFooterComponent={
              logs.length > 0 ? (
                <View
                  style={[
                    styles.paginationRow,
                    { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
                  ]}
                >
                  <TouchableOpacity
                    testID="audit-prev-page-btn"
                    disabled={currentPage <= 1}
                    onPress={() => {
                      setExpandedLogId(null);
                      setPage((p) => Math.max(1, p - 1));
                    }}
                    style={[styles.pageBtn, { opacity: currentPage <= 1 ? 0.4 : 1 }]}
                  >
                    <Ionicons name="chevron-back" size={16} color={theme.colors.text} />
                    <Text style={[styles.pageBtnText, { color: theme.colors.text }]}>Prev</Text>
                  </TouchableOpacity>

                  <Text
                    testID="audit-page-indicator"
                    style={[styles.pageInfo, { color: theme.colors.textMuted }]}
                  >
                    Page {currentPage} of {totalPages} ({logs.length})
                  </Text>

                  <TouchableOpacity
                    testID="audit-next-page-btn"
                    disabled={currentPage >= totalPages}
                    onPress={() => {
                      setExpandedLogId(null);
                      setPage((p) => Math.min(totalPages, p + 1));
                    }}
                    style={[styles.pageBtn, { opacity: currentPage >= totalPages ? 0.4 : 1 }]}
                  >
                    <Text style={[styles.pageBtnText, { color: theme.colors.text }]}>Next</Text>
                    <Ionicons name="chevron-forward" size={16} color={theme.colors.text} />
                  </TouchableOpacity>
                </View>
              ) : null
            }
          />
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  refreshBtn: {
    width: 36,
    height: 36,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  offlineBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    marginHorizontal: 16,
    marginTop: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: 1,
    gap: 8,
  },
  offlineText: { flex: 1, fontSize: 12, fontWeight: '600' },
  filtersRow: {
    flexDirection: 'row',
    gap: 10,
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 6,
  },
  listContent: {
    padding: 16,
    paddingTop: 8,
    paddingBottom: 32,
  },
  card: {
    borderRadius: 14,
    padding: 14,
    borderWidth: 1,
    marginBottom: 10,
  },
  rowTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  iconCircle: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
  },
  titleLine: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  entityType: { fontSize: 14, fontWeight: '700' },
  entityId: { fontSize: 12, maxWidth: 140 },
  metaLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    marginTop: 4,
  },
  metaItem: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  metaText: { fontSize: 11 },
  diffContainer: {
    marginTop: 12,
    padding: 10,
    borderRadius: 10,
    borderWidth: 1,
    gap: 6,
  },
  diffHeader: {
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 0.5,
    marginBottom: 2,
  },
  diffRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    flexWrap: 'wrap',
    gap: 6,
  },
  diffField: { fontSize: 12, fontWeight: '600' },
  diffValuesWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 5,
    flex: 1,
  },
  diffBefore: {
    fontSize: 12,
    color: colors.danger,
    textDecorationLine: 'line-through',
  },
  diffArrow: { fontSize: 12 },
  diffAfter: {
    fontSize: 12,
    color: colors.success,
    fontWeight: '600',
  },
  emptyContainer: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 56,
    gap: 6,
  },
  emptyTitle: { fontSize: 15, fontWeight: '700', marginTop: 6 },
  emptySub: { fontSize: 12 },
  paginationRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 12,
    borderWidth: 1,
    marginTop: 6,
  },
  pageBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingVertical: 4,
    paddingHorizontal: 6,
  },
  pageBtnText: { fontSize: 13, fontWeight: '600' },
  pageInfo: { fontSize: 12, fontWeight: '600' },
});
