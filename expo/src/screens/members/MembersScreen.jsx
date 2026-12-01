import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  View,
  Text,
  StyleSheet,
  FlatList,
  TouchableOpacity,
  RefreshControl,
  ActivityIndicator,
  Linking,
  ScrollView,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../../context/ThemeContext';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { useSync } from '../../context/SyncContext';
import { api } from '../../services/api';
import { loadMembersCache, filterMembers, refreshAllMembersCache } from '../../services/membersCache';
import { OUTBOX_STATUS } from '../../services/outbox';
import Header from '../../components/Header';
import Input from '../../components/Input';
import Button from '../../components/Button';
import Badge from '../../components/Badge';
import Modal from '../../components/Modal';
import MobileDrawer from '../../components/MobileDrawer';
import AccessDenied from '../../components/AccessDenied';
import { colors } from '../../theme/colors';

export default function MembersScreen({ navigation }) {
  const { theme } = useTheme();
  const { userRole, gymId, userId } = useAuth();
  const { showToast } = useToast();
  const { items: outboxItems, lastSyncedAt, isOnline } = useSync();

  const [members, setMembers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [forbidden, setForbidden] = useState(userRole === 'STAFF');
  const [forbiddenDetail, setForbiddenDetail] = useState('');
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(true);
  const [searchTerm, setSearchTerm] = useState('');
  const [filterStatus, setFilterStatus] = useState('ALL'); // 'ALL' | 'ACTIVE' | 'EXPIRED' | 'DUE'
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);

  // Selected member for detail view
  const [selectedMember, setSelectedMember] = useState(null);
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);

  // Add Member form state
  const [newMember, setNewMember] = useState({
    Name: '',
    Mobile: '',
    Gender: 'Male',
    Age: '',
    PlanType: 'GYM',
    PlanPeriod: '1',
    LastPaymentAmount: '',
    Billtype: 'CASH',
    Remark: '',
  });
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [formErrors, setFormErrors] = useState({});
  const [showingCached, setShowingCached] = useState(false);

  const EMPTY_MEMBER = {
    Name: '',
    Mobile: '',
    Gender: 'Male',
    Age: '',
    PlanType: 'GYM',
    PlanPeriod: '1',
    LastPaymentAmount: '',
    Billtype: 'CASH',
    Remark: '',
  };
  const isAddDirty =
    !!(newMember.Name || newMember.Mobile || newMember.Age || newMember.LastPaymentAmount || newMember.Remark) ||
    newMember.PlanPeriod !== '1';

  const setField = (field, value) => {
    setNewMember((p) => ({ ...p, [field]: value }));
    setFormErrors((e) => (e[field] ? { ...e, [field]: undefined } : e));
  };

  const closeAddModal = () => {
    setIsAddModalOpen(false);
    setNewMember(EMPTY_MEMBER);
    setFormErrors({});
  };

  const fetchMembers = useCallback(
    async (pageNum = 1, shouldAppend = false, { forceCacheRefresh = false } = {}) => {
      if (userRole === 'STAFF') {
        setForbidden(true);
        setLoading(false);
        setRefreshing(false);
        return;
      }
      try {
        if (pageNum === 1) setLoading(true);
        const searchParam = searchTerm.trim() ? `&search=${encodeURIComponent(searchTerm.trim())}` : '';
        const res = await api.get(`/api/members/?page=${pageNum}&page_size=25${searchParam}`);

        if (res.status === 403) {
          setForbidden(true);
          setForbiddenDetail(api.extractErrorMessage(res.data, ''));
          setMembers([]);
          return;
        }

        if (res.ok && res.data) {
          setForbidden(false);
          setShowingCached(false);
          const list = Array.isArray(res.data) ? res.data : res.data.data || [];
          if (pageNum === 1) {
            refreshAllMembersCache({ gymId, userId }, { force: forceCacheRefresh }).catch(() => {});
          }
          if (shouldAppend) {
            setMembers((prev) => [...prev, ...list]);
          } else {
            setMembers(list);
          }
          const total = res.data.total || 0;
          setHasMore(pageNum * 25 < total && list.length > 0);
          setPage(pageNum);
        } else if (res.status === 0) {
          // Offline / unreachable: fall back to the last saved list for this gym/user.
          if (pageNum === 1) {
            const cached = await loadMembersCache({ gymId, userId });
            if (cached) {
              setMembers(filterMembers(cached.list, searchTerm));
              setHasMore(false);
              setShowingCached(true);
            } else {
              setShowingCached(false);
              if (!shouldAppend) setMembers([]);
            }
          }
        } else {
          setShowingCached(false);
          if (!shouldAppend) setMembers([]);
        }
      } catch (err) {
        showToast('Failed to load members', 'error');
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [searchTerm, showToast, userRole, gymId, userId]
  );

  useEffect(() => {
    const timer = setTimeout(() => {
      fetchMembers(1, false);
    }, 300);
    return () => clearTimeout(timer);
  }, [fetchMembers]);

  useEffect(() => {
    if (lastSyncedAt && isOnline) {
      fetchMembers(1, false);
    }
  }, [lastSyncedAt, isOnline, fetchMembers]);

  const onRefresh = () => {
    setRefreshing(true);
    fetchMembers(1, false, { forceCacheRefresh: true });
  };

  const loadMore = () => {
    if (!loading && hasMore) {
      fetchMembers(page + 1, true);
    }
  };

  const pendingMembers = useMemo(() => {
    return (outboxItems || [])
      .filter((item) => item.entity_type === 'member' && item.status !== OUTBOX_STATUS.DONE)
      .map((item) => {
        const body = item.parsedBody || {};
        return {
          id: `outbox-${item.id}`,
          _outboxId: item.id,
          _isPendingSync: true,
          _syncStatus: item.status,
          _syncError: item.last_error,
          Name: body.Name || 'New Member',
          Mobile: body.Mobile || '',
          Gender: body.Gender || 'Male',
          Age: body.Age ?? null,
          PlanType: body.PlanType || 'GYM',
          PlanPeriod: body.PlanPeriod || '1',
          LastPaymentAmount: body.LastPaymentAmount ?? 0,
          Billtype: body.Billtype || body.paymentMode || 'CASH',
          Remark: body.Remark || null,
          MembershipReceiptnumber: null,
          MembershipExpiryDate: null,
          computed_status: 'PENDING_SYNC',
        };
      });
  }, [outboxItems]);

  // Client-side status filtering + merge queued members at top
  const filteredMembers = useMemo(() => {
    const query = searchTerm.trim().toLowerCase();
    const matchingPending =
      filterStatus === 'ALL'
        ? pendingMembers.filter((m) => {
            if (!query) return true;
            return (
              (m.Name || '').toLowerCase().includes(query) ||
              (m.Mobile || '').toLowerCase().includes(query)
            );
          })
        : [];

    const serverFiltered =
      filterStatus === 'ALL'
        ? members
        : members.filter((m) => {
            const status = (m.computed_status || '').toUpperCase();
            if (filterStatus === 'ACTIVE') return status.includes('ACTIVE');
            if (filterStatus === 'EXPIRED') return status.includes('EXPIRED');
            if (filterStatus === 'DUE') return status.includes('DUE') || status.includes('PENDING');
            return true;
          });

    return [...matchingPending, ...serverFiltered];
  }, [pendingMembers, members, filterStatus, searchTerm]);

  const handleCall = (phone) => {
    if (!phone) {
      showToast('No phone number available', 'warning');
      return;
    }
    Linking.openURL(`tel:${phone}`);
  };

  const handleWhatsApp = (phone, name) => {
    if (!phone) {
      showToast('No phone number available', 'warning');
      return;
    }
    const cleanPhone = phone.replace(/[^0-9]/g, '');
    const msg = encodeURIComponent(`Hi ${name || 'Member'}, greeting from EZTRACK Gym!`);
    Linking.openURL(`https://wa.me/${cleanPhone}?text=${msg}`);
  };

  const handleCreateMember = async () => {
    const errs = {};
    if (!newMember.Name.trim()) errs.Name = 'Full name is required';
    if (!newMember.Mobile.trim()) errs.Mobile = 'Mobile number is required';
    else if (newMember.Mobile.trim().length < 10) errs.Mobile = 'Enter a valid 10-digit mobile number';
    if (Object.keys(errs).length) {
      setFormErrors(errs);
      return;
    }
    setFormErrors({});
    setIsSubmitting(true);
    try {
      const ageNum = parseInt(newMember.Age, 10);
      const amountNum = parseFloat(newMember.LastPaymentAmount);
      const planPeriodStr = String(newMember.PlanPeriod ?? '1').trim() || '1';
      const payload = {
        Name: newMember.Name.trim(),
        Mobile: newMember.Mobile.trim(),
        Gender: newMember.Gender || null,
        Age: !isNaN(ageNum) && ageNum > 0 ? ageNum : null,
        PlanType: newMember.PlanType || 'GYM',
        PlanPeriod: planPeriodStr,
        LastPaymentAmount: !isNaN(amountNum) ? amountNum : 0,
        paymentMode: newMember.Billtype || 'CASH',
        Billtype: newMember.Billtype || 'CASH',
        Remark: newMember.Remark?.trim() || null,
      };

      const res = await api.post('/api/members', payload);
      if (res.ok) {
        showToast(
          res.queued ? 'Saved offline, will sync' : 'Member added successfully!',
          'success'
        );
        closeAddModal();
        if (!res.queued) {
          fetchMembers(1, false);
        }
      } else {
        showToast(res.error || 'Failed to add member', 'error');
      }
    } catch (e) {
      showToast('Network error while creating member', 'error');
    } finally {
      setIsSubmitting(false);
    }
  };

  const getStatusBadge = (status) => {
    const s = (status || 'UNKNOWN').toUpperCase();
    if (s.includes('ACTIVE')) return <Badge label="ACTIVE" type="success" size="sm" />;
    if (s.includes('EXPIRED')) return <Badge label="EXPIRED" type="danger" size="sm" />;
    if (s.includes('DUE') || s.includes('PENDING')) return <Badge label="DUE" type="warning" size="sm" />;
    return <Badge label={s} type="info" size="sm" />;
  };

  const getPendingSyncBadge = (syncStatus) => {
    if (syncStatus === OUTBOX_STATUS.CONFLICT) {
      return <Badge label="Conflict" type="danger" size="sm" />;
    }
    if (syncStatus === OUTBOX_STATUS.FAILED) {
      return <Badge label="Sync failed" type="danger" size="sm" />;
    }
    if (syncStatus === OUTBOX_STATUS.NEEDS_REVIEW) {
      return <Badge label="Needs Review" type="warning" size="sm" />;
    }
    return <Badge label="Pending sync" type="warning" size="sm" />;
  };

  const renderMemberItem = ({ item }) => {
    const initials = (item.Name || '?')
      .split(' ')
      .map((w) => w[0])
      .join('')
      .slice(0, 2)
      .toUpperCase();

    return (
      <TouchableOpacity
        activeOpacity={0.8}
        onPress={() =>
          item._isPendingSync
            ? navigation?.navigate?.('SyncStatus')
            : setSelectedMember(item)
        }
        style={[
          styles.memberCard,
          {
            backgroundColor: theme.colors.card,
            borderColor: item._isPendingSync
              ? 'rgba(245, 158, 11, 0.4)'
              : theme.colors.cardBorder,
          },
        ]}
      >
        <View style={styles.cardHeader}>
          <View style={styles.avatar}>
            <Text style={styles.avatarText}>{initials}</Text>
          </View>

          <View style={styles.headerInfo}>
            <Text style={[styles.memberName, { color: theme.colors.text }]} numberOfLines={1}>
              {item.Name}
            </Text>
            <View style={styles.receiptRow}>
              <Text style={[styles.receiptText, { color: item._isPendingSync ? colors.warning : theme.colors.textDim }]}>
                {item._isPendingSync
                  ? 'Pending sync'
                  : `#${item.MembershipReceiptnumber || 'REC-N/A'}`}
              </Text>
              <Text style={[styles.bullet, { color: theme.colors.textDim }]}>•</Text>
              <Text style={[styles.planText, { color: colors.primary }]}>
                {item.PlanType || 'Standard'} ({item.PlanPeriod || 1}M)
              </Text>
            </View>
          </View>

          <View style={styles.badgeContainer}>
            {item._isPendingSync
              ? getPendingSyncBadge(item._syncStatus)
              : getStatusBadge(item.computed_status || (item.MembershipExpiryDate ? 'Active' : 'N/A'))}
          </View>
        </View>

        <View style={[styles.cardDivider, { backgroundColor: theme.colors.border }]} />

        <View style={styles.cardFooter}>
          <View style={styles.expiryCol}>
            <Text style={[styles.footerLabel, { color: theme.colors.textDim }]}>Expires</Text>
            <Text style={[styles.expiryDate, { color: item._isPendingSync ? colors.warning : theme.colors.text }]}>
              {item._isPendingSync
                ? 'Pending sync'
                : item.MembershipExpiryDate
                ? item.MembershipExpiryDate.split('T')[0]
                : 'N/A'}
            </Text>
          </View>

          <View style={styles.actionsRow}>
            {item.Mobile ? (
              <>
                <TouchableOpacity
                  onPress={() => handleCall(item.Mobile)}
                  style={[styles.actionBtn, { backgroundColor: `${colors.info}15` }]}
                  accessibilityLabel="Call Member"
                >
                  <Ionicons name="call" size={16} color={colors.info} />
                </TouchableOpacity>

                <TouchableOpacity
                  onPress={() => handleWhatsApp(item.Mobile, item.Name)}
                  style={[styles.actionBtn, { backgroundColor: `${colors.success}15` }]}
                  accessibilityLabel="WhatsApp Member"
                >
                  <Ionicons name="logo-whatsapp" size={16} color={colors.success} />
                </TouchableOpacity>
              </>
            ) : null}

            <TouchableOpacity
              onPress={() => setSelectedMember(item)}
              style={[styles.actionBtn, { backgroundColor: theme.colors.surfaceElevated }]}
            >
              <Ionicons name="chevron-forward" size={16} color={theme.colors.textMuted} />
            </TouchableOpacity>
          </View>
        </View>
      </TouchableOpacity>
    );
  };

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <Header
        title="Members"
        onOpenDrawer={() => setIsDrawerOpen(true)}
        rightAction={
          !forbidden ? (
            <TouchableOpacity
              testID="members-add-btn"
              onPress={() => setIsAddModalOpen(true)}
              style={styles.headerAddBtn}
              activeOpacity={0.8}
              accessibilityLabel="Add New Member"
            >
              <Ionicons name="person-add" size={18} color="#fff" />
            </TouchableOpacity>
          ) : null
        }
      />

      <MobileDrawer
        isOpen={isDrawerOpen}
        onClose={() => setIsDrawerOpen(false)}
        navigation={navigation}
        currentRoute="Members"
      />

      {forbidden ? (
        <AccessDenied detail={forbiddenDetail} />
      ) : (
        <>
          {/* Search Bar */}
      <View style={styles.searchSection}>
        <Input
          testID="members-search-input"
          placeholder="Search by name, phone or receipt..."
          value={searchTerm}
          onChangeText={setSearchTerm}
          leftIcon={<Ionicons name="search" size={18} color={theme.colors.textDim} />}
          rightIcon={
            searchTerm ? (
              <TouchableOpacity onPress={() => setSearchTerm('')}>
                <Ionicons name="close-circle" size={18} color={theme.colors.textDim} />
              </TouchableOpacity>
            ) : null
          }
          containerStyle={{ marginBottom: 8 }}
        />

        {/* Filter Pills */}
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.filterScroll}>
          {['ALL', 'ACTIVE', 'DUE', 'EXPIRED'].map((status) => {
            const isActive = filterStatus === status;
            return (
              <TouchableOpacity
                key={status}
                onPress={() => setFilterStatus(status)}
                style={[
                  styles.filterPill,
                  {
                    backgroundColor: isActive ? colors.primary : theme.colors.card,
                    borderColor: isActive ? colors.primary : theme.colors.border,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.filterText,
                    {
                      color: isActive ? '#fff' : theme.colors.textMuted,
                      fontWeight: isActive ? '700' : '500',
                    },
                  ]}
                >
                  {status}
                </Text>
              </TouchableOpacity>
            );
          })}
        </ScrollView>
      </View>

      {showingCached && (
        <Text
          testID="members-cached-note"
          style={{ color: theme.colors.textDim, fontSize: 12, textAlign: 'center', paddingVertical: 6 }}
        >
          Showing saved list
        </Text>
      )}

      {/* Members FlatList */}
      <FlatList
        data={filteredMembers}
        keyExtractor={(item, index) => item.id?.toString() || index.toString()}
        renderItem={renderMemberItem}
        contentContainerStyle={styles.listContent}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            tintColor={colors.primary}
            colors={[colors.primary]}
          />
        }
        onEndReached={loadMore}
        onEndReachedThreshold={0.3}
        ListEmptyComponent={
          !loading ? (
            <View style={styles.emptyContainer}>
              <Ionicons name="people-outline" size={48} color={theme.colors.textDim} />
              <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>No members found</Text>
              <Text style={[styles.emptySubtitle, { color: theme.colors.textDim }]}>
                {searchTerm ? 'Try a different search term' : 'Tap + to register your first gym member'}
              </Text>
            </View>
          ) : null
        }
        ListFooterComponent={
          loading && page > 1 ? (
            <View style={{ paddingVertical: 16 }}>
              <ActivityIndicator size="small" color={colors.primary} />
            </View>
          ) : null
        }
      />

      {/* Member Details Modal */}
      <Modal
        visible={!!selectedMember}
        onClose={() => setSelectedMember(null)}
        title={selectedMember?.Name}
        subtitle={`Receipt: #${selectedMember?.MembershipReceiptnumber || 'N/A'}`}
      >
        {selectedMember && (
          <View style={styles.modalDetails}>
            <View style={styles.detailRow}>
              <Text style={[styles.detailLabel, { color: theme.colors.textDim }]}>Status</Text>
              {getStatusBadge(selectedMember.computed_status)}
            </View>
            <View style={styles.detailRow}>
              <Text style={[styles.detailLabel, { color: theme.colors.textDim }]}>Mobile</Text>
              <Text style={[styles.detailValue, { color: theme.colors.text }]}>{selectedMember.Mobile || 'N/A'}</Text>
            </View>
            <View style={styles.detailRow}>
              <Text style={[styles.detailLabel, { color: theme.colors.textDim }]}>Plan</Text>
              <Text style={[styles.detailValue, { color: theme.colors.text }]}>
                {selectedMember.PlanType} ({selectedMember.PlanPeriod} Months)
              </Text>
            </View>
            <View style={styles.detailRow}>
              <Text style={[styles.detailLabel, { color: theme.colors.textDim }]}>Expiry Date</Text>
              <Text style={[styles.detailValue, { color: colors.danger, fontWeight: '700' }]}>
                {selectedMember.MembershipExpiryDate?.split('T')[0] || 'N/A'}
              </Text>
            </View>
            <View style={styles.detailRow}>
              <Text style={[styles.detailLabel, { color: theme.colors.textDim }]}>Last Paid</Text>
              <Text style={[styles.detailValue, { color: colors.success, fontWeight: '700' }]}>
                ₹{selectedMember.LastPaymentAmount || 0} ({selectedMember.Billtype || 'CASH'})
              </Text>
            </View>
            {selectedMember.Remark ? (
              <View style={[styles.detailRow, { flexDirection: 'column', alignItems: 'flex-start' }]}>
                <Text style={[styles.detailLabel, { color: theme.colors.textDim, marginBottom: 4 }]}>Remarks</Text>
                <Text style={[styles.detailValue, { color: theme.colors.text }]}>{selectedMember.Remark}</Text>
              </View>
            ) : null}

            <View style={styles.modalActions}>
              {selectedMember.Mobile ? (
                <>
                  <Button
                    title="Call"
                    variant="outline"
                    icon={<Ionicons name="call" size={16} color={theme.colors.text} />}
                    onPress={() => handleCall(selectedMember.Mobile)}
                    style={{ flex: 1, marginRight: 8 }}
                  />
                  <Button
                    title="WhatsApp"
                    variant="primary"
                    icon={<Ionicons name="logo-whatsapp" size={16} color="#fff" />}
                    onPress={() => handleWhatsApp(selectedMember.Mobile, selectedMember.Name)}
                    style={{ flex: 1 }}
                  />
                </>
              ) : null}
            </View>
          </View>
        )}
      </Modal>

      {/* Add Member Modal */}
      <Modal
        visible={isAddModalOpen}
        onClose={closeAddModal}
        isDirty={isAddDirty}
        title="Add New Member"
        subtitle="Enter admission & membership details"
      >
        <View style={styles.addForm}>
          <Input
            testID="member-name-input"
            label="Full Name"
            placeholder="John Doe"
            value={newMember.Name}
            onChangeText={(t) => setField('Name', t)}
            error={formErrors.Name}
            errorTestID="error-name"
            required
          />

          <Input
            testID="member-mobile-input"
            label="Mobile Number"
            placeholder="9876543210"
            keyboardType="phone-pad"
            value={newMember.Mobile}
            onChangeText={(t) => setField('Mobile', t)}
            error={formErrors.Mobile}
            errorTestID="error-mobile"
            required
            hint="10-digit mobile number"
          />

          <View style={styles.twoCol}>
            <Input
              testID="member-age-input"
              label="Age"
              placeholder="25"
              keyboardType="numeric"
              value={newMember.Age}
              onChangeText={(t) => setField('Age', t)}
              containerStyle={{ flex: 1, marginRight: 8 }}
            />
            <Input
              testID="member-plan-period-input"
              label="Plan (Months)"
              placeholder="1"
              keyboardType="numeric"
              value={newMember.PlanPeriod}
              onChangeText={(t) => setField('PlanPeriod', t)}
              containerStyle={{ flex: 1 }}
            />
          </View>

          <Input
            testID="member-fee-input"
            label="Fee Paid (₹)"
            placeholder="1500"
            keyboardType="numeric"
            value={newMember.LastPaymentAmount}
            onChangeText={(t) => setField('LastPaymentAmount', t)}
            required
          />

          <Input
            testID="member-remark-input"
            label="Remarks / Notes"
            placeholder="Optional notes or goals"
            value={newMember.Remark}
            onChangeText={(t) => setField('Remark', t)}
            multiline
            numberOfLines={2}
          />

          <Button
            testID="member-create-submit-btn"
            title="Create Admission"
            loading={isSubmitting}
            onPress={handleCreateMember}
            style={{ marginTop: 8 }}
          />
        </View>
      </Modal>
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  headerAddBtn: {
    backgroundColor: colors.primary,
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  searchSection: {
    paddingHorizontal: 16,
    paddingTop: 12,
  },
  filterScroll: {
    flexDirection: 'row',
    marginBottom: 8,
  },
  filterPill: {
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 20,
    borderWidth: 1,
    marginRight: 8,
  },
  filterText: {
    fontSize: 12,
  },
  listContent: {
    padding: 16,
    paddingTop: 8,
  },
  memberCard: {
    borderRadius: 16,
    padding: 14,
    borderWidth: 1,
    marginBottom: 12,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.15,
    shadowRadius: 4,
    elevation: 2,
  },
  cardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  avatar: {
    width: 44,
    height: 44,
    borderRadius: 14,
    backgroundColor: `${colors.primary}25`,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 12,
  },
  avatarText: {
    color: colors.primary,
    fontSize: 16,
    fontWeight: '800',
  },
  headerInfo: {
    flex: 1,
  },
  memberName: {
    fontSize: 16,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  receiptRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 2,
  },
  receiptText: {
    fontSize: 12,
    fontFamily: 'monospace',
  },
  bullet: {
    marginHorizontal: 6,
    fontSize: 10,
  },
  planText: {
    fontSize: 12,
    fontWeight: '600',
  },
  badgeContainer: {
    marginLeft: 8,
  },
  cardDivider: {
    height: 1,
    marginVertical: 10,
  },
  cardFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  expiryCol: {
    flex: 1,
  },
  footerLabel: {
    fontSize: 10,
    fontWeight: '600',
    textTransform: 'uppercase',
  },
  expiryDate: {
    fontSize: 13,
    fontWeight: '600',
    marginTop: 2,
  },
  actionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  actionBtn: {
    width: 32,
    height: 32,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: 6,
  },
  emptyContainer: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 60,
  },
  emptyTitle: {
    fontSize: 16,
    fontWeight: '700',
    marginTop: 12,
  },
  emptySubtitle: {
    fontSize: 13,
    marginTop: 4,
    textAlign: 'center',
  },
  modalDetails: {
    gap: 12,
  },
  detailRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 6,
  },
  detailLabel: {
    fontSize: 13,
    fontWeight: '500',
  },
  detailValue: {
    fontSize: 14,
    fontWeight: '600',
  },
  modalActions: {
    flexDirection: 'row',
    marginTop: 16,
  },
  addForm: {
    paddingBottom: 8,
  },
  twoCol: {
    flexDirection: 'row',
  },
});
