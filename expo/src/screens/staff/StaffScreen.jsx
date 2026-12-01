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
  Alert,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../../context/ThemeContext';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { api } from '../../services/api';
import Header from '../../components/Header';
import Input from '../../components/Input';
import Button from '../../components/Button';
import Badge from '../../components/Badge';
import Modal from '../../components/Modal';
import MobileDrawer from '../../components/MobileDrawer';
import AccessDenied from '../../components/AccessDenied';
import { colors } from '../../theme/colors';

const ROLE_RANK = { OWNER: 3, MANAGER: 2, STAFF: 1 };
const ALL_ROLES = ['STAFF', 'MANAGER'];

function validateStaffPassword(pwd) {
  if (!pwd || pwd.length < 8) {
    return 'Password must be at least 8 characters long';
  }
  if (!/[A-Z]/.test(pwd)) {
    return 'Password must contain at least one uppercase letter';
  }
  if (!/[0-9]/.test(pwd)) {
    return 'Password must contain at least one digit';
  }
  return null;
}

export default function StaffScreen({ navigation }) {
  const { theme } = useTheme();
  const { userRole, isPrimaryOwner } = useAuth();
  const { showToast } = useToast();

  const [staffList, setStaffList] = useState([]);
  const [branches, setBranches] = useState([]);
  const [viewMode, setViewMode] = useState('active'); // 'active' | 'archived'
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [forbidden, setForbidden] = useState(userRole === 'STAFF');
  const [forbiddenDetail, setForbiddenDetail] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const [roleFilter, setRoleFilter] = useState('ALL'); // 'ALL' | 'OWNER' | 'MANAGER' | 'STAFF'
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);

  // Modals
  const [selectedStaff, setSelectedStaff] = useState(null);
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [editingStaff, setEditingStaff] = useState(null);
  const [resetPwdTarget, setResetPwdTarget] = useState(null);
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');

  // Add / Edit form
  const [form, setForm] = useState({
    fullName: '',
    username: '',
    password: '',
    role: 'STAFF',
    phone: '',
    email: '',
    branchIds: [],
  });
  const [isSubmitting, setIsSubmitting] = useState(false);

  const isOwner = userRole === 'OWNER';
  const callerIsPrimaryOwner = Boolean(isPrimaryOwner);

  const canModifyTarget = useCallback(
    (target) => {
      if (!target) return false;
      if (callerIsPrimaryOwner) return true;
      const callerRank = ROLE_RANK[userRole] || 0;
      const targetRank = ROLE_RANK[(target.role || 'STAFF').toUpperCase()] || 0;
      return targetRank < callerRank;
    },
    [callerIsPrimaryOwner, userRole]
  );

  const assignableRoles = useMemo(() => {
    const callerRank = ROLE_RANK[userRole] || 0;
    return ALL_ROLES.filter((r) => (ROLE_RANK[r] || 0) < callerRank);
  }, [userRole]);

  const fetchStaff = useCallback(async () => {
    if (userRole === 'STAFF') {
      setForbidden(true);
      setStaffList([]);
      setLoading(false);
      setRefreshing(false);
      return;
    }
    try {
      setLoading(true);
      const endpoint = viewMode === 'archived' ? '/api/staff?archived=true' : '/api/staff';
      const res = await api.get(endpoint);
      if (res.status === 403) {
        setForbidden(true);
        setForbiddenDetail(api.extractErrorMessage(res.data, ''));
        setStaffList([]);
        return;
      }
      if (res.ok && res.data) {
        setForbidden(false);
        const list = Array.isArray(res.data) ? res.data : res.data.data || [];
        setStaffList(list);
      } else {
        setStaffList([]);
      }
    } catch (_) {
      showToast('Failed to load staff list', 'error');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [showToast, userRole, viewMode]);

  const fetchBranches = useCallback(async () => {
    if (userRole === 'STAFF') return;
    try {
      const res = await api.get('/api/branch-details/all');
      if (res.ok && Array.isArray(res.data)) {
        setBranches(res.data);
      }
    } catch (_) {}
  }, [userRole]);

  useEffect(() => {
    fetchStaff();
  }, [fetchStaff]);

  useEffect(() => {
    fetchBranches();
  }, [fetchBranches]);

  const onRefresh = () => {
    setRefreshing(true);
    fetchStaff();
  };

  const filteredStaff = useMemo(() => {
    return staffList.filter((s) => {
      const name = (s.fullName || s.name || s.username || '').toLowerCase();
      const user = (s.username || '').toLowerCase();
      const phone = (s.phone || '').toLowerCase();
      const email = (s.email || '').toLowerCase();
      const term = searchTerm.toLowerCase().trim();
      const matchesSearch =
        !term || name.includes(term) || user.includes(term) || phone.includes(term) || email.includes(term);

      const r = (s.role || 'STAFF').toUpperCase();
      const matchesRole = roleFilter === 'ALL' || r === roleFilter;

      return matchesSearch && matchesRole;
    });
  }, [staffList, searchTerm, roleFilter]);

  const handleCall = (phone) => {
    if (!phone) {
      showToast('No phone number on file', 'warning');
      return;
    }
    Linking.openURL(`tel:${phone}`);
  };

  const handleEmail = (email) => {
    if (!email) {
      showToast('No email on file', 'warning');
      return;
    }
    Linking.openURL(`mailto:${email}`);
  };

  const getDefaultBranchIds = () => {
    if (branches.length === 1) return [branches[0].id];
    const defaults = branches.filter((b) => b.isDefault).map((b) => b.id);
    return defaults.length > 0 ? defaults : branches.length > 0 ? [branches[0].id] : [];
  };

  const openAddModal = () => {
    setForm({
      fullName: '',
      username: '',
      password: '',
      role: assignableRoles.includes('STAFF') ? 'STAFF' : assignableRoles[0] || 'STAFF',
      phone: '',
      email: '',
      branchIds: getDefaultBranchIds(),
    });
    setIsAddModalOpen(true);
  };

  const openEditModal = (staffMember) => {
    setSelectedStaff(null);
    setEditingStaff(staffMember);
    setForm({
      fullName: staffMember.fullName || '',
      username: staffMember.username || '',
      password: '',
      role: (staffMember.role || 'STAFF').toUpperCase(),
      phone: staffMember.phone || '',
      email: staffMember.email || '',
      branchIds:
        Array.isArray(staffMember.branchIds) && staffMember.branchIds.length > 0
          ? staffMember.branchIds
          : branches.length === 1
          ? [branches[0].id]
          : [],
    });
  };

  const toggleBranch = (branchId) => {
    setForm((prev) => {
      const exists = prev.branchIds.includes(branchId);
      return {
        ...prev,
        branchIds: exists
          ? prev.branchIds.filter((id) => id !== branchId)
          : [...prev.branchIds, branchId],
      };
    });
  };

  const handleAddStaff = async () => {
    const cleanFullName = form.fullName.trim();
    const cleanUsername = form.username.trim();
    if (!cleanFullName || !cleanUsername || !form.password) {
      showToast('Name, username, and password are required', 'error');
      return;
    }
    if (cleanUsername.length < 3 || cleanUsername.length > 50 || /[@\s]/.test(cleanUsername)) {
      showToast('Username must be 3-50 characters and cannot contain @ or spaces', 'error');
      return;
    }
    const pwdErr = validateStaffPassword(form.password);
    if (pwdErr) {
      showToast(pwdErr, 'error');
      return;
    }

    setIsSubmitting(true);
    try {
      const payload = {
        fullName: cleanFullName,
        username: cleanUsername,
        password: form.password,
        role: form.role,
        phone: form.phone.trim() || null,
        email: form.email.trim() || null,
        branchIds: form.branchIds,
      };
      const res = await api.post('/api/staff', payload);
      if (res.ok) {
        showToast('Staff member added successfully!', 'success');
        setIsAddModalOpen(false);
        fetchStaff();
      } else {
        showToast(
          api.extractErrorMessage(
            res.data,
            res.status === 409
              ? 'Username or email already taken'
              : res.status === 403
              ? 'Insufficient permissions to add staff'
              : 'Failed to add staff member'
          ),
          'error'
        );
      }
    } catch (_) {
      showToast('Network error while creating staff', 'error');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleUpdateStaff = async () => {
    if (!editingStaff) return;
    if (form.password) {
      const pwdErr = validateStaffPassword(form.password);
      if (pwdErr) {
        showToast(pwdErr, 'error');
        return;
      }
    }

    setIsSubmitting(true);
    try {
      const payload = {
        fullName: form.fullName.trim(),
        phone: form.phone.trim() || null,
        email: form.email.trim() || null,
        branchIds: form.branchIds,
      };
      if (assignableRoles.includes(form.role)) {
        payload.role = form.role;
      }
      if (form.password) {
        payload.password = form.password;
      }

      const res = await api.put(`/api/staff/${editingStaff.id}`, payload);
      if (res.ok) {
        showToast('Staff details updated', 'success');
        setEditingStaff(null);
        fetchStaff();
      } else {
        showToast(
          api.extractErrorMessage(
            res.data,
            res.status === 409
              ? 'Username or email already taken'
              : res.status === 403
              ? 'Insufficient permissions to modify this user'
              : 'Failed to update staff member'
          ),
          'error'
        );
      }
    } catch (_) {
      showToast('Network error while updating staff', 'error');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleResetPassword = async () => {
    if (!resetPwdTarget) return;
    if (newPassword !== confirmNewPassword) {
      showToast('Passwords do not match', 'error');
      return;
    }
    const pwdErr = validateStaffPassword(newPassword);
    if (pwdErr) {
      showToast(pwdErr, 'error');
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await api.put(`/api/staff/${resetPwdTarget.id}`, {
        password: newPassword,
      });
      if (res.ok) {
        showToast('Password updated successfully', 'success');
        setResetPwdTarget(null);
        setNewPassword('');
        setConfirmNewPassword('');
      } else {
        showToast(
          api.extractErrorMessage(res.data, 'Failed to reset password'),
          'error'
        );
      }
    } catch (_) {
      showToast('Network error while resetting password', 'error');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleArchiveOrDelete = (target) => {
    const isArchivedView = viewMode === 'archived';
    const label = target.fullName || target.username;
    Alert.alert(
      isArchivedView ? 'Permanently Delete Staff' : 'Archive Staff Member',
      isArchivedView
        ? `Permanently delete "${label}"? This action cannot be undone.`
        : `Archive "${label}"? They will lose access immediately and can be restored later.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: isArchivedView ? 'Delete Permanently' : 'Archive',
          style: 'destructive',
          onPress: async () => {
            try {
              const res = await api.delete(`/api/staff/${target.id}`);
              if (res.ok) {
                showToast(
                  isArchivedView ? 'Staff permanently deleted' : 'Staff member archived',
                  'success'
                );
                setSelectedStaff(null);
                fetchStaff();
              } else {
                showToast(
                  api.extractErrorMessage(res.data, 'Failed to process request'),
                  'error'
                );
              }
            } catch (_) {
              showToast('Network error while updating staff', 'error');
            }
          },
        },
      ]
    );
  };

  const handleRestoreStaff = (target) => {
    const label = target.fullName || target.username;
    Alert.alert(
      'Restore Staff Member',
      `Reactivate "${label}"?`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Restore',
          onPress: async () => {
            try {
              const res = await api.post(`/api/staff/${target.id}/restore`, {});
              if (res.ok) {
                showToast('Staff member restored', 'success');
                setSelectedStaff(null);
                fetchStaff();
              } else {
                showToast(
                  api.extractErrorMessage(res.data, 'Failed to restore staff member'),
                  'error'
                );
              }
            } catch (_) {
              showToast('Network error while restoring staff', 'error');
            }
          },
        },
      ]
    );
  };

  const getRoleBadge = (role) => {
    const r = (role || 'STAFF').toUpperCase();
    if (r === 'OWNER') return <Badge label="Owner" type="primary" size="sm" />;
    if (r === 'MANAGER') return <Badge label="Manager" type="info" size="sm" />;
    return <Badge label="Staff" type="warning" size="sm" />;
  };

  const getBranchNames = (branchIds) => {
    if (!Array.isArray(branchIds) || branchIds.length === 0) return [];
    return branches.filter((b) => branchIds.includes(b.id));
  };

  const renderStaffItem = ({ item }) => {
    const name = item.fullName || item.name || item.username || 'Staff';
    const initials = name
      .split(' ')
      .map((w) => w[0])
      .join('')
      .slice(0, 2)
      .toUpperCase();
    const isArchived = item.isActive === false || viewMode === 'archived';
    const itemBranches = getBranchNames(item.branchIds);

    return (
      <TouchableOpacity
        activeOpacity={0.8}
        testID={`staff-card-${item.username}`}
        onPress={() => setSelectedStaff(item)}
        style={[
          styles.card,
          {
            backgroundColor: theme.colors.card,
            borderColor: theme.colors.cardBorder,
          },
        ]}
      >
        <View style={styles.cardHeader}>
          <View style={styles.avatar}>
            <Text style={styles.avatarText}>{initials}</Text>
          </View>

          <View style={styles.infoCol}>
            <Text style={[styles.name, { color: theme.colors.text }]} numberOfLines={1}>
              {name}
            </Text>
            <Text style={[styles.username, { color: theme.colors.textDim }]}>
              @{item.username || 'user'}
            </Text>
          </View>

          <View style={styles.badgeCol}>{getRoleBadge(item.role)}</View>
        </View>

        {itemBranches.length > 0 && (
          <View style={styles.branchTagsRow}>
            {itemBranches.map((b) => (
              <View
                key={b.id}
                style={[styles.branchTag, { backgroundColor: theme.colors.surfaceElevated, borderColor: theme.colors.border }]}
              >
                <Text style={[styles.branchTagText, { color: theme.colors.textMuted }]}>
                  {b.gymName || b.displayName || b.name}
                </Text>
              </View>
            ))}
          </View>
        )}

        <View style={[styles.divider, { backgroundColor: theme.colors.border }]} />

        <View style={styles.cardFooter}>
          <Text style={[styles.statusText, { color: isArchived ? colors.danger : colors.success }]}>
            {isArchived ? '● Archived' : '● Active'}
          </Text>

          <View style={styles.actionsRow}>
            {item.phone ? (
              <TouchableOpacity
                onPress={() => handleCall(item.phone)}
                style={[styles.actionBtn, { backgroundColor: `${colors.info}15` }]}
                accessibilityLabel="Call Staff"
              >
                <Ionicons name="call" size={16} color={colors.info} />
              </TouchableOpacity>
            ) : null}

            {item.email ? (
              <TouchableOpacity
                onPress={() => handleEmail(item.email)}
                style={[styles.actionBtn, { backgroundColor: `${colors.primary}15` }]}
                accessibilityLabel="Email Staff"
              >
                <Ionicons name="mail" size={16} color={colors.primary} />
              </TouchableOpacity>
            ) : null}

            <TouchableOpacity
              onPress={() => setSelectedStaff(item)}
              style={[styles.actionBtn, { backgroundColor: theme.colors.surfaceElevated }]}
            >
              <Ionicons name="chevron-forward" size={16} color={theme.colors.textMuted} />
            </TouchableOpacity>
          </View>
        </View>
      </TouchableOpacity>
    );
  };

  const renderBranchSelector = () => {
    if (branches.length === 0) return null;
    return (
      <View style={{ marginBottom: 16 }}>
        <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>Branch Access</Text>
        <View style={styles.branchSelectWrap}>
          {branches.map((b) => {
            const selected = form.branchIds.includes(b.id);
            return (
              <TouchableOpacity
                key={b.id}
                onPress={() => toggleBranch(b.id)}
                style={[
                  styles.branchChip,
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
                  style={{ marginRight: 6 }}
                />
                <Text
                  style={[
                    styles.branchChipText,
                    { color: selected ? colors.primary : theme.colors.text },
                  ]}
                >
                  {b.gymName || b.displayName || b.name || 'Default Branch'}
                </Text>
              </TouchableOpacity>
            );
          })}
        </View>
      </View>
    );
  };

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <Header
        title="Staff Team"
        onOpenDrawer={() => setIsDrawerOpen(true)}
        rightAction={
          !forbidden && isOwner ? (
            <TouchableOpacity
              testID="staff-add-btn"
              onPress={openAddModal}
              style={styles.headerAddBtn}
              activeOpacity={0.8}
              accessibilityLabel="Add Staff Member"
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
        currentRoute="Staff"
      />

      {forbidden ? (
        <AccessDenied detail={forbiddenDetail} />
      ) : (
        <>
          {/* Active / Archived View Mode Tabs */}
          <View
            style={[
              styles.segmentRow,
              { backgroundColor: theme.colors.surface, borderBottomColor: theme.colors.border },
            ]}
          >
            {[
              { id: 'active', label: 'Active Staff' },
              { id: 'archived', label: 'Archived' },
            ].map((tab) => {
              const active = viewMode === tab.id;
              return (
                <TouchableOpacity
                  key={tab.id}
                  testID={`staff-tab-${tab.id}`}
                  onPress={() => setViewMode(tab.id)}
                  style={[
                    styles.segmentBtn,
                    active && {
                      backgroundColor: colors.primaryMuted,
                      borderColor: colors.primary,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.segmentText,
                      {
                        color: active ? colors.primary : theme.colors.textMuted,
                        fontWeight: active ? '700' : '500',
                      },
                    ]}
                  >
                    {tab.label}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>

          {/* Search & Role Filters */}
          <View style={styles.searchSection}>
            <Input
              testID="staff-search-input"
              placeholder="Search staff by name, username, phone..."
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

            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.filterScroll}>
              {['ALL', 'OWNER', 'MANAGER', 'STAFF'].map((role) => {
                const isActive = roleFilter === role;
                return (
                  <TouchableOpacity
                    key={role}
                    onPress={() => setRoleFilter(role)}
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
                      {role}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </ScrollView>
          </View>

          <FlatList
            data={filteredStaff}
            keyExtractor={(item, index) => item.id?.toString() || index.toString()}
            renderItem={renderStaffItem}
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
                  <Ionicons name="people-outline" size={48} color={theme.colors.textDim} />
                  <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>
                    {viewMode === 'archived' ? 'No archived staff' : 'No staff found'}
                  </Text>
                  <Text style={[styles.emptySubtitle, { color: theme.colors.textDim }]}>
                    {viewMode === 'active' && isOwner
                      ? 'Tap + to onboard a team member'
                      : 'No matching staff members'}
                  </Text>
                </View>
              ) : (
                <View style={{ paddingVertical: 40 }}>
                  <ActivityIndicator size="large" color={colors.primary} />
                </View>
              )
            }
          />

          {/* Staff Details Modal */}
          <Modal
            visible={!!selectedStaff}
            onClose={() => setSelectedStaff(null)}
            title={selectedStaff?.fullName || selectedStaff?.username}
            subtitle={selectedStaff?.role || 'Staff Member'}
          >
            {selectedStaff && (
              <View style={styles.modalContent}>
                <View style={styles.detailRow}>
                  <Text style={[styles.detailLabel, { color: theme.colors.textDim }]}>Username</Text>
                  <Text style={[styles.detailValue, { color: theme.colors.text }]}>
                    @{selectedStaff.username}
                  </Text>
                </View>
                <View style={styles.detailRow}>
                  <Text style={[styles.detailLabel, { color: theme.colors.textDim }]}>Role</Text>
                  {getRoleBadge(selectedStaff.role)}
                </View>
                {selectedStaff.phone ? (
                  <View style={styles.detailRow}>
                    <Text style={[styles.detailLabel, { color: theme.colors.textDim }]}>Phone</Text>
                    <Text style={[styles.detailValue, { color: theme.colors.text }]}>
                      {selectedStaff.phone}
                    </Text>
                  </View>
                ) : null}
                {selectedStaff.email ? (
                  <View style={styles.detailRow}>
                    <Text style={[styles.detailLabel, { color: theme.colors.textDim }]}>Email</Text>
                    <Text style={[styles.detailValue, { color: theme.colors.text }]}>
                      {selectedStaff.email}
                    </Text>
                  </View>
                ) : null}
                {getBranchNames(selectedStaff.branchIds).length > 0 ? (
                  <View style={[styles.detailRow, { alignItems: 'flex-start' }]}>
                    <Text style={[styles.detailLabel, { color: theme.colors.textDim }]}>Branches</Text>
                    <View style={styles.detailBranchList}>
                      {getBranchNames(selectedStaff.branchIds).map((b) => (
                        <Text key={b.id} style={[styles.detailValue, { color: theme.colors.text }]}>
                          {b.gymName || b.displayName || b.name}
                        </Text>
                      ))}
                    </View>
                  </View>
                ) : null}

                {(selectedStaff.phone || selectedStaff.email) && (
                  <View style={styles.modalActions}>
                    {selectedStaff.phone ? (
                      <Button
                        title="Call"
                        variant="outline"
                        icon={<Ionicons name="call" size={16} color={theme.colors.text} />}
                        onPress={() => handleCall(selectedStaff.phone)}
                        style={{ flex: 1, marginRight: selectedStaff.email ? 8 : 0 }}
                      />
                    ) : null}
                    {selectedStaff.email ? (
                      <Button
                        title="Email"
                        variant="outline"
                        icon={<Ionicons name="mail" size={16} color={theme.colors.text} />}
                        onPress={() => handleEmail(selectedStaff.email)}
                        style={{ flex: 1 }}
                      />
                    ) : null}
                  </View>
                )}

                {viewMode === 'active' && canModifyTarget(selectedStaff) && (
                  <View style={styles.managementActions}>
                    <Button
                      title="Edit Details & Role"
                      variant="primary"
                      icon={<Ionicons name="create-outline" size={16} color="#fff" />}
                      onPress={() => openEditModal(selectedStaff)}
                    />
                    <Button
                      title="Reset Password"
                      variant="secondary"
                      icon={<Ionicons name="key-outline" size={16} color={theme.colors.text} />}
                      onPress={() => {
                        setResetPwdTarget(selectedStaff);
                        setNewPassword('');
                        setConfirmNewPassword('');
                        setSelectedStaff(null);
                      }}
                    />
                    {isOwner && (
                      <Button
                        testID="staff-archive-btn"
                        title="Archive Staff"
                        variant="danger"
                        icon={<Ionicons name="archive-outline" size={16} color="#fff" />}
                        onPress={() => handleArchiveOrDelete(selectedStaff)}
                      />
                    )}
                  </View>
                )}

                {viewMode === 'archived' && isOwner && canModifyTarget(selectedStaff) && (
                  <View style={styles.managementActions}>
                    <Button
                      testID="staff-restore-btn"
                      title="Restore Staff"
                      variant="primary"
                      icon={<Ionicons name="refresh-outline" size={16} color="#fff" />}
                      onPress={() => handleRestoreStaff(selectedStaff)}
                    />
                    <Button
                      title="Delete Permanently"
                      variant="danger"
                      icon={<Ionicons name="trash-outline" size={16} color="#fff" />}
                      onPress={() => handleArchiveOrDelete(selectedStaff)}
                    />
                  </View>
                )}
              </View>
            )}
          </Modal>

          {/* Add Staff Modal (OWNER only) */}
          <Modal
            visible={isAddModalOpen}
            onClose={() => setIsAddModalOpen(false)}
            isDirty={!!(form.fullName || form.username || form.password || form.phone || form.email)}
            title="Add Staff Member"
            subtitle="Onboard a new staff member or manager"
          >
            <View style={styles.modalForm}>
              <Input
                testID="add-staff-fullname-input"
                label="Full Name"
                placeholder="e.g. Alex Smith"
                value={form.fullName}
                onChangeText={(t) => setForm((p) => ({ ...p, fullName: t }))}
                required
              />

              <Input
                testID="add-staff-username-input"
                label="Username"
                placeholder="e.g. alex_staff"
                autoCapitalize="none"
                value={form.username}
                onChangeText={(t) =>
                  setForm((p) => ({ ...p, username: t.replace(/[@\s]/g, '') }))
                }
                required
              />

              <Input
                testID="add-staff-password-input"
                label="Password"
                placeholder="Min 8 chars, 1 uppercase, 1 digit"
                secureTextEntry
                autoCapitalize="none"
                value={form.password}
                onChangeText={(t) => setForm((p) => ({ ...p, password: t }))}
                required
              />

              <View style={{ marginBottom: 16 }}>
                <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>Role</Text>
                <View style={styles.rolePickerRow}>
                  {assignableRoles.map((role) => (
                    <TouchableOpacity
                      key={role}
                      testID={`add-staff-role-${role.toLowerCase()}`}
                      onPress={() => setForm((p) => ({ ...p, role }))}
                      style={[
                        styles.rolePill,
                        {
                          backgroundColor:
                            form.role === role ? colors.primary : theme.colors.surfaceElevated,
                          borderColor:
                            form.role === role ? colors.primary : theme.colors.border,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.rolePillText,
                          {
                            color: form.role === role ? '#fff' : theme.colors.text,
                            fontWeight: form.role === role ? '700' : '500',
                          },
                        ]}
                      >
                        {role}
                      </Text>
                    </TouchableOpacity>
                  ))}
                </View>
              </View>

              <Input
                testID="add-staff-phone-input"
                label="Phone"
                placeholder="10-digit phone"
                keyboardType="phone-pad"
                value={form.phone}
                onChangeText={(t) => setForm((p) => ({ ...p, phone: t }))}
              />

              <Input
                testID="add-staff-email-input"
                label="Email"
                placeholder="alex@gym.com"
                keyboardType="email-address"
                autoCapitalize="none"
                value={form.email}
                onChangeText={(t) => setForm((p) => ({ ...p, email: t }))}
              />

              {renderBranchSelector()}

              <Button
                testID="add-staff-submit-btn"
                title="Create Staff Account"
                loading={isSubmitting}
                onPress={handleAddStaff}
                style={{ marginTop: 12 }}
              />
            </View>
          </Modal>

          {/* Edit Staff Modal */}
          <Modal
            visible={!!editingStaff}
            onClose={() => setEditingStaff(null)}
            isDirty={
              !!editingStaff &&
              (form.fullName !== (editingStaff.fullName || '') ||
                form.phone !== (editingStaff.phone || '') ||
                form.email !== (editingStaff.email || '') ||
                form.role !== (editingStaff.role || 'STAFF').toUpperCase() ||
                !!form.password)
            }
            title="Edit Staff"
            subtitle={editingStaff ? `@${editingStaff.username}` : ''}
          >
            {editingStaff && (
              <View style={styles.modalForm}>
                <Input
                  label="Full Name"
                  placeholder="Full name"
                  value={form.fullName}
                  onChangeText={(t) => setForm((p) => ({ ...p, fullName: t }))}
                />

                <Input
                  label="Phone"
                  placeholder="10-digit phone"
                  keyboardType="phone-pad"
                  value={form.phone}
                  onChangeText={(t) => setForm((p) => ({ ...p, phone: t }))}
                />

                <Input
                  label="Email"
                  placeholder="email@gym.com"
                  keyboardType="email-address"
                  autoCapitalize="none"
                  value={form.email}
                  onChangeText={(t) => setForm((p) => ({ ...p, email: t }))}
                />

                {assignableRoles.length > 0 && (
                  <View style={{ marginBottom: 16 }}>
                    <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>Role</Text>
                    <View style={styles.rolePickerRow}>
                      {assignableRoles.map((role) => (
                        <TouchableOpacity
                          key={role}
                          onPress={() => setForm((p) => ({ ...p, role }))}
                          style={[
                            styles.rolePill,
                            {
                              backgroundColor:
                                form.role === role ? colors.primary : theme.colors.surfaceElevated,
                              borderColor:
                                form.role === role ? colors.primary : theme.colors.border,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              styles.rolePillText,
                              {
                                color: form.role === role ? '#fff' : theme.colors.text,
                                fontWeight: form.role === role ? '700' : '500',
                              },
                            ]}
                          >
                            {role}
                          </Text>
                        </TouchableOpacity>
                      ))}
                    </View>
                  </View>
                )}

                {renderBranchSelector()}

                <Input
                  label="New Password (Optional)"
                  placeholder="Leave blank to keep current"
                  secureTextEntry
                  autoCapitalize="none"
                  hint="8+ chars, 1 uppercase, 1 digit"
                  value={form.password}
                  onChangeText={(t) => setForm((p) => ({ ...p, password: t }))}
                />

                <Button
                  title="Save Changes"
                  loading={isSubmitting}
                  onPress={handleUpdateStaff}
                  style={{ marginTop: 8 }}
                />
              </View>
            )}
          </Modal>

          {/* Reset Password Modal */}
          <Modal
            visible={!!resetPwdTarget}
            onClose={() => setResetPwdTarget(null)}
            isDirty={!!(newPassword || confirmNewPassword)}
            title="Reset Password"
            subtitle={resetPwdTarget ? `@${resetPwdTarget.username}` : ''}
          >
            {resetPwdTarget && (
              <View style={styles.modalForm}>
                <Input
                  label="New Password"
                  placeholder="••••••••"
                  secureTextEntry
                  autoCapitalize="none"
                  hint="8+ chars, 1 uppercase, 1 digit"
                  value={newPassword}
                  onChangeText={setNewPassword}
                  required
                />
                <Input
                  label="Confirm Password"
                  placeholder="••••••••"
                  secureTextEntry
                  autoCapitalize="none"
                  value={confirmNewPassword}
                  onChangeText={setConfirmNewPassword}
                  required
                />
                <Button
                  title="Update Password"
                  loading={isSubmitting}
                  onPress={handleResetPassword}
                  style={{ marginTop: 8 }}
                />
              </View>
            )}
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
  segmentRow: {
    flexDirection: 'row',
    padding: 8,
    borderBottomWidth: 1,
    gap: 8,
  },
  segmentBtn: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 9,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: 'transparent',
  },
  segmentText: {
    fontSize: 13,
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
  card: {
    borderRadius: 16,
    padding: 14,
    borderWidth: 1,
    marginBottom: 12,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.1,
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
  infoCol: {
    flex: 1,
  },
  name: {
    fontSize: 15,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  username: {
    fontSize: 12,
    marginTop: 2,
  },
  badgeCol: {
    marginLeft: 8,
  },
  branchTagsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    marginTop: 10,
  },
  branchTag: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
    borderWidth: 1,
  },
  branchTagText: {
    fontSize: 11,
    fontWeight: '600',
  },
  divider: {
    height: 1,
    marginVertical: 10,
  },
  cardFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  statusText: {
    fontSize: 12,
    fontWeight: '600',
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
  },
  modalContent: {
    gap: 12,
  },
  detailRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 6,
  },
  detailLabel: {
    fontSize: 13,
  },
  detailValue: {
    fontSize: 14,
    fontWeight: '600',
  },
  detailBranchList: {
    alignItems: 'flex-end',
    gap: 2,
  },
  modalActions: {
    flexDirection: 'row',
    marginTop: 8,
  },
  managementActions: {
    gap: 10,
    marginTop: 8,
  },
  rankHint: {
    fontSize: 12,
    textAlign: 'center',
    fontStyle: 'italic',
    marginTop: 8,
  },
  modalForm: {
    paddingBottom: 24,
  },
  fieldLabel: {
    fontSize: 13,
    fontWeight: '600',
    marginBottom: 6,
  },
  rolePickerRow: {
    flexDirection: 'row',
    gap: 8,
  },
  rolePill: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1,
  },
  rolePillText: {
    fontSize: 12,
  },
  branchSelectWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  branchChip: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: 1,
  },
  branchChipText: {
    fontSize: 12,
    fontWeight: '600',
  },
});
