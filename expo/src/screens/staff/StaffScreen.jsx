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
import { api } from '../../services/api';
import Header from '../../components/Header';
import Input from '../../components/Input';
import Button from '../../components/Button';
import Badge from '../../components/Badge';
import Modal from '../../components/Modal';
import MobileDrawer from '../../components/MobileDrawer';
import { colors } from '../../theme/colors';

export default function StaffScreen({ navigation }) {
  const { theme } = useTheme();
  const { userRole } = useAuth();
  const { showToast } = useToast();

  const [staffList, setStaffList] = useState([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const [roleFilter, setRoleFilter] = useState('ALL'); // 'ALL' | 'TRAINER' | 'MANAGER' | 'STAFF'
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);

  // Modals
  const [selectedStaff, setSelectedStaff] = useState(null);
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);

  // Add staff form
  const [form, setForm] = useState({
    fullName: '',
    username: '',
    password: '',
    role: 'STAFF',
    phone: '',
    email: '',
  });
  const [isSubmitting, setIsSubmitting] = useState(false);

  const fetchStaff = useCallback(async () => {
    try {
      setLoading(true);
      const res = await api.get('/api/staff');
      if (res.ok && res.data) {
        const list = Array.isArray(res.data) ? res.data : res.data.data || [];
        setStaffList(list);
      } else {
        setStaffList([]);
      }
    } catch (e) {
      showToast('Failed to load staff list', 'error');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [showToast]);

  useEffect(() => {
    fetchStaff();
  }, [fetchStaff]);

  const onRefresh = () => {
    setRefreshing(true);
    fetchStaff();
  };

  const filteredStaff = useMemo(() => {
    return staffList.filter((s) => {
      const name = (s.fullName || s.name || s.username || '').toLowerCase();
      const user = (s.username || '').toLowerCase();
      const term = searchTerm.toLowerCase().trim();
      const matchesSearch = !term || name.includes(term) || user.includes(term);

      const r = (s.role || 'STAFF').toUpperCase();
      const matchesRole =
        roleFilter === 'ALL' ||
        (roleFilter === 'TRAINER' && r.includes('TRAIN')) ||
        (roleFilter === 'MANAGER' && r.includes('MAN')) ||
        (roleFilter === 'STAFF' && (r === 'STAFF' || r.includes('FRONT')));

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

  const handleAddStaff = async () => {
    const cleanFullName = form.fullName.trim();
    const cleanUsername = form.username.trim();
    if (!cleanFullName || !cleanUsername || !form.password.trim()) {
      showToast('Name, username, and password are required', 'error');
      return;
    }
    if (/[@\s]/.test(cleanUsername)) {
      showToast('Username cannot contain @ or spaces', 'error');
      return;
    }
    if (form.password.length < 6) {
      showToast('Password must be at least 6 characters', 'error');
      return;
    }

    setIsSubmitting(true);
    try {
      const payload = {
        ...form,
        fullName: cleanFullName,
        username: cleanUsername,
        email: form.email.trim() || null,
      };
      const res = await api.post('/api/staff', payload);
      if (res.ok) {
        showToast('Staff member added successfully!', 'success');
        setIsAddModalOpen(false);
        setForm({
          fullName: '',
          username: '',
          password: '',
          role: 'STAFF',
          phone: '',
          email: '',
        });
        fetchStaff();
      } else {
        const detail =
          typeof res.data?.detail === 'string'
            ? res.data.detail
            : res.error || 'Failed to add staff member';
        showToast(detail, 'error');
      }
    } catch (e) {
      showToast('Network error while creating staff', 'error');
    } finally {
      setIsSubmitting(false);
    }
  };

  const getRoleBadge = (role) => {
    const r = (role || 'STAFF').toUpperCase();
    if (r === 'OWNER') return <Badge label="Owner" type="primary" size="sm" />;
    if (r === 'MANAGER') return <Badge label="Manager" type="info" size="sm" />;
    if (r.includes('TRAIN')) return <Badge label="Trainer" type="success" size="sm" />;
    return <Badge label="Staff" type="warning" size="sm" />;
  };

  const renderStaffItem = ({ item }) => {
    const name = item.fullName || item.name || item.username || 'Staff';
    const initials = name
      .split(' ')
      .map((w) => w[0])
      .join('')
      .slice(0, 2)
      .toUpperCase();

    return (
      <TouchableOpacity
        activeOpacity={0.8}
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

        <View style={[styles.divider, { backgroundColor: theme.colors.border }]} />

        <View style={styles.cardFooter}>
          <Text style={[styles.statusText, { color: colors.success }]}>● Active</Text>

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

  const isOwnerOrManager = userRole === 'OWNER' || userRole === 'MANAGER';

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <Header
        title="Staff Team"
        onOpenDrawer={() => setIsDrawerOpen(true)}
        rightAction={
          isOwnerOrManager ? (
            <TouchableOpacity
              onPress={() => setIsAddModalOpen(true)}
              style={styles.headerAddBtn}
              activeOpacity={0.8}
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

      {/* Search & Filters */}
      <View style={styles.searchSection}>
        <Input
          placeholder="Search staff by name or role..."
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
          {['ALL', 'MANAGER', 'TRAINER', 'STAFF'].map((role) => {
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
              <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>No staff found</Text>
              <Text style={[styles.emptySubtitle, { color: theme.colors.textDim }]}>
                {isOwnerOrManager ? 'Tap + to onboard a team member' : 'No staff members listed'}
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
              <Text style={[styles.detailValue, { color: theme.colors.text }]}>@{selectedStaff.username}</Text>
            </View>
            <View style={styles.detailRow}>
              <Text style={[styles.detailLabel, { color: theme.colors.textDim }]}>Role</Text>
              {getRoleBadge(selectedStaff.role)}
            </View>
            {selectedStaff.phone ? (
              <View style={styles.detailRow}>
                <Text style={[styles.detailLabel, { color: theme.colors.textDim }]}>Phone</Text>
                <Text style={[styles.detailValue, { color: theme.colors.text }]}>{selectedStaff.phone}</Text>
              </View>
            ) : null}
            {selectedStaff.email ? (
              <View style={styles.detailRow}>
                <Text style={[styles.detailLabel, { color: theme.colors.textDim }]}>Email</Text>
                <Text style={[styles.detailValue, { color: theme.colors.text }]}>{selectedStaff.email}</Text>
              </View>
            ) : null}

            <View style={styles.modalActions}>
              {selectedStaff.phone ? (
                <Button
                  title="Call"
                  variant="outline"
                  icon={<Ionicons name="call" size={16} color={theme.colors.text} />}
                  onPress={() => handleCall(selectedStaff.phone)}
                  style={{ flex: 1, marginRight: 8 }}
                />
              ) : null}
              {selectedStaff.email ? (
                <Button
                  title="Email"
                  variant="primary"
                  icon={<Ionicons name="mail" size={16} color="#fff" />}
                  onPress={() => handleEmail(selectedStaff.email)}
                  style={{ flex: 1 }}
                />
              ) : null}
            </View>
          </View>
        )}
      </Modal>

      {/* Add Staff Modal */}
      <Modal
        visible={isAddModalOpen}
        onClose={() => setIsAddModalOpen(false)}
        title="Add Staff Member"
        subtitle="Onboard a new trainer or desk manager"
      >
        <View style={styles.modalForm}>
          <Input
            label="Full Name"
            placeholder="e.g. Alex Smith"
            value={form.fullName}
            onChangeText={(t) => setForm((p) => ({ ...p, fullName: t }))}
            required
          />

          <Input
            label="Username"
            placeholder="e.g. alex_trainer"
            autoCapitalize="none"
            value={form.username}
            onChangeText={(t) =>
              setForm((p) => ({ ...p, username: t.replace(/[@\s]/g, '') }))
            }
            required
          />

          <Input
            label="Password"
            placeholder="Min 6 characters"
            secureTextEntry
            value={form.password}
            onChangeText={(t) => setForm((p) => ({ ...p, password: t }))}
            required
          />

          <View style={{ marginBottom: 16 }}>
            <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>Role</Text>
            <View style={styles.rolePickerRow}>
              {['STAFF', 'TRAINER', 'MANAGER'].map((role) => (
                <TouchableOpacity
                  key={role}
                  onPress={() => setForm((p) => ({ ...p, role }))}
                  style={[
                    styles.rolePill,
                    {
                      backgroundColor: form.role === role ? colors.primary : theme.colors.surfaceElevated,
                      borderColor: form.role === role ? colors.primary : theme.colors.border,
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
            label="Phone"
            placeholder="10-digit phone"
            keyboardType="phone-pad"
            value={form.phone}
            onChangeText={(t) => setForm((p) => ({ ...p, phone: t }))}
          />

          <Input
            label="Email"
            placeholder="alex@gym.com"
            keyboardType="email-address"
            autoCapitalize="none"
            value={form.email}
            onChangeText={(t) => setForm((p) => ({ ...p, email: t }))}
          />

          <Button
            title="Create Staff Account"
            loading={isSubmitting}
            onPress={handleAddStaff}
            style={{ marginTop: 8 }}
          />
        </View>
      </Modal>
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
  modalActions: {
    flexDirection: 'row',
    marginTop: 16,
  },
  modalForm: {
    paddingBottom: 8,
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
});
