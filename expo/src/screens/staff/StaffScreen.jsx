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
  Image,
} from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import * as DocumentPicker from 'expo-document-picker';
import { Ionicons } from '@expo/vector-icons';
import { format } from 'date-fns';
import { useTheme } from '../../context/ThemeContext';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { useSync } from '../../context/SyncContext';
import { api, isDeviceOnline } from '../../services/api';
import Header from '../../components/Header';
import Input from '../../components/Input';
import DateField from '../../components/DateField';
import SelectField from '../../components/SelectField';
import PhotoPicker from '../../components/PhotoPicker';
import Button from '../../components/Button';
import Badge from '../../components/Badge';
import Modal from '../../components/Modal';
import MobileDrawer from '../../components/MobileDrawer';
import AccessDenied from '../../components/AccessDenied';
import { colors } from '../../theme/colors';

const ROLE_RANK = { OWNER: 3, MANAGER: 2, STAFF: 1 };
const ALL_ROLES = ['STAFF', 'MANAGER', 'OWNER'];
const ROLE_LABELS = {
  STAFF: 'Standard Staff',
  MANAGER: 'Manager (Admin)',
  OWNER: 'Co-Owner',
};

const GENDER_OPTIONS = [
  { label: 'Male', value: 'Male' },
  { label: 'Female', value: 'Female' },
  { label: 'Other', value: 'Other' },
];

const DOCUMENT_TYPE_OPTIONS = [
  { label: 'Aadhaar Card', value: 'Aadhaar' },
  { label: 'PAN Card', value: 'PAN' },
  { label: 'Voter ID', value: 'Voter ID' },
  { label: 'Passport', value: 'Passport' },
];

const getTodayIso = () => format(new Date(), 'yyyy-MM-dd');

const EMPTY_FORM = () => ({
  fullName: '',
  username: '',
  password: '',
  role: 'STAFF',
  phone: '',
  email: '',
  gender: 'Male',
  dob: '',
  joiningDate: getTodayIso(),
  address: '',
  documentType: 'Aadhaar',
  documentNumber: '',
  branchIds: [],
});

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

function StaffAvatar({ uri, name, size = 44, radius = 14 }) {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [uri]);

  const safeName = typeof name === 'string' && name.trim() ? name.trim() : '?';
  const initials =
    safeName
      .split(/\s+/)
      .filter(Boolean)
      .map((w) => w[0])
      .join('')
      .slice(0, 2)
      .toUpperCase() || '?';

  if (uri && !failed) {
    return (
      <Image
        source={{ uri }}
        style={{
          width: size,
          height: size,
          borderRadius: radius,
          marginRight: 12,
          backgroundColor: `${colors.primary}20`,
        }}
        resizeMode="cover"
        onError={() => setFailed(true)}
      />
    );
  }

  return (
    <View
      style={[
        styles.avatar,
        { width: size, height: size, borderRadius: radius },
      ]}
    >
      <Text style={styles.avatarText}>{initials}</Text>
    </View>
  );
}

export default function StaffScreen({ navigation }) {
  const { theme } = useTheme();
  const { userRole, isPrimaryOwner, userId, currentUser } = useAuth();
  const { showToast } = useToast();
  const { isOnline } = useSync();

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

  // Bulk selection (OWNER only)
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState([]);

  // Modals
  const [selectedStaff, setSelectedStaff] = useState(null);
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [editingStaff, setEditingStaff] = useState(null);
  const [resetPwdTarget, setResetPwdTarget] = useState(null);
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');

  // Add / Edit form
  const [form, setForm] = useState(EMPTY_FORM);
  const [initialEditForm, setInitialEditForm] = useState(null);
  const [photoAsset, setPhotoAsset] = useState(null);
  const [photoPreview, setPhotoPreview] = useState(null);
  const [docAsset, setDocAsset] = useState(null);
  const [docName, setDocName] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [mediaBusy, setMediaBusy] = useState(false);

  const isOwner = userRole === 'OWNER';
  const isManager = userRole === 'MANAGER';
  const callerIsPrimaryOwner = Boolean(isPrimaryOwner);

  const isOwnRow = useCallback(
    (target) => {
      if (!target) return false;
      if (target.isPrimaryOwner) return callerIsPrimaryOwner;
      if (userId != null && String(target.id) === String(userId)) return true;
      if (currentUser?.username && target.username === currentUser.username) return true;
      return false;
    },
    [callerIsPrimaryOwner, currentUser?.username, userId]
  );

  const canModifyTarget = useCallback(
    (target) => {
      if (!target || target.isPrimaryOwner || isOwnRow(target)) return false;
      if (callerIsPrimaryOwner) return true;
      const callerRank = ROLE_RANK[userRole] || 0;
      const targetRank = ROLE_RANK[(target.role || 'STAFF').toUpperCase()] || 0;
      return targetRank < callerRank;
    },
    [callerIsPrimaryOwner, isOwnRow, userRole]
  );

  // Match backend/routers/staff.py _assert_staff_authz:
  // Primary gym OWNER (token without userId) can assign STAFF, MANAGER, and OWNER (Co-Owner).
  // Any other caller (co-OWNER / MANAGER) can only assign roles strictly below their own rank.
  const assignableRoles = useMemo(() => {
    if (callerIsPrimaryOwner) return ALL_ROLES;
    const callerRank = ROLE_RANK[userRole] || 0;
    return ALL_ROLES.filter((r) => (ROLE_RANK[r] || 0) < callerRank);
  }, [callerIsPrimaryOwner, userRole]);

  const canAddStaff = (isOwner || isManager) && assignableRoles.length > 0;

  const ensureOnline = useCallback(async () => {
    const online = await isDeviceOnline();
    if (!online) {
      showToast('You are offline. Staff changes require an internet connection.', 'error');
      return false;
    }
    return true;
  }, [showToast]);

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
      const endpoint =
        viewMode === 'archived' ? '/api/staff?archived=true' : '/api/staff?includeOwner=true';
      const res = await api.get(endpoint, { skipOfflineQueue: true });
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
      const res = await api.get('/api/branch-details/all', { skipOfflineQueue: true });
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
      const name = String(s.fullName || s.name || s.username || '').toLowerCase();
      const user = String(s.username || '').toLowerCase();
      const phone = String(s.phone || '').toLowerCase();
      const email = String(s.email || '').toLowerCase();
      const term = searchTerm.toLowerCase().trim();
      const matchesSearch =
        !term || name.includes(term) || user.includes(term) || phone.includes(term) || email.includes(term);

      const r = (s.role || 'STAFF').toUpperCase();
      const matchesRole = roleFilter === 'ALL' || r === roleFilter;

      return matchesSearch && matchesRole;
    });
  }, [staffList, searchTerm, roleFilter]);

  const totalStaffCount = useMemo(
    () => staffList.filter((s) => !s.isPrimaryOwner).length,
    [staffList]
  );
  const managerCount = useMemo(
    () => staffList.filter((s) => (s.role || '').toUpperCase() === 'MANAGER').length,
    [staffList]
  );
  const staffCount = useMemo(
    () => staffList.filter((s) => (s.role || '').toUpperCase() === 'STAFF').length,
    [staffList]
  );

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

  const handleViewDocument = (url) => {
    if (!url) return;
    Linking.openURL(url).catch(() =>
      showToast('Could not open document link', 'error')
    );
  };

  const getDefaultBranchIds = () => {
    if (branches.length === 1) return [branches[0].id];
    const defaults = branches.filter((b) => b.isDefault).map((b) => b.id);
    return defaults.length > 0 ? defaults : branches.length > 0 ? [branches[0].id] : [];
  };

  const openAddModal = () => {
    setForm({
      ...EMPTY_FORM(),
      role: assignableRoles.includes('STAFF') ? 'STAFF' : assignableRoles[0] || 'STAFF',
      branchIds: getDefaultBranchIds(),
    });
    setPhotoAsset(null);
    setPhotoPreview(null);
    setDocAsset(null);
    setDocName('');
    setIsAddModalOpen(true);
  };

  const openEditModal = (staffMember) => {
    setSelectedStaff(null);
    const mapped = {
      fullName: staffMember.fullName || '',
      username: staffMember.username || '',
      password: '',
      role: (staffMember.role || 'STAFF').toUpperCase(),
      phone: staffMember.phone || '',
      email: staffMember.email || '',
      gender: staffMember.gender || 'Male',
      dob: staffMember.dob || '',
      joiningDate: staffMember.joiningDate || '',
      address: staffMember.address || '',
      documentType: staffMember.documentType || 'Aadhaar',
      documentNumber: staffMember.documentNumber || '',
      branchIds:
        Array.isArray(staffMember.branchIds) && staffMember.branchIds.length > 0
          ? staffMember.branchIds
          : branches.length === 1
          ? [branches[0].id]
          : [],
    };
    setEditingStaff(staffMember);
    setForm(mapped);
    setInitialEditForm(mapped);
    setPhotoAsset(null);
    setPhotoPreview(staffMember.photoUrl || null);
    setDocAsset(null);
    setDocName(staffMember.documentUrl ? 'Uploaded Document' : '');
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

  // Uploads pending photo/document (multipart, online-only). Returns '' on success or a message.
  const uploadStaffMedia = async (userId) => {
    const failures = [];
    if (photoAsset) {
      const r = await api.uploadFile(
        `/api/staff/${userId}/photo`,
        photoAsset.uri,
        photoAsset.fileName,
        photoAsset.mimeType,
        'file',
        { skipOfflineQueue: true }
      );
      if (!r?.ok) failures.push(`photo upload failed (${api.extractErrorMessage(r?.data, 'error')})`);
    }
    if (docAsset) {
      const r = await api.uploadFile(
        `/api/staff/${userId}/document`,
        docAsset.uri,
        docAsset.fileName,
        docAsset.mimeType,
        'file',
        { skipOfflineQueue: true }
      );
      if (!r?.ok) failures.push(`document upload failed (${api.extractErrorMessage(r?.data, 'error')})`);
    }
    return failures.join('; ');
  };

  const pickDocumentFile = async () => {
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: ['application/pdf', 'image/*'],
        copyToCacheDirectory: true,
        multiple: false,
      });
      if (result.canceled || !result.assets?.[0]?.uri) return;
      const asset = result.assets[0];
      if (asset.size && asset.size > 10 * 1024 * 1024) {
        showToast('File too large. Maximum allowed: 10 MB.', 'error');
        return;
      }
      const name = asset.name || `staff_doc_${Date.now()}`;
      const ext = (name.split('.').pop() || '').toLowerCase();
      const mimeType =
        asset.mimeType ||
        (ext === 'pdf'
          ? 'application/pdf'
          : ext === 'png'
          ? 'image/png'
          : ext === 'webp'
          ? 'image/webp'
          : 'image/jpeg');
      if (!['application/pdf', 'image/jpeg', 'image/png', 'image/webp'].includes(mimeType)) {
        showToast('Unsupported file type. Use PDF, JPG, PNG or WebP.', 'error');
        return;
      }
      setDocAsset({ uri: asset.uri, fileName: name, mimeType });
      setDocName(name);
    } catch (e) {
      showToast(e?.message || 'Could not select document', 'error');
    }
  };

  const pickDocumentImage = async (source) => {
    try {
      const perm =
        source === 'camera'
          ? await ImagePicker.requestCameraPermissionsAsync()
          : await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) {
        Alert.alert(
          'Permission Needed',
          `Please allow ${source === 'camera' ? 'camera' : 'photo library'} access in settings.`
        );
        return;
      }
      const launcher =
        source === 'camera'
          ? ImagePicker.launchCameraAsync
          : ImagePicker.launchImageLibraryAsync;
      const result = await launcher({
        mediaTypes: ['images'],
        quality: 0.8,
      });
      if (result.canceled || !result.assets?.[0]?.uri) return;
      const asset = result.assets[0];
      const ext = (asset.uri.split('?')[0].split('.').pop() || 'jpg').toLowerCase();
      const mimeType =
        asset.mimeType ||
        (ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg');
      const fileName =
        asset.fileName || `staff_doc_${Date.now()}.${ext === 'png' || ext === 'webp' ? ext : 'jpg'}`;
      setDocAsset({ uri: asset.uri, fileName, mimeType });
      setDocName(fileName);
    } catch (e) {
      showToast(e?.message || 'Could not select document', 'error');
    }
  };

  const handleRemovePhoto = () => {
    if (photoAsset) {
      setPhotoAsset(null);
      setPhotoPreview(editingStaff?.photoUrl || null);
      return;
    }
    if (!editingStaff?.photoUrl) {
      setPhotoPreview(null);
      return;
    }
    Alert.alert('Remove Photo', 'Are you sure you want to remove this profile photo?', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Remove',
        style: 'destructive',
        onPress: async () => {
          if (!(await ensureOnline())) return;
          setMediaBusy(true);
          try {
            const res = await api.delete(`/api/staff/${editingStaff.id}/photo`, {
              skipOfflineQueue: true,
            });
            if (res.ok) {
              setPhotoPreview(null);
              setPhotoAsset(null);
              setEditingStaff((prev) => (prev ? { ...prev, photoUrl: null } : prev));
              showToast('Profile photo removed', 'success');
              fetchStaff();
            } else {
              showToast(api.extractErrorMessage(res.data, 'Failed to remove photo'), 'error');
            }
          } catch (_) {
            showToast('Network error while removing photo', 'error');
          } finally {
            setMediaBusy(false);
          }
        },
      },
    ]);
  };

  const handleRemoveDocument = () => {
    if (docAsset) {
      setDocAsset(null);
      setDocName(editingStaff?.documentUrl ? 'Uploaded Document' : '');
      return;
    }
    if (!editingStaff?.documentUrl) {
      setDocName('');
      return;
    }
    Alert.alert('Remove Document', 'Are you sure you want to remove this identity document?', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Remove',
        style: 'destructive',
        onPress: async () => {
          if (!(await ensureOnline())) return;
          setMediaBusy(true);
          try {
            const res = await api.delete(`/api/staff/${editingStaff.id}/document`, {
              skipOfflineQueue: true,
            });
            if (res.ok) {
              setDocName('');
              setDocAsset(null);
              setEditingStaff((prev) => (prev ? { ...prev, documentUrl: null } : prev));
              showToast('Identity document removed', 'success');
              fetchStaff();
            } else {
              showToast(api.extractErrorMessage(res.data, 'Failed to remove document'), 'error');
            }
          } catch (_) {
            showToast('Network error while removing document', 'error');
          } finally {
            setMediaBusy(false);
          }
        },
      },
    ]);
  };

  const handleAddStaff = async () => {
    if (!(await ensureOnline())) return;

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
        gender: form.gender || 'Male',
        dob: form.dob.trim() || null,
        joiningDate: form.joiningDate.trim() || null,
        address: form.address.trim() || null,
        documentType: form.documentType || 'Aadhaar',
        documentNumber: form.documentNumber.trim() || null,
        branchIds: form.branchIds,
      };
      const res = await api.post('/api/staff', payload, { skipOfflineQueue: true });
      if (res.ok && res.data) {
        const savedUser = res.data;
        const mediaErr = savedUser?.id ? await uploadStaffMedia(savedUser.id) : '';
        if (mediaErr) {
          showToast(`Staff added, but ${mediaErr}`, 'warning');
        } else {
          showToast('Staff member added successfully!', 'success');
        }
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
    if (!editingStaff || editingStaff.isPrimaryOwner) return;
    if (!(await ensureOnline())) return;

    const cleanUsername = form.username.trim();
    const usernameChanged = cleanUsername !== (editingStaff.username || '').trim();
    if (
      usernameChanged &&
      (!cleanUsername ||
        cleanUsername.length < 3 ||
        cleanUsername.length > 50 ||
        /[@\s]/.test(cleanUsername))
    ) {
      showToast('Username must be 3 to 50 characters, with no @ and no spaces.', 'error');
      return;
    }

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
        gender: form.gender || 'Male',
        dob: form.dob.trim(),
        joiningDate: form.joiningDate.trim(),
        address: form.address.trim(),
        documentType: form.documentType || 'Aadhaar',
        documentNumber: form.documentNumber.trim(),
        branchIds: form.branchIds,
      };
      if (usernameChanged) {
        payload.username = cleanUsername;
      }
      if (assignableRoles.includes(form.role) && !isOwnRow(editingStaff)) {
        payload.role = form.role;
      }
      if (form.password) {
        payload.password = form.password;
      }

      const res = await api.put(`/api/staff/${editingStaff.id}`, payload, {
        skipOfflineQueue: true,
      });
      if (res.ok) {
        const mediaErr = await uploadStaffMedia(editingStaff.id);
        if (mediaErr) {
          showToast(`Details saved, but ${mediaErr}`, 'warning');
        } else {
          showToast('Staff details updated', 'success');
        }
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
    if (!(await ensureOnline())) return;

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
      const res = await api.put(
        `/api/staff/${resetPwdTarget.id}`,
        { password: newPassword },
        { skipOfflineQueue: true }
      );
      if (res.ok) {
        showToast('Password updated successfully', 'success');
        setResetPwdTarget(null);
        setNewPassword('');
        setConfirmNewPassword('');
      } else {
        showToast(api.extractErrorMessage(res.data, 'Failed to reset password'), 'error');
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
            if (!(await ensureOnline())) return;
            try {
              const res = await api.delete(`/api/staff/${target.id}`, {
                skipOfflineQueue: true,
              });
              if (res.ok) {
                showToast(
                  isArchivedView ? 'Staff permanently deleted' : 'Staff member archived',
                  'success'
                );
                setSelectedStaff(null);
                setSelectedIds((prev) => prev.filter((id) => id !== target.id));
                fetchStaff();
              } else {
                showToast(api.extractErrorMessage(res.data, 'Failed to process request'), 'error');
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
    Alert.alert('Restore Staff Member', `Reactivate "${label}"?`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Restore',
        onPress: async () => {
          if (!(await ensureOnline())) return;
          try {
            const res = await api.post(
              `/api/staff/${target.id}/restore`,
              {},
              { skipOfflineQueue: true }
            );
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
    ]);
  };

  const toggleSelectRow = (id) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const toggleSelectAll = () => {
    const modifiableIds = filteredStaff.filter(canModifyTarget).map((s) => s.id);
    if (modifiableIds.length === 0) return;
    if (selectedIds.length === modifiableIds.length) {
      setSelectedIds([]);
    } else {
      setSelectedIds(modifiableIds);
    }
  };

  const handleBulkDelete = () => {
    if (selectedIds.length === 0) return;
    const isArchivedView = viewMode === 'archived';
    Alert.alert(
      isArchivedView ? 'Bulk Permanently Delete Staff' : 'Bulk Deactivate Staff',
      isArchivedView
        ? `Permanently delete ${selectedIds.length} selected staff member(s)? This cannot be undone.`
        : `Deactivate ${selectedIds.length} selected staff member(s)?`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: isArchivedView ? 'Delete Permanently' : 'Deactivate',
          style: 'destructive',
          onPress: async () => {
            if (!(await ensureOnline())) return;
            try {
              const res = await api.post(
                '/api/staff/bulk-delete',
                { ids: selectedIds },
                { skipOfflineQueue: true }
              );
              if (res.ok) {
                showToast(
                  isArchivedView
                    ? `Permanently deleted ${selectedIds.length} staff member(s)`
                    : `Archived ${selectedIds.length} staff member(s)`,
                  'success'
                );
                setSelectedIds([]);
                setSelectMode(false);
                fetchStaff();
              } else {
                showToast(
                  api.extractErrorMessage(res.data, 'Failed to bulk delete staff'),
                  'error'
                );
              }
            } catch (_) {
              showToast('Network error during bulk delete', 'error');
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
    const name =
      item.fullName ||
      item.name ||
      (item.isPrimaryOwner ? 'Primary Owner' : item.username) ||
      'Staff';
    const isArchived = item.isActive === false || viewMode === 'archived';
    const itemBranches = getBranchNames(item.branchIds);
    const isSelected = !item.isPrimaryOwner && selectedIds.includes(item.id);
    const canModify = canModifyTarget(item);

    return (
      <TouchableOpacity
        activeOpacity={0.8}
        testID={`staff-card-${item.username}`}
        onPress={() => {
          if (selectMode && isOwner && canModify) {
            toggleSelectRow(item.id);
          } else {
            setSelectedStaff(item);
          }
        }}
        style={[
          styles.card,
          {
            backgroundColor: theme.colors.card,
            borderColor: isSelected ? colors.primary : theme.colors.cardBorder,
          },
        ]}
      >
        <View style={styles.cardHeader}>
          {selectMode && isOwner && !item.isPrimaryOwner ? (
            <TouchableOpacity
              testID={`staff-select-${item.username}`}
              disabled={!canModify}
              onPress={() => toggleSelectRow(item.id)}
              style={{ marginRight: 10, opacity: canModify ? 1 : 0.35 }}
            >
              <Ionicons
                name={isSelected ? 'checkbox' : 'square-outline'}
                size={22}
                color={isSelected ? colors.primary : theme.colors.textDim}
              />
            </TouchableOpacity>
          ) : null}

          <StaffAvatar
            uri={item.photoUrl}
            name={item.fullName || item.name || item.username || 'Owner'}
          />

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
                style={[
                  styles.branchTag,
                  { backgroundColor: theme.colors.surfaceElevated, borderColor: theme.colors.border },
                ]}
              >
                <Text style={[styles.branchTagText, { color: theme.colors.textMuted }]}>
                  {b.gymName || b.displayName || b.name}
                </Text>
              </View>
            ))}
          </View>
        )}

        {item.documentType && item.documentNumber ? (
          <View style={styles.docBadgeRow}>
            <Ionicons name="id-card-outline" size={13} color={theme.colors.textDim} />
            <Text style={[styles.docBadgeText, { color: theme.colors.textDim }]}>
              {item.documentType}: {item.documentNumber}
            </Text>
          </View>
        ) : null}

        <View style={[styles.divider, { backgroundColor: theme.colors.border }]} />

        <View style={styles.cardFooter}>
          <Text style={[styles.statusText, { color: isArchived ? colors.danger : colors.success }]}>
            {isArchived ? '● Archived' : '● Active'}
          </Text>

          <View style={styles.actionsRow}>
            {item.isPrimaryOwner && callerIsPrimaryOwner ? (
              <TouchableOpacity
                testID="staff-my-account-btn"
                onPress={() => navigation.navigate('MyAccount')}
                style={[styles.myAccountRowBtn, { backgroundColor: colors.primaryMuted }]}
                accessibilityLabel="Open My Account"
              >
                <Ionicons name="person-circle-outline" size={15} color={colors.primary} />
                <Text style={[styles.myAccountRowText, { color: colors.primary }]}>
                  My Account
                </Text>
              </TouchableOpacity>
            ) : null}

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

  const renderBranchSelector = (prefix) => {
    if (branches.length === 0) return null;
    return (
      <View style={{ marginBottom: 16 }}>
        <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>Granted Branch Access</Text>
        <View style={styles.branchSelectWrap}>
          {branches.map((b) => {
            const selected = form.branchIds.includes(b.id);
            return (
              <TouchableOpacity
                key={b.id}
                testID={`${prefix}-branch-${b.id}`}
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

  const renderDocumentUploader = (prefix, existingUrl) => (
    <View style={{ marginBottom: 16 }}>
      <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>Identity Document Copy</Text>
      <View
        style={[
          styles.docUploadCard,
          { backgroundColor: theme.colors.inputBg, borderColor: theme.colors.border },
        ]}
      >
        <View style={styles.docUploadTop}>
          <Ionicons name="document-text-outline" size={22} color={colors.primary} />
          <View style={{ flex: 1 }}>
            <Text style={[styles.docUploadTitle, { color: theme.colors.text }]} numberOfLines={1}>
              {docName || 'No document attached'}
            </Text>
            <Text style={[styles.docUploadSub, { color: theme.colors.textDim }]}>
              Attach ID copy (PDF, JPG, PNG, WebP; max 10 MB)
            </Text>
          </View>
        </View>

        <View style={styles.docBtnRow}>
          <TouchableOpacity
            testID={`${prefix}-doc-camera-btn`}
            onPress={() => pickDocumentImage('camera')}
            disabled={mediaBusy}
            style={[styles.docSmallBtn, { backgroundColor: colors.primaryMuted }]}
          >
            <Ionicons name="camera-outline" size={15} color={colors.primary} />
            <Text style={[styles.docSmallBtnText, { color: colors.primary }]}>Camera</Text>
          </TouchableOpacity>

          <TouchableOpacity
            testID={`${prefix}-doc-file-btn`}
            onPress={pickDocumentFile}
            disabled={mediaBusy}
            style={[
              styles.docSmallBtn,
              { backgroundColor: theme.colors.surfaceElevated, borderWidth: 1, borderColor: theme.colors.border },
            ]}
          >
            <Ionicons name="document-attach-outline" size={15} color={theme.colors.text} />
            <Text style={[styles.docSmallBtnText, { color: theme.colors.text }]}>PDF / File</Text>
          </TouchableOpacity>

          <TouchableOpacity
            testID={`${prefix}-doc-gallery-btn`}
            onPress={() => pickDocumentImage('gallery')}
            disabled={mediaBusy}
            style={[
              styles.docSmallBtn,
              { backgroundColor: theme.colors.surfaceElevated, borderWidth: 1, borderColor: theme.colors.border },
            ]}
          >
            <Ionicons name="images-outline" size={15} color={theme.colors.text} />
            <Text style={[styles.docSmallBtnText, { color: theme.colors.text }]}>Gallery</Text>
          </TouchableOpacity>

          {existingUrl && !docAsset ? (
            <TouchableOpacity
              testID={`${prefix}-doc-view-btn`}
              onPress={() => handleViewDocument(existingUrl)}
              style={[styles.docSmallBtn, { backgroundColor: colors.infoBg }]}
            >
              <Ionicons name="eye-outline" size={15} color={colors.info} />
              <Text style={[styles.docSmallBtnText, { color: colors.info }]}>View</Text>
            </TouchableOpacity>
          ) : null}

          {docName ? (
            <TouchableOpacity
              testID={`${prefix}-doc-remove-btn`}
              onPress={handleRemoveDocument}
              disabled={mediaBusy}
              style={[styles.docSmallBtn, { backgroundColor: colors.dangerBg }]}
            >
              <Ionicons name="trash-outline" size={15} color={colors.danger} />
            </TouchableOpacity>
          ) : null}
        </View>
      </View>
    </View>
  );

  const renderKpiHeader = () => (
    <View style={styles.kpiRow}>
      <View
        testID="staff-kpi-total"
        style={[styles.kpiCard, { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder }]}
      >
        <Text style={[styles.kpiValue, { color: colors.primary }]}>{totalStaffCount}</Text>
        <Text style={[styles.kpiLabel, { color: theme.colors.textDim }]} numberOfLines={1}>
          {viewMode === 'archived' ? 'Total Archived' : 'Total Staff'}
        </Text>
      </View>
      <View
        testID="staff-kpi-managers"
        style={[styles.kpiCard, { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder }]}
      >
        <Text style={[styles.kpiValue, { color: colors.info }]}>{managerCount}</Text>
        <Text style={[styles.kpiLabel, { color: theme.colors.textDim }]} numberOfLines={1}>
          {viewMode === 'archived' ? 'Arch. Managers' : 'Managers'}
        </Text>
      </View>
      <View
        testID="staff-kpi-standard"
        style={[styles.kpiCard, { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder }]}
      >
        <Text style={[styles.kpiValue, { color: colors.warning }]}>{staffCount}</Text>
        <Text style={[styles.kpiLabel, { color: theme.colors.textDim }]} numberOfLines={1}>
          {viewMode === 'archived' ? 'Arch. Staff' : 'Standard Staff'}
        </Text>
      </View>
    </View>
  );

  const isEditDirty = useMemo(() => {
    if (!editingStaff || !initialEditForm) return false;
    return (
      JSON.stringify(form) !== JSON.stringify(initialEditForm) ||
      Boolean(photoAsset) ||
      Boolean(docAsset)
    );
  }, [editingStaff, form, initialEditForm, photoAsset, docAsset]);

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <Header
        title="Staff Team"
        onOpenDrawer={() => setIsDrawerOpen(true)}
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
          {/* Offline Online-Only Banner */}
          {!isOnline && (
            <View
              testID="staff-offline-banner"
              style={[
                styles.offlineBanner,
                { backgroundColor: colors.warningBg, borderColor: 'rgba(245, 158, 11, 0.35)' },
              ]}
            >
              <Ionicons name="cloud-offline-outline" size={16} color={colors.warning} />
              <Text style={[styles.offlineText, { color: colors.warning }]}>
                You are offline. Staff changes require an internet connection and are not queued.
              </Text>
            </View>
          )}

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
                  onPress={() => {
                    setViewMode(tab.id);
                    setSelectedIds([]);
                    setSelectMode(false);
                    setSearchTerm('');
                    setRoleFilter('ALL');
                  }}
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

            <View style={styles.filterToolbarRow}>
              <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.filterScroll}>
                {['ALL', 'OWNER', 'MANAGER', 'STAFF'].map((role) => {
                  const isActive = roleFilter === role;
                  return (
                    <TouchableOpacity
                      key={role}
                      testID={`staff-filter-${role.toLowerCase()}`}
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

              {isOwner && filteredStaff.some(canModifyTarget) && (
                <TouchableOpacity
                  testID="staff-select-mode-btn"
                  onPress={() => {
                    setSelectMode((prev) => !prev);
                    setSelectedIds([]);
                  }}
                  style={[
                    styles.selectToggleBtn,
                    {
                      backgroundColor: selectMode ? colors.primaryMuted : theme.colors.card,
                      borderColor: selectMode ? colors.primary : theme.colors.border,
                    },
                  ]}
                >
                  <Ionicons
                    name={selectMode ? 'checkbox' : 'checkbox-outline'}
                    size={15}
                    color={selectMode ? colors.primary : theme.colors.textMuted}
                  />
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: '600',
                      color: selectMode ? colors.primary : theme.colors.textMuted,
                    }}
                  >
                    Select
                  </Text>
                </TouchableOpacity>
              )}
            </View>

            {selectMode && isOwner && (
              <View style={styles.bulkBar}>
                <TouchableOpacity testID="staff-select-all-btn" onPress={toggleSelectAll}>
                  <Text style={{ fontSize: 12, fontWeight: '700', color: colors.primary }}>
                    {selectedIds.length === filteredStaff.filter(canModifyTarget).length &&
                    selectedIds.length > 0
                      ? 'Clear All'
                      : 'Select All'}
                  </Text>
                </TouchableOpacity>
                {selectedIds.length > 0 && (
                  <TouchableOpacity
                    testID="staff-bulk-delete-btn"
                    onPress={handleBulkDelete}
                    style={[styles.bulkDeleteBtn, { backgroundColor: colors.dangerBg }]}
                  >
                    <Ionicons name="trash-outline" size={14} color={colors.danger} />
                    <Text style={{ fontSize: 12, fontWeight: '700', color: colors.danger }}>
                      {viewMode === 'archived' ? 'Permanently Delete' : 'Deactivate'} ({selectedIds.length})
                    </Text>
                  </TouchableOpacity>
                )}
              </View>
            )}
          </View>

          <FlatList
            data={filteredStaff}
            keyExtractor={(item, index) =>
              `${item.isPrimaryOwner ? 'owner' : 'staff'}-${item.id ?? index}`
            }
            renderItem={renderStaffItem}
            ListHeaderComponent={renderKpiHeader}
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
                    {viewMode === 'active' && canAddStaff
                      ? 'Tap + to add a team member'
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
            title={
              selectedStaff?.fullName ||
              (selectedStaff?.isPrimaryOwner ? 'Primary Owner' : selectedStaff?.username)
            }
            subtitle={selectedStaff?.role || 'Staff Member'}
          >
            {selectedStaff && (
              <View style={styles.modalContent}>
                <View style={styles.detailAvatarWrap}>
                  <StaffAvatar
                    uri={selectedStaff.photoUrl}
                    name={selectedStaff.fullName || selectedStaff.username || 'Owner'}
                    size={68}
                    radius={20}
                  />
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.name, { color: theme.colors.text }]}>
                      {selectedStaff.fullName ||
                        (selectedStaff.isPrimaryOwner ? 'Primary Owner' : 'No Name Set')}
                    </Text>
                    <Text style={[styles.username, { color: theme.colors.textDim }]}>
                      @{selectedStaff.username}
                    </Text>
                    <View style={{ marginTop: 6 }}>{getRoleBadge(selectedStaff.role)}</View>
                  </View>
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
                {selectedStaff.gender ? (
                  <View style={styles.detailRow}>
                    <Text style={[styles.detailLabel, { color: theme.colors.textDim }]}>Gender</Text>
                    <Text style={[styles.detailValue, { color: theme.colors.text }]}>
                      {selectedStaff.gender}
                    </Text>
                  </View>
                ) : null}
                {selectedStaff.dob ? (
                  <View style={styles.detailRow}>
                    <Text style={[styles.detailLabel, { color: theme.colors.textDim }]}>Date of Birth</Text>
                    <Text style={[styles.detailValue, { color: theme.colors.text }]}>
                      {selectedStaff.dob}
                    </Text>
                  </View>
                ) : null}
                {selectedStaff.joiningDate ? (
                  <View style={styles.detailRow}>
                    <Text style={[styles.detailLabel, { color: theme.colors.textDim }]}>Date of Joining</Text>
                    <Text style={[styles.detailValue, { color: theme.colors.text }]}>
                      {selectedStaff.joiningDate}
                    </Text>
                  </View>
                ) : null}
                {selectedStaff.address ? (
                  <View style={[styles.detailRow, { alignItems: 'flex-start' }]}>
                    <Text style={[styles.detailLabel, { color: theme.colors.textDim }]}>Address</Text>
                    <Text
                      style={[
                        styles.detailValue,
                        { color: theme.colors.text, flex: 1, textAlign: 'right', marginLeft: 12 },
                      ]}
                    >
                      {selectedStaff.address}
                    </Text>
                  </View>
                ) : null}
                {(selectedStaff.documentType || selectedStaff.documentNumber) ? (
                  <View style={styles.detailRow}>
                    <Text style={[styles.detailLabel, { color: theme.colors.textDim }]}>ID Document</Text>
                    <Text style={[styles.detailValue, { color: theme.colors.text }]}>
                      {[selectedStaff.documentType, selectedStaff.documentNumber]
                        .filter(Boolean)
                        .join(' • ')}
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

                {selectedStaff.documentUrl ? (
                  <View style={{ gap: 8 }}>
                    {!selectedStaff.documentUrl.split('?')[0].toLowerCase().endsWith('.pdf') && (
                      <Image
                        testID="staff-detail-doc-preview"
                        source={{ uri: selectedStaff.documentUrl }}
                        style={styles.docInlinePreview}
                        resizeMode="contain"
                      />
                    )}
                    <Button
                      testID="staff-detail-view-doc-btn"
                      title="Open Identity Document"
                      variant="outline"
                      icon={<Ionicons name="open-outline" size={16} color={theme.colors.text} />}
                      onPress={() => handleViewDocument(selectedStaff.documentUrl)}
                    />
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

                {selectedStaff.isPrimaryOwner && callerIsPrimaryOwner && (
                  <View style={styles.managementActions}>
                    <Button
                      testID="staff-detail-my-account-btn"
                      title="My Account"
                      variant="primary"
                      icon={<Ionicons name="person-circle-outline" size={18} color="#fff" />}
                      onPress={() => {
                        setSelectedStaff(null);
                        navigation.navigate('MyAccount');
                      }}
                    />
                  </View>
                )}

                {viewMode === 'active' && canModifyTarget(selectedStaff) && (
                  <View style={styles.managementActions}>
                    <Button
                      testID="staff-edit-btn"
                      title="Edit Details & Role"
                      variant="primary"
                      icon={<Ionicons name="create-outline" size={16} color="#fff" />}
                      onPress={() => openEditModal(selectedStaff)}
                    />
                    <Button
                      testID="staff-reset-pwd-btn"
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
                    <Button
                      testID="staff-archive-btn"
                      title="Archive Staff"
                      variant="danger"
                      icon={<Ionicons name="archive-outline" size={16} color="#fff" />}
                      onPress={() => handleArchiveOrDelete(selectedStaff)}
                    />
                  </View>
                )}

                {viewMode === 'archived' && canModifyTarget(selectedStaff) && (
                  <View style={styles.managementActions}>
                    <Button
                      testID="staff-restore-btn"
                      title="Restore Staff"
                      variant="primary"
                      icon={<Ionicons name="refresh-outline" size={16} color="#fff" />}
                      onPress={() => handleRestoreStaff(selectedStaff)}
                    />
                    {isOwner && (
                      <Button
                        testID="staff-delete-perm-btn"
                        title="Delete Permanently"
                        variant="danger"
                        icon={<Ionicons name="trash-outline" size={16} color="#fff" />}
                        onPress={() => handleArchiveOrDelete(selectedStaff)}
                      />
                    )}
                  </View>
                )}
              </View>
            )}
          </Modal>

          {/* Add Staff Modal (OWNER and MANAGER) */}
          <Modal
            visible={isAddModalOpen}
            onClose={() => setIsAddModalOpen(false)}
            isDirty={
              !!(
                form.fullName ||
                form.username ||
                form.password ||
                form.phone ||
                form.email ||
                form.address ||
                form.dob ||
                form.documentNumber ||
                photoAsset ||
                docAsset
              )
            }
            title="Add Staff Member"
            subtitle={
              isOwner
                ? 'Add a new staff member, manager, or co-owner'
                : 'Add a new staff member'
            }
          >
            <View style={styles.modalForm}>
              <PhotoPicker
                testID="add-staff-photo-picker"
                label="Profile Photo"
                value={photoPreview}
                name={form.fullName || form.username}
                onChange={(picked) => {
                  setPhotoAsset(picked);
                  setPhotoPreview(picked ? picked.uri : null);
                }}
                onRemove={() => {
                  setPhotoAsset(null);
                  setPhotoPreview(null);
                }}
              />

              <Input
                testID="add-staff-username-input"
                label="Username (Login ID)"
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
                <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>System Access Role</Text>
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
                        numberOfLines={1}
                      >
                        {ROLE_LABELS[role] || role}
                      </Text>
                    </TouchableOpacity>
                  ))}
                </View>
              </View>

              {renderBranchSelector('add-staff')}

              <Input
                testID="add-staff-fullname-input"
                label="Full Name"
                placeholder="e.g. Alex Smith"
                value={form.fullName}
                onChangeText={(t) => setForm((p) => ({ ...p, fullName: t }))}
                required
              />

              <Input
                testID="add-staff-phone-input"
                label="Phone Number"
                placeholder="10-digit phone"
                keyboardType="phone-pad"
                value={form.phone}
                onChangeText={(t) => setForm((p) => ({ ...p, phone: t }))}
              />

              <Input
                testID="add-staff-email-input"
                label="Email Address"
                placeholder="alex@gym.com"
                keyboardType="email-address"
                autoCapitalize="none"
                value={form.email}
                onChangeText={(t) => setForm((p) => ({ ...p, email: t }))}
              />

              <SelectField
                testID="add-staff-gender-select"
                label="Gender"
                value={form.gender}
                options={GENDER_OPTIONS}
                onChange={(val) => setForm((p) => ({ ...p, gender: val }))}
              />

              <DateField
                testID="add-staff-dob-input"
                label="Date of Birth"
                value={form.dob}
                onChange={(val) => setForm((p) => ({ ...p, dob: val }))}
              />

              <DateField
                testID="add-staff-joining-date-input"
                label="Date of Joining"
                value={form.joiningDate}
                onChange={(val) => setForm((p) => ({ ...p, joiningDate: val }))}
              />

              <Input
                testID="add-staff-address-input"
                label="Residential Address"
                placeholder="Street address, city, state"
                multiline
                numberOfLines={2}
                value={form.address}
                onChangeText={(t) => setForm((p) => ({ ...p, address: t }))}
              />

              <SelectField
                testID="add-staff-doc-type-select"
                label="Document Type"
                value={form.documentType}
                options={DOCUMENT_TYPE_OPTIONS}
                onChange={(val) => setForm((p) => ({ ...p, documentType: val }))}
              />

              <Input
                testID="add-staff-doc-number-input"
                label="Document Number"
                placeholder="XXXX XXXX XXXX"
                value={form.documentNumber}
                onChangeText={(t) => setForm((p) => ({ ...p, documentNumber: t }))}
              />

              {renderDocumentUploader('add-staff', null)}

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
            isDirty={isEditDirty}
            title="Edit Staff"
            subtitle={editingStaff ? `@${editingStaff.username}` : ''}
          >
            {editingStaff && (
              <View style={styles.modalForm}>
                <PhotoPicker
                  testID="edit-staff-photo-picker"
                  label="Profile Photo"
                  value={photoPreview}
                  name={form.fullName || editingStaff.username}
                  loading={mediaBusy}
                  onChange={(picked) => {
                    if (picked) {
                      setPhotoAsset(picked);
                      setPhotoPreview(picked.uri);
                    }
                  }}
                  onRemove={handleRemovePhoto}
                />

                <Input
                  testID="edit-staff-username-input"
                  label="Username (Login ID)"
                  placeholder="e.g. alex_staff"
                  autoCapitalize="none"
                  value={form.username}
                  onChangeText={(t) =>
                    setForm((p) => ({ ...p, username: t.replace(/[@\s]/g, '') }))
                  }
                  required
                />

                <Input
                  testID="edit-staff-fullname-input"
                  label="Full Name"
                  placeholder="Full name"
                  value={form.fullName}
                  onChangeText={(t) => setForm((p) => ({ ...p, fullName: t }))}
                />

                <Input
                  testID="edit-staff-phone-input"
                  label="Phone Number"
                  placeholder="10-digit phone"
                  keyboardType="phone-pad"
                  value={form.phone}
                  onChangeText={(t) => setForm((p) => ({ ...p, phone: t }))}
                />

                <Input
                  testID="edit-staff-email-input"
                  label="Email Address"
                  placeholder="email@gym.com"
                  keyboardType="email-address"
                  autoCapitalize="none"
                  value={form.email}
                  onChangeText={(t) => setForm((p) => ({ ...p, email: t }))}
                />

                <SelectField
                  testID="edit-staff-gender-select"
                  label="Gender"
                  value={form.gender}
                  options={GENDER_OPTIONS}
                  onChange={(val) => setForm((p) => ({ ...p, gender: val }))}
                />

                <DateField
                  testID="edit-staff-dob-input"
                  label="Date of Birth"
                  value={form.dob}
                  onChange={(val) => setForm((p) => ({ ...p, dob: val }))}
                />

                <DateField
                  testID="edit-staff-joining-date-input"
                  label="Date of Joining"
                  value={form.joiningDate}
                  onChange={(val) => setForm((p) => ({ ...p, joiningDate: val }))}
                />

                <Input
                  testID="edit-staff-address-input"
                  label="Residential Address"
                  placeholder="Street address, city, state"
                  multiline
                  numberOfLines={2}
                  value={form.address}
                  onChangeText={(t) => setForm((p) => ({ ...p, address: t }))}
                />

                {assignableRoles.length > 0 && (
                  <View style={{ marginBottom: 16 }}>
                    <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>System Access Role</Text>
                    <View style={styles.rolePickerRow}>
                      {assignableRoles.map((role) => (
                        <TouchableOpacity
                          key={role}
                          testID={`edit-staff-role-${role.toLowerCase()}`}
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
                            numberOfLines={1}
                          >
                            {ROLE_LABELS[role] || role}
                          </Text>
                        </TouchableOpacity>
                      ))}
                    </View>
                  </View>
                )}

                {renderBranchSelector('edit-staff')}

                <SelectField
                  testID="edit-staff-doc-type-select"
                  label="Document Type"
                  value={form.documentType}
                  options={DOCUMENT_TYPE_OPTIONS}
                  onChange={(val) => setForm((p) => ({ ...p, documentType: val }))}
                />

                <Input
                  testID="edit-staff-doc-number-input"
                  label="Document Number"
                  placeholder="XXXX XXXX XXXX"
                  value={form.documentNumber}
                  onChangeText={(t) => setForm((p) => ({ ...p, documentNumber: t }))}
                />

                {renderDocumentUploader('edit-staff', editingStaff.documentUrl)}

                <Input
                  testID="edit-staff-password-input"
                  label="New Password (Optional)"
                  placeholder="Leave blank to keep current"
                  secureTextEntry
                  autoCapitalize="none"
                  hint="8+ chars, 1 uppercase, 1 digit"
                  value={form.password}
                  onChangeText={(t) => setForm((p) => ({ ...p, password: t }))}
                />

                <Button
                  testID="edit-staff-submit-btn"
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
                  testID="reset-pwd-new-input"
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
                  testID="reset-pwd-confirm-input"
                  label="Confirm Password"
                  placeholder="••••••••"
                  secureTextEntry
                  autoCapitalize="none"
                  value={confirmNewPassword}
                  onChangeText={setConfirmNewPassword}
                  required
                />
                <Button
                  testID="reset-pwd-submit-btn"
                  title="Update Password"
                  loading={isSubmitting}
                  onPress={handleResetPassword}
                  style={{ marginTop: 8 }}
                />
              </View>
            )}
          </Modal>

          {canAddStaff && (
            <TouchableOpacity
              testID="staff-add-btn"
              onPress={openAddModal}
              style={styles.fabAddBtn}
              activeOpacity={0.85}
              accessibilityLabel="Add Staff Member"
            >
              <Ionicons name="person-add" size={24} color="#fff" />
            </TouchableOpacity>
          )}
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  fabAddBtn: {
    position: 'absolute',
    bottom: 16,
    right: 16,
    backgroundColor: colors.primary,
    width: 48,
    height: 48,
    borderRadius: 24,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.25,
    shadowRadius: 6,
    elevation: 6,
    zIndex: 20,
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
  offlineText: {
    flex: 1,
    fontSize: 12,
    fontWeight: '600',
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
  filterToolbarRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 8,
  },
  filterScroll: {
    flex: 1,
    flexDirection: 'row',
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
  selectToggleBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 12,
    borderWidth: 1,
    marginLeft: 6,
  },
  bulkBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 6,
  },
  bulkDeleteBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
  },
  kpiRow: {
    flexDirection: 'row',
    gap: 8,
    marginBottom: 12,
  },
  kpiCard: {
    flex: 1,
    borderRadius: 12,
    borderWidth: 1,
    padding: 10,
    alignItems: 'center',
  },
  kpiValue: {
    fontSize: 18,
    fontWeight: '800',
  },
  kpiLabel: {
    fontSize: 11,
    fontWeight: '600',
    marginTop: 2,
  },
  listContent: {
    padding: 16,
    paddingTop: 6,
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
  docBadgeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    marginTop: 8,
  },
  docBadgeText: {
    fontSize: 11,
    fontWeight: '500',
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
  myAccountRowBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    marginLeft: 6,
  },
  myAccountRowText: {
    fontSize: 12,
    fontWeight: '700',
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
  detailAvatarWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 4,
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
    paddingHorizontal: 6,
    borderRadius: 10,
    borderWidth: 1,
  },
  rolePillText: {
    fontSize: 11,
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
  docUploadCard: {
    borderRadius: 12,
    borderWidth: 1.2,
    padding: 12,
    gap: 10,
  },
  docUploadTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  docUploadTitle: {
    fontSize: 13,
    fontWeight: '600',
  },
  docUploadSub: {
    fontSize: 11,
    marginTop: 1,
  },
  docBtnRow: {
    flexDirection: 'row',
    gap: 8,
    flexWrap: 'wrap',
  },
  docSmallBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 8,
  },
  docSmallBtnText: {
    fontSize: 12,
    fontWeight: '600',
  },
  docInlinePreview: {
    width: '100%',
    height: 180,
    borderRadius: 10,
  },
});
