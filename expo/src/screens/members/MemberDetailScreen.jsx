import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  RefreshControl,
  Alert,
  Linking,
  Image,
  KeyboardAvoidingView,
  Platform,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../../context/ThemeContext';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { useSync } from '../../context/SyncContext';
import { api } from '../../services/api';
import {
  getCachedMemberById,
  upsertMemberInCache,
  removeMemberFromCache,
  applyMemberOutboxOverlay,
  getPendingMemberCreatePhotoMap,
} from '../../services/membersCache';
import { loadPricingContext, getPlanTypes, getPlanPeriods } from '../../services/pricing';
import { OUTBOX_STATUS } from '../../services/outbox';
import Input from '../../components/Input';
import Button from '../../components/Button';
import Badge from '../../components/Badge';
import DateField from '../../components/DateField';
import SelectField from '../../components/SelectField';
import PhotoPicker from '../../components/PhotoPicker';
import { colors } from '../../theme/colors';

const GENDER_OPTIONS = [
  { label: 'Male', value: 'Male' },
  { label: 'Female', value: 'Female' },
  { label: 'Other', value: 'Other' },
];

const BILLTYPE_OPTIONS = [
  { label: 'Admission', value: 'Admission' },
  { label: 'Re-Admission', value: 'Re-Admission' },
  { label: 'Renewal', value: 'Renewal' },
];

const DEFAULT_PERIODS = ['Monthly', 'Quarterly', 'HalfYearly', 'Yearly', 'Daily'];

const normalizeDateToIso = (val) => {
  if (!val) return '';
  const str = String(val).trim();
  if (!str) return '';
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) {
    return str.slice(0, 10);
  }
  const dmy = str.match(/^(\d{2})[/-](\d{2})[/-](\d{4})$/);
  if (dmy) {
    return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
  }
  return str;
};

const formatDisplayValue = (val) => {
  if (val === null || val === undefined || String(val).trim() === '') return '-';
  return String(val);
};

const isMaskedAadhaar = (val) => {
  if (!val) return false;
  const s = String(val).trim();
  return s.startsWith('X') || s.includes('*') || s === '[DECRYPTION_ERROR]';
};

const buildEditState = (member) => ({
  Name: String(member?.Name ?? ''),
  MembershipReceiptnumber:
    member?.MembershipReceiptnumber !== null && member?.MembershipReceiptnumber !== undefined
      ? String(member.MembershipReceiptnumber)
      : '',
  Gender: member?.Gender || 'Male',
  Age: member?.Age !== null && member?.Age !== undefined ? String(member.Age) : '',
  height: member?.height !== null && member?.height !== undefined ? String(member.height) : '',
  weight: member?.weight !== null && member?.weight !== undefined ? String(member.weight) : '',
  DateOfJoining: normalizeDateToIso(member?.DateOfJoining),
  DateOfReJoin: normalizeDateToIso(member?.DateOfReJoin),
  Billtype: member?.Billtype || '',
  PlanType: member?.PlanType || '',
  PlanPeriod: member?.PlanPeriod || '',
  LastPaymentDate: normalizeDateToIso(member?.LastPaymentDate),
  NextDuedate: normalizeDateToIso(member?.NextDuedate),
  LastPaymentAmount:
    member?.LastPaymentAmount !== null && member?.LastPaymentAmount !== undefined
      ? String(member.LastPaymentAmount)
      : '',
  RenewalReceiptNumber:
    member?.RenewalReceiptNumber !== null && member?.RenewalReceiptNumber !== undefined
      ? String(member.RenewalReceiptNumber)
      : '',
  MembershipExpiryDate: normalizeDateToIso(
    member?.MembershipExpiryDate || member?.admission_expiry_date
  ),
  Aadhaar: '',
  Address: String(member?.Address ?? ''),
  Mobile: String(member?.Mobile ?? ''),
  Whatsapp: String(member?.Whatsapp ?? ''),
  Remark: String(member?.Remark ?? ''),
});

export default function MemberDetailScreen({ navigation, route }) {
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { gymId, userId } = useAuth();
  const { showToast } = useToast();
  const { items: outboxItems, lastSyncedAt, isOnline } = useSync();

  const initialMember = route?.params?.member || null;
  const memberId = route?.params?.memberId || initialMember?.id || initialMember?._id;
  const isPendingOnly = Boolean(
    initialMember?._isPendingSync || (memberId && String(memberId).startsWith('outbox-'))
  );

  const [serverMember, setServerMember] = useState(initialMember);
  const [loading, setLoading] = useState(!isPendingOnly);
  const [refreshing, setRefreshing] = useState(false);
  const [showingCached, setShowingCached] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [editForm, setEditForm] = useState(() => buildEditState(initialMember));
  const [initialEditSnapshot, setInitialEditSnapshot] = useState(() =>
    buildEditState(initialMember)
  );
  const [formErrors, setFormErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [memberMatrix, setMemberMatrix] = useState({});
  const [avatarImgError, setAvatarImgError] = useState(false);

  // Merge pending outbox edits / photo updates onto the loaded member
  const member = useMemo(() => {
    if (!serverMember) return null;
    if (isPendingOnly) {
      const pendingPhotoMap = getPendingMemberCreatePhotoMap(outboxItems);
      const localUri = serverMember.group_id
        ? pendingPhotoMap[serverMember.group_id]
        : serverMember._outboxGroupId
        ? pendingPhotoMap[serverMember._outboxGroupId]
        : null;
      return localUri ? { ...serverMember, imageUrl: localUri, hasImage: true } : serverMember;
    }
    const [overlaid] = applyMemberOutboxOverlay([serverMember], outboxItems);
    return overlaid || serverMember;
  }, [serverMember, outboxItems, isPendingOnly]);

  useEffect(() => {
    setAvatarImgError(false);
  }, [member?.imageUrl]);

  useEffect(() => {
    loadPricingContext({ gymId })
      .then((ctx) => {
        if (ctx?.memberMatrix) setMemberMatrix(ctx.memberMatrix);
      })
      .catch(() => {});
  }, [gymId]);

  const fetchMemberDetail = useCallback(async () => {
    if (!memberId || isPendingOnly) {
      setLoading(false);
      setRefreshing(false);
      return;
    }
    try {
      const res = await api.get(`/api/members/${memberId}`);
      if (res.ok && res.data) {
        setServerMember(res.data);
        setShowingCached(false);
        upsertMemberInCache(res.data, { gymId, userId }).catch(() => {});
      } else if (res.status === 0) {
        const cached = await getCachedMemberById(memberId, { gymId, userId });
        if (cached) {
          setServerMember(cached);
          setShowingCached(true);
        } else if (initialMember) {
          setServerMember(initialMember);
          setShowingCached(true);
        }
      } else if (res.status === 404) {
        showToast('Member not found', 'error');
      } else {
        showToast(api.extractErrorMessage(res.data, 'Failed to load member details'), 'error');
      }
    } catch (_) {
      const cached = await getCachedMemberById(memberId, { gymId, userId });
      if (cached) {
        setServerMember(cached);
        setShowingCached(true);
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [memberId, isPendingOnly, gymId, userId, initialMember, showToast]);

  useEffect(() => {
    fetchMemberDetail();
  }, [fetchMemberDetail]);

  useEffect(() => {
    if (lastSyncedAt && isOnline && !isPendingOnly) {
      fetchMemberDetail();
    }
  }, [lastSyncedAt, isOnline, isPendingOnly, fetchMemberDetail]);

  const onRefresh = () => {
    setRefreshing(true);
    fetchMemberDetail();
  };

  const isEditDirty = useMemo(() => {
    if (!isEditing) return false;
    return JSON.stringify(editForm) !== JSON.stringify(initialEditSnapshot);
  }, [isEditing, editForm, initialEditSnapshot]);

  const handleStartEdit = () => {
    if (isPendingOnly) {
      showToast('Sync first to edit', 'warning');
      return;
    }
    if (!member) return;
    const snap = buildEditState(member);
    setEditForm(snap);
    setInitialEditSnapshot(snap);
    setFormErrors({});
    setIsEditing(true);
  };

  const handleCancelEdit = () => {
    if (isEditDirty) {
      Alert.alert('Discard changes?', 'You have unsaved edits that will be lost.', [
        { text: 'Keep editing', style: 'cancel' },
        {
          text: 'Discard',
          style: 'destructive',
          onPress: () => {
            setIsEditing(false);
            setFormErrors({});
          },
        },
      ]);
      return;
    }
    setIsEditing(false);
    setFormErrors({});
  };

  const setField = (field, value) => {
    setEditForm((prev) => {
      const next = { ...prev, [field]: value };
      if (field === 'PlanType') {
        const periods = getPlanPeriods(memberMatrix, value);
        if (periods.length > 0 && !periods.includes(next.PlanPeriod)) {
          next.PlanPeriod = '';
        }
      }
      return next;
    });
    setFormErrors((e) => (e[field] ? { ...e, [field]: undefined } : e));
  };

  const validateEditForm = () => {
    const errs = {};
    const name = editForm.Name.trim();
    if (!name) {
      errs.Name = 'Name is required';
    } else if (!/^[A-Za-z\s]{2,50}$/.test(name)) {
      errs.Name = 'Name must be 2-50 letters and spaces';
    }

    if (editForm.MembershipReceiptnumber.trim()) {
      if (!/^[0-9]{1,10}$/.test(editForm.MembershipReceiptnumber.trim())) {
        errs.MembershipReceiptnumber = 'Client No. must be 1-10 digits';
      }
    }

    if (editForm.Age.trim()) {
      const age = parseInt(editForm.Age.trim(), 10);
      if (Number.isNaN(age) || age < 1 || age > 120) {
        errs.Age = 'Age must be 1-120';
      }
    }

    if (editForm.height.trim()) {
      if (!/^[0-9](\.[0-9]{1,2})?$/.test(editForm.height.trim())) {
        errs.height = 'Height must be numeric (e.g. 5.8)';
      }
    }

    if (editForm.weight.trim()) {
      const w = parseInt(editForm.weight.trim(), 10);
      if (Number.isNaN(w) || w < 1 || w > 500) {
        errs.weight = 'Weight must be 1-500 kg';
      }
    }

    const phonePattern = /^(\+[1-9]\d{6,14}|[0-9]{10})$/;
    if (editForm.Mobile.trim() && !phonePattern.test(editForm.Mobile.trim())) {
      errs.Mobile = 'Must be 10 digits (or valid E.164)';
    }
    if (editForm.Whatsapp.trim() && !phonePattern.test(editForm.Whatsapp.trim())) {
      errs.Whatsapp = 'Must be 10 digits (or valid E.164)';
    }

    if (editForm.Aadhaar.trim() && !/^[0-9]{12}$/.test(editForm.Aadhaar.trim())) {
      errs.Aadhaar = 'Aadhaar must be exactly 12 digits';
    }

    if (editForm.Address.length > 150) {
      errs.Address = 'Address max 150 characters';
    }
    if (editForm.Remark.length > 200) {
      errs.Remark = 'Remark max 200 characters';
    }

    return errs;
  };

  const handleSaveEdit = async () => {
    if (isPendingOnly) {
      showToast('Sync first to edit', 'warning');
      return;
    }
    const errs = validateEditForm();
    if (Object.keys(errs).length > 0) {
      setFormErrors(errs);
      // Errors can sit above the visible part of the form; say why nothing saved.
      showToast(`Fix the form: ${Object.values(errs)[0]}`, 'error');
      return;
    }

    setSaving(true);
    setSaveError('');
    try {
      const ageNum = editForm.Age.trim() ? parseInt(editForm.Age.trim(), 10) : null;
      const heightNum = editForm.height.trim() ? parseFloat(editForm.height.trim()) : null;
      const weightNum = editForm.weight.trim() ? parseInt(editForm.weight.trim(), 10) : null;
      const receiptNum = editForm.MembershipReceiptnumber.trim()
        ? parseInt(editForm.MembershipReceiptnumber.trim(), 10)
        : null;
      const amountNum = editForm.LastPaymentAmount.trim()
        ? parseFloat(editForm.LastPaymentAmount.trim())
        : null;
      const renewalReceiptNum = editForm.RenewalReceiptNumber.trim()
        ? parseInt(editForm.RenewalReceiptNumber.trim(), 10)
        : null;

      const payload = {
        Name: editForm.Name.trim(),
        MembershipReceiptnumber: receiptNum,
        Gender: editForm.Gender || null,
        Age: ageNum,
        height: heightNum,
        weight: weightNum,
        DateOfJoining: editForm.DateOfJoining || null,
        DateOfReJoin: editForm.DateOfReJoin || null,
        Billtype: editForm.Billtype || null,
        PlanPeriod: editForm.PlanPeriod || null,
        PlanType: editForm.PlanType || null,
        LastPaymentDate: editForm.LastPaymentDate || null,
        NextDuedate: editForm.NextDuedate || null,
        LastPaymentAmount: amountNum,
        RenewalReceiptNumber: renewalReceiptNum,
        MembershipExpiryDate: editForm.MembershipExpiryDate || null,
        Address: editForm.Address.trim() || null,
        Mobile: editForm.Mobile.trim() || null,
        Whatsapp: editForm.Whatsapp.trim() || null,
        Remark: editForm.Remark.trim() || null,
      };

      // Only include Aadhaar if the operator entered a new 12-digit Aadhaar (never send masked XXXX-XXXX-NNNN)
      if (editForm.Aadhaar.trim() && !isMaskedAadhaar(editForm.Aadhaar.trim())) {
        payload.Aadhaar = editForm.Aadhaar.trim();
      }

      const res = await api.put(`/api/members/${memberId}`, payload, {
        label: `Update member: ${payload.Name}`,
        entityType: 'member_update',
      });

      if (res.ok) {
        if (res.queued) {
          showToast('Saved offline, will sync', 'success');
        } else {
          if (res.data) {
            setServerMember(res.data);
            upsertMemberInCache(res.data, { gymId, userId }).catch(() => {});
          }
          showToast('Data updated successfully', 'success');
        }
        setIsEditing(false);
      } else {
        const msg = api.extractErrorMessage(res.data, res.error || 'Failed to update member');
        setSaveError(msg);
        showToast(msg, 'error');
      }
    } catch (_) {
      setSaveError('Failed to update member');
      showToast('Failed to update member', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = () => {
    if (isPendingOnly) {
      showToast('Sync first to edit', 'warning');
      return;
    }
    Alert.alert(
      'Delete Member',
      'Are you sure you want to delete this member? This action is permanent.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: async () => {
            setDeleting(true);
            try {
              const res = await api.post('/api/members/bulk-delete', { ids: [memberId] }, {
                label: `Delete member: ${member?.Name || 'Member'}`,
                entityType: 'member_delete',
              });
              if (res.ok) {
                if (res.queued) {
                  showToast('Delete queued offline, will sync', 'success');
                } else {
                  await removeMemberFromCache(memberId, { gymId, userId });
                  showToast('Member deleted successfully', 'success');
                }
                navigation.goBack();
              } else {
                showToast(api.extractErrorMessage(res.data, res.error || 'Failed to delete member'), 'error');
              }
            } catch (_) {
              showToast('Failed to delete member', 'error');
            } finally {
              setDeleting(false);
            }
          },
        },
      ]
    );
  };

  const handlePhotoPick = async (asset) => {
    if (!asset) return;
    if (isPendingOnly) {
      showToast('Sync first to edit', 'warning');
      return;
    }
    setUploadingPhoto(true);
    try {
      const res = await api.uploadFile(
        `/api/members/${memberId}/image`,
        asset.uri,
        asset.fileName,
        asset.mimeType,
        'file',
        {
          memberName: member?.Name,
          entityType: 'member_photo_upload',
          label: `Upload photo: ${member?.Name || 'Member'}`,
        }
      );
      if (res.ok) {
        if (res.queued) {
          showToast('Photo saved offline, will sync', 'success');
        } else {
          const nextUrl = res.data?.imageUrl || asset.uri;
          setServerMember((prev) =>
            prev ? { ...prev, imageUrl: nextUrl, hasImage: true } : prev
          );
          if (serverMember) {
            upsertMemberInCache(
              { ...serverMember, imageUrl: nextUrl, hasImage: true },
              { gymId, userId }
            ).catch(() => {});
          }
          showToast('Image uploaded successfully', 'success');
        }
      } else {
        showToast(api.extractErrorMessage(res.data, res.error || 'Failed to upload image'), 'error');
      }
    } catch (_) {
      showToast('Image upload failed', 'error');
    } finally {
      setUploadingPhoto(false);
    }
  };

  const handlePhotoRemove = () => {
    if (isPendingOnly) {
      showToast('Sync first to edit', 'warning');
      return;
    }
    Alert.alert('Remove Photo', 'Remove this member’s profile photo?', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Remove',
        style: 'destructive',
        onPress: async () => {
          setUploadingPhoto(true);
          try {
            const res = await api.delete(`/api/members/${memberId}/image`, {
              label: `Remove photo: ${member?.Name || 'Member'}`,
              entityType: 'member_photo_delete',
            });
            if (res.ok || res.status === 204) {
              if (res.queued) {
                showToast('Photo removal queued offline, will sync', 'success');
              } else {
                setServerMember((prev) =>
                  prev ? { ...prev, imageUrl: null, hasImage: false } : prev
                );
                if (serverMember) {
                  upsertMemberInCache(
                    { ...serverMember, imageUrl: null, hasImage: false },
                    { gymId, userId }
                  ).catch(() => {});
                }
                showToast('Image deleted successfully', 'success');
              }
            } else {
              showToast(api.extractErrorMessage(res.data, res.error || 'Failed to delete image'), 'error');
            }
          } catch (_) {
            showToast('Image deletion failed', 'error');
          } finally {
            setUploadingPhoto(false);
          }
        },
      },
    ]);
  };

  const handleCall = (phone) => {
    if (!phone) {
      showToast('No phone number available', 'warning');
      return;
    }
    Linking.openURL(`tel:${phone}`);
  };

  const handleWhatsApp = (phone, name) => {
    if (!phone) {
      showToast('No WhatsApp/phone number available', 'warning');
      return;
    }
    const cleanPhone = String(phone).replace(/[^0-9]/g, '');
    const msg = encodeURIComponent(`Hi ${name || 'Member'}, greeting from EZTRACK Gym!`);
    Linking.openURL(`https://wa.me/${cleanPhone}?text=${msg}`);
  };

  const getStatusBadge = (status) => {
    const s = (status || 'UNKNOWN').toUpperCase();
    if (s === 'PENDING_SYNC') return <Badge label="PENDING SYNC" type="warning" size="sm" />;
    if (s.includes('ARCHIVED')) return <Badge label="ARCHIVED" type="danger" size="sm" />;
    if (s.includes('INACTIVE')) return <Badge label="INACTIVE" type="info" size="sm" />;
    if (s.includes('ACTIVE')) return <Badge label="ACTIVE" type="success" size="sm" />;
    if (s.includes('EXPIRED')) return <Badge label="EXPIRED" type="danger" size="sm" />;
    if (s.includes('DUE') || s.includes('PENDING')) return <Badge label="DUE" type="warning" size="sm" />;
    return <Badge label={s} type="info" size="sm" />;
  };

  const planTypeOptions = useMemo(() => {
    const list = getPlanTypes(memberMatrix);
    const merged = Array.from(
      new Set([...(list || []), ...(editForm.PlanType ? [editForm.PlanType] : [])])
    );
    return merged.map((p) => ({ label: p, value: p }));
  }, [memberMatrix, editForm.PlanType]);

  const planPeriodOptions = useMemo(() => {
    const matrixPeriods = editForm.PlanType
      ? getPlanPeriods(memberMatrix, editForm.PlanType)
      : [];
    const base = matrixPeriods.length > 0 ? matrixPeriods : DEFAULT_PERIODS;
    const merged = Array.from(
      new Set([...base, ...(editForm.PlanPeriod ? [editForm.PlanPeriod] : [])])
    );
    return merged.map((p) => ({ label: p, value: p }));
  }, [memberMatrix, editForm.PlanType, editForm.PlanPeriod]);

  const billTypeOptions = useMemo(() => {
    const base = BILLTYPE_OPTIONS.map((o) => o.value);
    if (editForm.Billtype && !base.includes(editForm.Billtype)) {
      base.push(editForm.Billtype);
    }
    return base.map((v) => ({ label: v, value: v }));
  }, [editForm.Billtype]);

  const initials = (member?.Name || '?')
    .split(' ')
    .filter(Boolean)
    .map((w) => w[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();

  const expiryDisplay = member?.MembershipExpiryDate || member?.admission_expiry_date || null;

  const detailFields = member
    ? [
        { label: 'Name', value: formatDisplayValue(member.Name), testID: 'detail-val-name' },
        {
          label: 'Client No.',
          value: formatDisplayValue(member.MembershipReceiptnumber),
          testID: 'detail-val-receipt',
        },
        { label: 'Gender', value: formatDisplayValue(member.Gender), testID: 'detail-val-gender' },
        { label: 'Age', value: formatDisplayValue(member.Age), testID: 'detail-val-age' },
        { label: 'Height', value: formatDisplayValue(member.height), testID: 'detail-val-height' },
        {
          label: 'Weight (kg)',
          value: member.weight
            ? /^\d+(\.\d+)?$/.test(String(member.weight))
              ? `${member.weight} kg`
              : String(member.weight)
            : '-',
          testID: 'detail-val-weight',
        },
        {
          label: 'Date Of Joining',
          value: formatDisplayValue(member.DateOfJoining),
          testID: 'detail-val-doj',
        },
        {
          label: 'Date Of Re-Join',
          value: formatDisplayValue(member.DateOfReJoin),
          testID: 'detail-val-dorj',
        },
        { label: 'Bill Type', value: formatDisplayValue(member.Billtype), testID: 'detail-val-billtype' },
        { label: 'Plan Period', value: formatDisplayValue(member.PlanPeriod), testID: 'detail-val-planperiod' },
        { label: 'Plan Type', value: formatDisplayValue(member.PlanType), testID: 'detail-val-plantype' },
        {
          label: 'Last Payment Date',
          value: formatDisplayValue(member.LastPaymentDate),
          testID: 'detail-val-lastpaydate',
        },
        {
          label: 'Next Due Date',
          value: formatDisplayValue(member.NextDuedate),
          testID: 'detail-val-nextdue',
        },
        {
          label: 'Last Payment Amount',
          value:
            member.LastPaymentAmount !== null && member.LastPaymentAmount !== undefined
              ? `₹${member.LastPaymentAmount}`
              : '-',
          testID: 'detail-val-lastpayamount',
        },
        {
          label: 'Renewal Receipt No.',
          value: formatDisplayValue(member.RenewalReceiptNumber),
          testID: 'detail-val-renewalreceipt',
        },
        {
          label: 'Membership Expiry Date',
          value: formatDisplayValue(expiryDisplay),
          testID: 'detail-val-expiry',
        },
        { label: 'Aadhaar', value: formatDisplayValue(member.Aadhaar), testID: 'detail-val-aadhaar' },
        { label: 'Address', value: formatDisplayValue(member.Address), testID: 'detail-val-address' },
        { label: 'Mobile', value: formatDisplayValue(member.Mobile), testID: 'detail-val-mobile' },
        { label: 'WhatsApp', value: formatDisplayValue(member.Whatsapp), testID: 'detail-val-whatsapp' },
        { label: 'Remark', value: formatDisplayValue(member.Remark), testID: 'detail-val-remark' },
      ]
    : [];

  return (
    <View
      testID="member-detail-screen"
      style={[styles.container, { backgroundColor: theme.colors.background }]}
    >
      {/* Top Bar */}
      <View
        style={[
          styles.topBar,
          {
            paddingTop: Math.max(insets.top, Platform.OS === 'android' ? 12 : 0) + 8,
            backgroundColor: theme.colors.surface,
            borderBottomColor: theme.colors.border,
          },
        ]}
      >
        <TouchableOpacity
          testID="member-detail-back-btn"
          onPress={() => (isEditing ? handleCancelEdit() : navigation.goBack())}
          hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
          style={styles.backBtn}
        >
          <Ionicons name="arrow-back" size={24} color={theme.colors.text} />
        </TouchableOpacity>
        <View style={{ flex: 1 }}>
          <Text style={[styles.topTitle, { color: theme.colors.text }]} numberOfLines={1}>
            {isEditing ? 'Edit Member' : member?.Name || 'Member Details'}
          </Text>
          {member?.MembershipReceiptnumber ? (
            <Text style={[styles.topSub, { color: theme.colors.textDim }]}>
              Client #{member.MembershipReceiptnumber}
            </Text>
          ) : null}
        </View>
        {!isEditing && member && (
          <View style={styles.topActions}>
            <TouchableOpacity
              testID="member-detail-edit-btn"
              onPress={handleStartEdit}
              style={[
                styles.iconActionBtn,
                { backgroundColor: colors.primaryMuted, borderColor: 'rgba(22, 163, 74, 0.35)' },
              ]}
            >
              <Ionicons name="create-outline" size={18} color={colors.primary} />
            </TouchableOpacity>
            <TouchableOpacity
              testID="member-detail-delete-btn"
              onPress={handleDelete}
              disabled={deleting}
              style={[
                styles.iconActionBtn,
                { backgroundColor: colors.dangerBg, borderColor: 'rgba(239,68,68,0.35)', marginLeft: 8 },
              ]}
            >
              <Ionicons name="trash-outline" size={18} color={colors.danger} />
            </TouchableOpacity>
          </View>
        )}
      </View>

      {loading && !member ? (
        <View style={styles.centerBox}>
          <ActivityIndicator size="large" color={colors.primary} />
        </View>
      ) : !member ? (
        <View style={styles.centerBox}>
          <Ionicons name="person-outline" size={48} color={theme.colors.textDim} />
          <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>Member not found</Text>
        </View>
      ) : (
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          style={{ flex: 1 }}
        >
          <ScrollView
            contentContainerStyle={[
              styles.scrollContent,
              { paddingBottom: Math.max(insets.bottom, 20) + 24 },
            ]}
            keyboardShouldPersistTaps="handled"
            refreshControl={
              !isEditing ? (
                <RefreshControl
                  refreshing={refreshing}
                  onRefresh={onRefresh}
                  tintColor={colors.primary}
                  colors={[colors.primary]}
                />
              ) : undefined
            }
          >
            {isPendingOnly && (
              <View
                testID="member-pending-sync-banner"
                style={[
                  styles.noticeBanner,
                  { backgroundColor: colors.warningBg, borderColor: 'rgba(245,158,11,0.4)' },
                ]}
              >
                <Ionicons name="cloud-upload-outline" size={18} color={colors.warning} />
                <View style={{ flex: 1, marginLeft: 8 }}>
                  <Text style={[styles.noticeText, { color: colors.warning }]}>
                    Sync first to edit
                  </Text>
                  <Text style={[styles.noticeSub, { color: theme.colors.textMuted }]}>
                    This member has not synced to the server yet.
                  </Text>
                </View>
                <TouchableOpacity
                  testID="member-detail-sync-queue-btn"
                  onPress={() => navigation.navigate('SyncStatus')}
                >
                  <Text style={{ color: colors.primary, fontWeight: '700', fontSize: 12 }}>
                    Sync Queue
                  </Text>
                </TouchableOpacity>
              </View>
            )}

            {showingCached && !isPendingOnly && (
              <Text
                testID="member-detail-cached-note"
                style={{ color: theme.colors.textDim, fontSize: 12, textAlign: 'center', marginBottom: 10 }}
              >
                Offline — showing saved member details
              </Text>
            )}

            {member._hasPendingEdit && !isPendingOnly && (
              <View
                testID="member-pending-edit-banner"
                style={[
                  styles.noticeBanner,
                  { backgroundColor: colors.infoBg, borderColor: 'rgba(59,130,246,0.35)' },
                ]}
              >
                <Ionicons name="time-outline" size={16} color={colors.info} />
                <Text style={[styles.noticeSub, { color: colors.info, marginLeft: 8, flex: 1 }]}>
                  Showing local edits waiting to sync
                </Text>
              </View>
            )}

            {isEditing ? (
              <View
                style={[
                  styles.card,
                  { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
                ]}
              >
                <Input
                  testID="edit-member-name-input"
                  label="Name"
                  value={editForm.Name}
                  onChangeText={(t) => setField('Name', t)}
                  error={formErrors.Name}
                  errorTestID="error-edit-name"
                  required
                />

                <View style={styles.twoCol}>
                  <Input
                    testID="edit-member-receipt-input"
                    label="Client No."
                    keyboardType="numeric"
                    value={editForm.MembershipReceiptnumber}
                    onChangeText={(t) => setField('MembershipReceiptnumber', t)}
                    error={formErrors.MembershipReceiptnumber}
                    errorTestID="error-edit-receipt"
                    containerStyle={{ flex: 1, marginRight: 8 }}
                  />
                  <View style={{ flex: 1 }}>
                    <SelectField
                      testID="edit-member-gender-select"
                      label="Gender"
                      value={editForm.Gender}
                      options={GENDER_OPTIONS}
                      onChange={(v) => setField('Gender', v)}
                    />
                  </View>
                </View>

                <View style={styles.twoCol}>
                  <Input
                    testID="edit-member-age-input"
                    label="Age"
                    keyboardType="numeric"
                    value={editForm.Age}
                    onChangeText={(t) => setField('Age', t)}
                    error={formErrors.Age}
                    errorTestID="error-edit-age"
                    containerStyle={{ flex: 1, marginRight: 8 }}
                  />
                  <Input
                    testID="edit-member-height-input"
                    label="Height"
                    placeholder="e.g. 5.8"
                    keyboardType="decimal-pad"
                    value={editForm.height}
                    onChangeText={(t) => setField('height', t)}
                    error={formErrors.height}
                    errorTestID="error-edit-height"
                    containerStyle={{ flex: 1, marginRight: 8 }}
                  />
                  <Input
                    testID="edit-member-weight-input"
                    label="Weight (kg)"
                    keyboardType="numeric"
                    value={editForm.weight}
                    onChangeText={(t) => setField('weight', t)}
                    error={formErrors.weight}
                    errorTestID="error-edit-weight"
                    containerStyle={{ flex: 1 }}
                  />
                </View>

                <View style={styles.twoCol}>
                  <Input
                    testID="edit-member-mobile-input"
                    label="Mobile"
                    keyboardType="phone-pad"
                    value={editForm.Mobile}
                    onChangeText={(t) => setField('Mobile', t)}
                    error={formErrors.Mobile}
                    errorTestID="error-edit-mobile"
                    containerStyle={{ flex: 1, marginRight: 8 }}
                  />
                  <Input
                    testID="edit-member-whatsapp-input"
                    label="WhatsApp"
                    keyboardType="phone-pad"
                    value={editForm.Whatsapp}
                    onChangeText={(t) => setField('Whatsapp', t)}
                    error={formErrors.Whatsapp}
                    errorTestID="error-edit-whatsapp"
                    containerStyle={{ flex: 1 }}
                  />
                </View>

                <Input
                  testID="edit-member-aadhaar-input"
                  label="Aadhaar"
                  keyboardType="numeric"
                  placeholder={
                    member.Aadhaar
                      ? `Leave blank to keep (${member.Aadhaar})`
                      : '12-digit Aadhaar number'
                  }
                  value={editForm.Aadhaar}
                  onChangeText={(t) => setField('Aadhaar', t)}
                  error={formErrors.Aadhaar}
                  errorTestID="error-edit-aadhaar"
                />

                <Input
                  testID="edit-member-address-input"
                  label="Address"
                  value={editForm.Address}
                  onChangeText={(t) => setField('Address', t)}
                  error={formErrors.Address}
                  errorTestID="error-edit-address"
                />

                <View style={styles.twoCol}>
                  <View style={{ flex: 1, marginRight: 8 }}>
                    <DateField
                      testID="edit-member-doj-date"
                      label="Date Of Joining"
                      value={editForm.DateOfJoining}
                      onChange={(v) => setField('DateOfJoining', v)}
                    />
                  </View>
                  <View style={{ flex: 1 }}>
                    <DateField
                      testID="edit-member-dorj-date"
                      label="Date Of Re-Join"
                      value={editForm.DateOfReJoin}
                      onChange={(v) => setField('DateOfReJoin', v)}
                    />
                  </View>
                </View>

                <View style={styles.twoCol}>
                  <View style={{ flex: 1, marginRight: 8 }}>
                    <SelectField
                      testID="edit-member-plantype-select"
                      label="Plan Type"
                      value={editForm.PlanType}
                      options={planTypeOptions}
                      onChange={(v) => setField('PlanType', v)}
                    />
                  </View>
                  <View style={{ flex: 1 }}>
                    <SelectField
                      testID="edit-member-planperiod-select"
                      label="Plan Period"
                      value={editForm.PlanPeriod}
                      options={planPeriodOptions}
                      onChange={(v) => setField('PlanPeriod', v)}
                    />
                  </View>
                </View>

                <SelectField
                  testID="edit-member-billtype-select"
                  label="Bill Type"
                  value={editForm.Billtype}
                  options={billTypeOptions}
                  onChange={(v) => setField('Billtype', v)}
                />

                <View style={styles.twoCol}>
                  <View style={{ flex: 1, marginRight: 8 }}>
                    <DateField
                      testID="edit-member-lastpay-date"
                      label="Last Payment Date"
                      value={editForm.LastPaymentDate}
                      onChange={(v) => setField('LastPaymentDate', v)}
                    />
                  </View>
                  <View style={{ flex: 1 }}>
                    <DateField
                      testID="edit-member-nextdue-date"
                      label="Next Due Date"
                      value={editForm.NextDuedate}
                      onChange={(v) => setField('NextDuedate', v)}
                    />
                  </View>
                </View>

                <DateField
                  testID="edit-member-expiry-date"
                  label="Membership Expiry Date"
                  value={editForm.MembershipExpiryDate}
                  onChange={(v) => setField('MembershipExpiryDate', v)}
                />

                <View style={styles.twoCol}>
                  <Input
                    testID="edit-member-amount-input"
                    label="Last Payment Amount (₹)"
                    keyboardType="numeric"
                    value={editForm.LastPaymentAmount}
                    onChangeText={(t) => setField('LastPaymentAmount', t)}
                    containerStyle={{ flex: 1, marginRight: 8 }}
                  />
                  <Input
                    testID="edit-member-renewal-receipt-input"
                    label="Renewal Receipt No."
                    keyboardType="numeric"
                    value={editForm.RenewalReceiptNumber}
                    onChangeText={(t) => setField('RenewalReceiptNumber', t)}
                    containerStyle={{ flex: 1 }}
                  />
                </View>

                <Input
                  testID="edit-member-remark-input"
                  label="Remark"
                  value={editForm.Remark}
                  onChangeText={(t) => setField('Remark', t)}
                  error={formErrors.Remark}
                  errorTestID="error-edit-remark"
                  multiline
                  numberOfLines={3}
                />

                {saveError ? (
                  <Text
                    testID="error-edit-save"
                    style={{ color: colors.danger, fontSize: 13, marginBottom: 8 }}
                  >
                    {saveError}
                  </Text>
                ) : null}

                <View style={styles.editActions}>
                  <Button
                    testID="member-edit-cancel-btn"
                    title="Cancel"
                    variant="outline"
                    onPress={handleCancelEdit}
                    style={{ flex: 1, marginRight: 8 }}
                  />
                  <Button
                    testID="member-edit-save-btn"
                    title="Save"
                    loading={saving}
                    onPress={handleSaveEdit}
                    style={{ flex: 1 }}
                  />
                </View>
              </View>
            ) : (
              <>
                {/* Profile Header + Photo */}
                <View
                  style={[
                    styles.card,
                    { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
                  ]}
                >
                  <View style={styles.profileTop}>
                    <View style={styles.photoPreviewBox}>
                      {member.imageUrl && !avatarImgError ? (
                        <Image
                          testID="member-detail-photo"
                          source={{ uri: member.imageUrl }}
                          style={styles.photoPreviewImg}
                          resizeMode="cover"
                          onError={() => setAvatarImgError(true)}
                        />
                      ) : (
                        <Text testID="member-detail-initials" style={styles.photoInitials}>
                          {initials}
                        </Text>
                      )}
                    </View>
                    <View style={{ flex: 1, marginLeft: 14 }}>
                      <Text style={[styles.profileName, { color: theme.colors.text }]}>
                        {member.Name}
                      </Text>
                      <Text style={[styles.profileReceipt, { color: theme.colors.textDim }]}>
                        ID: #{member.MembershipReceiptnumber || 'N/A'}
                      </Text>
                      <View style={{ marginTop: 8 }}>
                        {getStatusBadge(member.computed_status)}
                      </View>
                    </View>
                  </View>

                  {!isPendingOnly && (
                    <View style={{ marginTop: 14 }}>
                      <PhotoPicker
                        testID="member-detail-photo-picker"
                        label="Member Photo"
                        value={member.imageUrl || null}
                        name={member.Name}
                        loading={uploadingPhoto}
                        onChange={handlePhotoPick}
                        onRemove={handlePhotoRemove}
                      />
                    </View>
                  )}

                  {/* Quick Call / WhatsApp */}
                  {(member.Mobile || member.Whatsapp) && (
                    <View style={styles.quickActionRow}>
                      {member.Mobile ? (
                        <Button
                          testID="member-detail-call-btn"
                          title="Call"
                          variant="outline"
                          size="sm"
                          icon={<Ionicons name="call" size={15} color={theme.colors.text} />}
                          onPress={() => handleCall(member.Mobile)}
                          style={{ flex: 1, marginRight: 8 }}
                        />
                      ) : null}
                      {member.Whatsapp || member.Mobile ? (
                        <Button
                          testID="member-detail-whatsapp-btn"
                          title="WhatsApp"
                          variant="primary"
                          size="sm"
                          icon={<Ionicons name="logo-whatsapp" size={15} color="#fff" />}
                          onPress={() =>
                            handleWhatsApp(member.Whatsapp || member.Mobile, member.Name)
                          }
                          style={{ flex: 1 }}
                        />
                      ) : null}
                    </View>
                  )}
                </View>

                {/* All Member Fields */}
                <View
                  style={[
                    styles.card,
                    { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
                  ]}
                >
                  <Text style={[styles.sectionTitle, { color: colors.primary }]}>
                    Member Details
                  </Text>
                  {detailFields.map((row, idx) => (
                    <View
                      key={row.label}
                      style={[
                        styles.detailRow,
                        idx < detailFields.length - 1 && {
                          borderBottomWidth: 1,
                          borderBottomColor: theme.colors.border,
                        },
                      ]}
                    >
                      <Text style={[styles.detailLabel, { color: theme.colors.textDim }]}>
                        {row.label}
                      </Text>
                      <Text
                        testID={row.testID}
                        style={[styles.detailValue, { color: theme.colors.text }]}
                      >
                        {row.value}
                      </Text>
                    </View>
                  ))}
                </View>
              </>
            )}
          </ScrollView>
        </KeyboardAvoidingView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  topBar: {
    paddingBottom: 12,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    borderBottomWidth: 1,
  },
  backBtn: {
    marginRight: 12,
    padding: 4,
  },
  topTitle: {
    fontSize: 17,
    fontWeight: '700',
  },
  topSub: {
    fontSize: 12,
    marginTop: 1,
  },
  topActions: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  iconActionBtn: {
    width: 36,
    height: 36,
    borderRadius: 10,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  centerBox: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  emptyTitle: {
    fontSize: 16,
    fontWeight: '700',
    marginTop: 10,
  },
  scrollContent: {
    padding: 16,
    gap: 14,
  },
  noticeBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
  },
  noticeText: {
    fontSize: 13,
    fontWeight: '700',
  },
  noticeSub: {
    fontSize: 12,
    marginTop: 2,
  },
  card: {
    borderRadius: 16,
    padding: 16,
    borderWidth: 1,
  },
  profileTop: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  photoPreviewBox: {
    width: 76,
    height: 96,
    borderRadius: 14,
    backgroundColor: `${colors.primary}20`,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  photoPreviewImg: {
    width: '100%',
    height: '100%',
  },
  photoInitials: {
    fontSize: 24,
    fontWeight: '800',
    color: colors.primary,
  },
  profileName: {
    fontSize: 19,
    fontWeight: '800',
  },
  profileReceipt: {
    fontSize: 13,
    fontFamily: 'monospace',
    marginTop: 2,
  },
  quickActionRow: {
    flexDirection: 'row',
    marginTop: 4,
  },
  sectionTitle: {
    fontSize: 12,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.6,
    marginBottom: 8,
  },
  detailRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    paddingVertical: 10,
    gap: 12,
  },
  detailLabel: {
    fontSize: 12,
    fontWeight: '600',
    flex: 1,
  },
  detailValue: {
    fontSize: 13,
    fontWeight: '600',
    flex: 1.4,
    textAlign: 'right',
  },
  twoCol: {
    flexDirection: 'row',
  },
  editActions: {
    flexDirection: 'row',
    marginTop: 8,
  },
});
