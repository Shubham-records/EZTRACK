import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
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
import { Ionicons } from '@expo/vector-icons';
import { addMonths, addYears, addDays, subDays, format, parse } from 'date-fns';
import { useTheme } from '../../context/ThemeContext';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { useSync } from '../../context/SyncContext';
import { api } from '../../services/api';
import {
  loadMembersCache,
  filterMembers,
  refreshAllMembersCache,
  applyMemberOutboxOverlay,
  getPendingMemberCreatePhotoMap,
  removeMemberFromCache,
} from '../../services/membersCache';
import {
  loadPricingContext,
  getPlanTypes,
  getPlanPeriods,
  computeNextDueDate,
  computeExpiryDate,
} from '../../services/pricing';
import {
  billSettings,
  settingsBlockText,
  SETTINGS_LOADING_TEXT,
  PRICES_FAILED_TEXT,
} from '../../services/gymSettings';
import SettingsNeeded from '../../components/SettingsNeeded';
import { persistUploadFile, deleteLocalUploadFile } from '../../services/uploadQueue';
import { OUTBOX_STATUS } from '../../services/outbox';
import Header from '../../components/Header';
import Input from '../../components/Input';
import Button from '../../components/Button';
import Badge from '../../components/Badge';
import Modal from '../../components/Modal';
import MobileDrawer from '../../components/MobileDrawer';
import AccessDenied from '../../components/AccessDenied';
import DateField from '../../components/DateField';
import SelectField from '../../components/SelectField';
import PhotoPicker from '../../components/PhotoPicker';
import { colors } from '../../theme/colors';

const STATUS_FILTERS = ['ALL', 'ACTIVE', 'DUE', 'EXPIRED', 'INACTIVE', 'ARCHIVED'];

const GENDER_OPTIONS = [
  { label: 'Male', value: 'Male' },
  { label: 'Female', value: 'Female' },
  { label: 'Other', value: 'Other' },
];

const FILTER_GENDER_OPTIONS = [{ label: 'All', value: 'All' }, ...GENDER_OPTIONS];

const FILTER_BILLTYPE_OPTIONS = [
  { label: 'All', value: 'All' },
  { label: 'Admission', value: 'Admission' },
  { label: 'Re-Admission', value: 'Re-Admission' },
  { label: 'Renewal', value: 'Renewal' },
];

const getTodayIso = () => format(new Date(), 'yyyy-MM-dd');

const getEmptyMember = () => ({
  Name: '',
  MembershipReceiptnumber: '',
  Gender: 'Male',
  Age: '',
  height: '',
  weight: '',
  DateOfJoining: getTodayIso(),
  DateOfReJoin: '',
  PlanType: '',
  PlanPeriod: '',
  LastPaymentDate: getTodayIso(),
  NextDuedate: '',
  MembershipExpiryDate: '',
  Aadhaar: '',
  Address: '',
  Mobile: '',
  Whatsapp: '',
  Remark: '',
});

const isValidIsoDate = (val) => typeof val === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(val);

const fallbackComputeNextDueDate = (startDateStr, planPeriod) => {
  if (!startDateStr || !planPeriod) return '';
  try {
    const joinDate = parse(startDateStr, 'yyyy-MM-dd', new Date());
    if (Number.isNaN(joinDate.getTime())) return '';
    const periodMap = {
      Monthly: 1,
      '1 Month': 1,
      Quarterly: 3,
      Quaterly: 3,
      '3 Months': 3,
      'Half Yearly': 6,
      HalfYearly: 6,
      '6 Months': 6,
      Yearly: 12,
      '12 Months': 12,
    };
    const months = periodMap[planPeriod];
    if (months) {
      const d =
        months === 12
          ? subDays(addYears(joinDate, 1), 1)
          : subDays(addMonths(joinDate, months), 1);
      return format(d, 'yyyy-MM-dd');
    }
    if (planPeriod === 'Daily') {
      return format(addDays(joinDate, 1), 'yyyy-MM-dd');
    }
    return '';
  } catch {
    return '';
  }
};

// Mirrors backend trg_member_status_computed: no due date = Inactive, due >= today = Active, else Expired.
const deriveStatusFromDueDate = (nextDue) => {
  const raw = nextDue ? String(nextDue).split('T')[0] : '';
  if (!raw) return 'Inactive';
  const today = new Date();
  const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(
    today.getDate()
  ).padStart(2, '0')}`;
  return raw >= todayStr ? 'Active' : 'Expired';
};

const fallbackComputeExpiryDate = (nextDueDateStr, admissionExpiryDays, planPeriod) => {
  if (!nextDueDateStr || planPeriod === 'Daily') return '';
  if (admissionExpiryDays === null || admissionExpiryDays === undefined) return '';
  try {
    const dueObj = parse(nextDueDateStr, 'yyyy-MM-dd', new Date());
    if (Number.isNaN(dueObj.getTime())) return '';
    return format(addDays(dueObj, Number(admissionExpiryDays) || 0), 'yyyy-MM-dd');
  } catch {
    return '';
  }
};

function MemberAvatar({ uri, name }) {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [uri]);

  const initials = (name || '?')
    .split(' ')
    .filter(Boolean)
    .map((w) => w[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();

  if (uri && !failed) {
    return (
      <Image
        source={{ uri }}
        style={styles.avatarImage}
        resizeMode="cover"
        onError={() => setFailed(true)}
      />
    );
  }

  return (
    <View style={styles.avatar}>
      <Text style={styles.avatarText}>{initials}</Text>
    </View>
  );
}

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
  const [filterStatus, setFilterStatus] = useState('ACTIVE');
  const [filterGender, setFilterGender] = useState('All');
  const [filterBilltype, setFilterBilltype] = useState('All');
  const [filterPlanType, setFilterPlanType] = useState('All');
  const [filterPlanPeriod, setFilterPlanPeriod] = useState('All');
  const [isFiltersOpen, setIsFiltersOpen] = useState(false);
  const [selectedIds, setSelectedIds] = useState([]);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);

  // Add Member modal state
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [newMember, setNewMember] = useState(getEmptyMember);
  const [pickedPhoto, setPickedPhoto] = useState(null); // { uri, fileName, mimeType } | null
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [formErrors, setFormErrors] = useState({});
  const [showingCached, setShowingCached] = useState(false);
  const [memberMatrix, setMemberMatrix] = useState({});
  // Gym settings for the add form. `settings` stays null until they are known.
  const [billConfig, setBillConfig] = useState({ loaded: false, fromCache: false, settings: null });
  const admissionExpiryDays = billConfig.settings?.admissionExpiryDays ?? null;
  const receiptTouchedRef = useRef(false);

  const isAddDirty = useMemo(() => {
    const empty = getEmptyMember();
    return Boolean(
      pickedPhoto ||
        newMember.Name ||
        newMember.Age ||
        newMember.height ||
        newMember.weight ||
        newMember.Mobile ||
        newMember.Whatsapp ||
        newMember.Aadhaar ||
        newMember.Address ||
        newMember.PlanType ||
        newMember.PlanPeriod ||
        newMember.Remark ||
        newMember.Gender !== empty.Gender ||
        newMember.DateOfJoining !== empty.DateOfJoining ||
        newMember.LastPaymentDate !== empty.LastPaymentDate
    );
  }, [newMember, pickedPhoto]);

  const setField = (field, value) => {
    if (field === 'MembershipReceiptnumber') {
      receiptTouchedRef.current = true;
    }
    setNewMember((prev) => {
      const next = { ...prev, [field]: value };
      if (field === 'PlanType') {
        const validPeriods = getPlanPeriods(memberMatrix, value);
        if (validPeriods.length > 0 && !validPeriods.includes(next.PlanPeriod)) {
          next.PlanPeriod = '';
        }
      }
      return next;
    });
    setFormErrors((e) => (e[field] ? { ...e, [field]: undefined } : e));
  };

  const closeAddModal = () => {
    setIsAddModalOpen(false);
    setNewMember(getEmptyMember());
    setPickedPhoto(null);
    setFormErrors({});
    receiptTouchedRef.current = false;
  };

  const loadAddConfig = useCallback(
    () =>
      loadPricingContext({ gymId })
        .then((ctx) => {
          if (ctx?.memberMatrix) setMemberMatrix(ctx.memberMatrix);
          setBillConfig({
            loaded: true,
            fromCache: Boolean(ctx?.settingsFromCache),
            pricesFailed: Boolean(ctx?.memberMatrixFailed),
            settings: billSettings(ctx?.settings),
          });
        })
        .catch(() => setBillConfig((prev) => ({ ...prev, loaded: true }))),
    [gymId]
  );

  // Load pricing context + next client number whenever Add modal opens (or on mount for filter options)
  useEffect(() => {
    loadAddConfig();
  }, [loadAddConfig]);

  useEffect(() => {
    if (!isAddModalOpen) return;
    receiptTouchedRef.current = false;

    loadAddConfig();

    api
      .get('/api/members/generate-client-number')
      .then((res) => {
        if (res.ok && res.data?.clientNumber !== undefined && !receiptTouchedRef.current) {
          setNewMember((prev) => ({
            ...prev,
            MembershipReceiptnumber: String(res.data.clientNumber),
          }));
        }
      })
      .catch(() => {});
  }, [isAddModalOpen, gymId]);

  // Auto-calculate NextDuedate and MembershipExpiryDate when PlanPeriod / DateOfJoining / settings change
  useEffect(() => {
    if (!isAddModalOpen) return;
    if (!newMember.PlanPeriod || !newMember.DateOfJoining) return;

    let nextDue = '';
    try {
      const candidate = computeNextDueDate?.(newMember.DateOfJoining, newMember.PlanPeriod, 0);
      if (isValidIsoDate(candidate)) {
        nextDue = candidate;
      }
    } catch (_) {}
    if (!nextDue) {
      nextDue = fallbackComputeNextDueDate(newMember.DateOfJoining, newMember.PlanPeriod);
    }

    let expiry = '';
    if (newMember.PlanPeriod !== 'Daily' && nextDue) {
      try {
        const candidateExp = computeExpiryDate?.(
          newMember.DateOfJoining,
          newMember.PlanPeriod,
          0,
          admissionExpiryDays
        );
        if (isValidIsoDate(candidateExp)) {
          expiry = candidateExp;
        }
      } catch (_) {}
      if (!expiry) {
        expiry = fallbackComputeExpiryDate(
          nextDue,
          admissionExpiryDays,
          newMember.PlanPeriod
        );
      }
    }

    if (nextDue || newMember.PlanPeriod === 'Daily') {
      setNewMember((prev) => ({
        ...prev,
        NextDuedate: nextDue,
        MembershipExpiryDate: newMember.PlanPeriod === 'Daily' ? '' : expiry,
      }));
    }
  }, [isAddModalOpen, newMember.PlanPeriod, newMember.DateOfJoining, admissionExpiryDays]);

  // Only the newest list request may update the screen; an older one that
  // finishes later (e.g. the unfiltered list after a search) is ignored.
  const fetchSeqRef = useRef(0);

  const fetchMembers = useCallback(
    async (pageNum = 1, shouldAppend = false, { forceCacheRefresh = false } = {}) => {
      const seq = ++fetchSeqRef.current;
      const isStale = () => seq !== fetchSeqRef.current;
      if (userRole === 'STAFF') {
        setForbidden(true);
        setLoading(false);
        setRefreshing(false);
        return;
      }
      try {
        if (pageNum === 1) setLoading(true);
        const searchParam = searchTerm.trim()
          ? `&search=${encodeURIComponent(searchTerm.trim())}`
          : '';
        const deletedParam = filterStatus === 'ARCHIVED' ? '&show_deleted=true' : '';
        const res = await api.get(
          `/api/members/?page=${pageNum}&page_size=25${searchParam}${deletedParam}`
        );
        if (isStale()) return;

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
          if (pageNum === 1 && filterStatus !== 'ARCHIVED') {
            refreshAllMembersCache({ gymId, userId }, { force: forceCacheRefresh }).catch(() => {});
          }
          if (shouldAppend) {
            setMembers((prev) => [...prev, ...list]);
          } else {
            setMembers(list);
            setSelectedIds([]);
          }
          const total = res.data.total || 0;
          setHasMore(pageNum * 25 < total && list.length > 0);
          setPage(pageNum);
        } else if (res.status === 0) {
          if (pageNum === 1) {
            const cached = await loadMembersCache({ gymId, userId });
            if (isStale()) return;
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
        if (!isStale()) showToast('Failed to load members', 'error');
      } finally {
        if (!isStale()) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [searchTerm, filterStatus, showToast, userRole, gymId, userId]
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

  useEffect(() => {
    if (!navigation?.addListener) return;
    const unsubscribe = navigation.addListener('focus', () => {
      fetchMembers(1, false);
    });
    return unsubscribe;
  }, [navigation, fetchMembers]);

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
    const photoMap = getPendingMemberCreatePhotoMap(outboxItems);
    return (outboxItems || [])
      .filter((item) => item.entity_type === 'member' && item.status !== OUTBOX_STATUS.DONE)
      .map((item) => {
        const body = item.parsedBody || {};
        const localPhoto = item.group_id ? photoMap[item.group_id] : null;
        return {
          id: `outbox-${item.id}`,
          _outboxId: item.id,
          _outboxGroupId: item.group_id || null,
          _isPendingSync: true,
          _syncStatus: item.status,
          _syncError: item.last_error,
          ...body,
          Name: body.Name || 'New Member',
          Mobile: body.Mobile || '',
          Whatsapp: body.Whatsapp || '',
          Gender: body.Gender || 'Male',
          PlanType: body.PlanType || '',
          PlanPeriod: body.PlanPeriod || '',
          MembershipReceiptnumber: body.MembershipReceiptnumber || null,
          MembershipExpiryDate: body.MembershipExpiryDate || null,
          NextDuedate: body.NextDuedate || null,
          imageUrl: localPhoto || null,
          hasImage: Boolean(localPhoto),
          computed_status: 'PENDING_SYNC',
        };
      });
  }, [outboxItems]);

  const uniquePlanTypes = useMemo(() => {
    const set = new Set(getPlanTypes(memberMatrix) || []);
    for (const m of members) {
      if (m.PlanType) set.add(m.PlanType);
    }
    return Array.from(set).sort();
  }, [members, memberMatrix]);

  const uniquePlanPeriods = useMemo(() => {
    const set = new Set();
    for (const p of getPlanTypes(memberMatrix) || []) {
      for (const dur of getPlanPeriods(memberMatrix, p) || []) {
        set.add(dur);
      }
    }
    for (const m of members) {
      if (m.PlanPeriod) set.add(String(m.PlanPeriod));
    }
    return Array.from(set).sort();
  }, [members, memberMatrix]);

  const overlaidServerMembers = useMemo(
    () => applyMemberOutboxOverlay(members, outboxItems),
    [members, outboxItems]
  );

  // Client-side status + advanced filtering + merge queued members at top
  const filteredMembers = useMemo(() => {
    const query = searchTerm.trim().toLowerCase();

    const matchesAdvanced = (m) => {
      if (filterGender !== 'All') {
        if (String(m.Gender || '').toLowerCase() !== filterGender.toLowerCase()) return false;
      }
      if (filterBilltype !== 'All') {
        if (String(m.Billtype || '').toLowerCase() !== filterBilltype.toLowerCase()) return false;
      }
      if (filterPlanType !== 'All') {
        if (String(m.PlanType || '') !== filterPlanType) return false;
      }
      if (filterPlanPeriod !== 'All') {
        if (String(m.PlanPeriod || '') !== String(filterPlanPeriod)) return false;
      }
      return true;
    };

    const matchingPending =
      filterStatus === 'ALL'
        ? pendingMembers.filter((m) => {
            if (!matchesAdvanced(m)) return false;
            if (!query) return true;
            return (
              (m.Name || '').toLowerCase().includes(query) ||
              (m.Mobile || '').toLowerCase().includes(query) ||
              (m.Whatsapp || '').toLowerCase().includes(query) ||
              String(m.MembershipReceiptnumber || '').toLowerCase().includes(query)
            );
          })
        : [];

    const serverFiltered = overlaidServerMembers.filter((m) => {
      if (!matchesAdvanced(m)) return false;
      const status = (m.computed_status || '').toUpperCase();
      if (filterStatus === 'ALL') return true;
      if (filterStatus === 'ACTIVE') {
        return status.includes('ACTIVE') && !status.includes('INACTIVE');
      }
      if (filterStatus === 'INACTIVE') return status.includes('INACTIVE');
      if (filterStatus === 'EXPIRED') return status.includes('EXPIRED');
      if (filterStatus === 'DUE') return status.includes('DUE') || status.includes('PENDING');
      if (filterStatus === 'ARCHIVED') {
        return status.includes('ARCHIVED') || Boolean(m.isDeleted);
      }
      return true;
    });

    return [...matchingPending, ...serverFiltered];
  }, [
    pendingMembers,
    overlaidServerMembers,
    filterStatus,
    filterGender,
    filterBilltype,
    filterPlanType,
    filterPlanPeriod,
    searchTerm,
  ]);

  const selectableIds = useMemo(
    () =>
      filteredMembers
        .filter((m) => !m._isPendingSync && (m.id || m._id))
        .map((m) => String(m.id || m._id)),
    [filteredMembers]
  );

  const activeAdvancedFilterCount = useMemo(() => {
    let count = 0;
    if (filterGender !== 'All') count += 1;
    if (filterBilltype !== 'All') count += 1;
    if (filterPlanType !== 'All') count += 1;
    if (filterPlanPeriod !== 'All') count += 1;
    return count;
  }, [filterGender, filterBilltype, filterPlanType, filterPlanPeriod]);

  const hasAnyFilter =
    filterStatus !== 'ALL' || activeAdvancedFilterCount > 0 || Boolean(searchTerm.trim());

  const resetAllFilters = () => {
    setFilterStatus('ALL');
    setFilterGender('All');
    setFilterBilltype('All');
    setFilterPlanType('All');
    setFilterPlanPeriod('All');
    setSearchTerm('');
  };

  const toggleSelectId = (id) => {
    const key = String(id);
    setSelectedIds((prev) =>
      prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key]
    );
  };

  const handleToggleSelectAll = () => {
    if (selectedIds.length > 0) {
      setSelectedIds([]);
    } else {
      setSelectedIds(selectableIds);
    }
  };

  const handleBulkDelete = () => {
    if (selectedIds.length === 0) return;
    if (!isOnline) {
      showToast('Bulk delete requires an internet connection', 'warning');
      return;
    }

    Alert.alert(
      'Bulk Delete Data',
      `Are you sure you want to delete ${selectedIds.length} items? This action cannot be undone.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: async () => {
            setBulkDeleting(true);
            try {
              const res = await api.post('/api/members/bulk-delete', { ids: selectedIds }, { skipOfflineQueue: true });
              if (res.ok) {
                const count = res.data?.count ?? selectedIds.length;
                for (const id of selectedIds) {
                  await removeMemberFromCache(id, { gymId, userId });
                }
                showToast(`Successfully deleted ${count} items`, 'success');
                setSelectedIds([]);
                fetchMembers(1, false, { forceCacheRefresh: true });
              } else {
                showToast(
                  api.extractErrorMessage(res.data, res.error || 'Failed to delete items'),
                  'error'
                );
              }
            } catch (_) {
              showToast('Failed to delete selected members', 'error');
            } finally {
              setBulkDeleting(false);
            }
          },
        },
      ]
    );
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
      showToast('No phone number available', 'warning');
      return;
    }
    const cleanPhone = String(phone).replace(/[^0-9]/g, '');
    const msg = encodeURIComponent(`Hi ${name || 'Member'}, greeting from EZTRACK Gym!`);
    Linking.openURL(`https://wa.me/${cleanPhone}?text=${msg}`);
  };

  const validateAddMember = () => {
    const errs = {};
    const name = newMember.Name.trim();
    if (!name) {
      errs.Name = 'Name is required';
    } else if (!/^[A-Za-z\s]{2,50}$/.test(name)) {
      errs.Name = 'Name must contain only letters and spaces (2-50 characters)';
    }

    if (newMember.MembershipReceiptnumber.trim()) {
      if (!/^[0-9]{1,10}$/.test(newMember.MembershipReceiptnumber.trim())) {
        errs.MembershipReceiptnumber = 'Client number must be a number up to 10 digits';
      }
    }

    if (newMember.Age.trim()) {
      const ageNum = parseInt(newMember.Age.trim(), 10);
      if (Number.isNaN(ageNum) || ageNum < 1 || ageNum > 120) {
        errs.Age = 'Age must be 1-120';
      }
    }

    if (newMember.height.trim()) {
      if (!/^[0-9](\.[0-9]{1,2})?$/.test(newMember.height.trim())) {
        errs.height = 'Height must be numeric (e.g. 5.8)';
      }
    }

    if (newMember.weight.trim()) {
      const weightNum = parseInt(newMember.weight.trim(), 10);
      if (Number.isNaN(weightNum) || weightNum < 1 || weightNum > 500) {
        errs.weight = 'Weight must be a number between 1 and 500';
      }
    }

    if (newMember.Mobile.trim() && !/^[0-9]{10}$/.test(newMember.Mobile.trim())) {
      errs.Mobile = 'Mobile must be exactly 10 digits';
    }

    if (newMember.Whatsapp.trim() && !/^[0-9]{10}$/.test(newMember.Whatsapp.trim())) {
      errs.Whatsapp = 'WhatsApp must be exactly 10 digits';
    }

    if (newMember.Aadhaar.trim() && !/^[0-9]{12}$/.test(newMember.Aadhaar.trim())) {
      errs.Aadhaar = 'Aadhaar must be exactly 12 digits';
    }

    if (newMember.Address.length > 150) {
      errs.Address = 'Address max 150 characters';
    }

    if (newMember.Remark.length > 200) {
      errs.Remark = 'Remark max 200 characters';
    }

    return errs;
  };

  // The expiry date is necessary only for a plan that is not Daily, when the field is empty.
  const addBlockText = settingsBlockText(
    billConfig.settings,
    billConfig.fromCache,
    !newMember.PlanPeriod || newMember.PlanPeriod === 'Daily' || newMember.MembershipExpiryDate
      ? []
      : ['admissionExpiryDays']
  );

  const handleCreateMember = async () => {
    const errs = validateAddMember();
    if (Object.keys(errs).length > 0) {
      setFormErrors(errs);
      return;
    }
    const blockText = billConfig.loaded ? addBlockText : SETTINGS_LOADING_TEXT;
    if (blockText) {
      showToast(blockText, 'error');
      return;
    }
    setFormErrors({});
    setIsSubmitting(true);

    let persistedPhotoUri = null;
    try {
      const ageNum = newMember.Age.trim() ? parseInt(newMember.Age.trim(), 10) : null;
      const rawReceipt = newMember.MembershipReceiptnumber.trim();
      const parsedReceipt = rawReceipt ? parseInt(rawReceipt, 10) : null;
      const hasTypedReceipt =
        receiptTouchedRef.current && parsedReceipt !== null && !Number.isNaN(parsedReceipt);
      const heightNum = newMember.height.trim() ? parseFloat(newMember.height.trim()) : null;
      const weightNum = newMember.weight.trim() ? parseInt(newMember.weight.trim(), 10) : null;

      const payload = {
        Name: newMember.Name.trim(),
        MembershipReceiptnumber: hasTypedReceipt ? parsedReceipt : null,
        clientNumberTyped: hasTypedReceipt,
        Gender: newMember.Gender || 'Male',
        Age: ageNum,
        height: heightNum,
        weight: weightNum,
        DateOfJoining: newMember.DateOfJoining || null,
        DateOfReJoin: newMember.DateOfReJoin || null,
        PlanPeriod: newMember.PlanPeriod || null,
        PlanType: newMember.PlanType || null,
        Billtype: 'Admission',
        LastPaymentDate: newMember.DateOfJoining || null,
        extraDays: 0,
        agreeTerms: true,
        paymentMode: 'CASH',
        NextDuedate: newMember.NextDuedate || null,
        MembershipExpiryDate: newMember.MembershipExpiryDate || null,
        Aadhaar: newMember.Aadhaar.trim() || null,
        Address: newMember.Address.trim() || null,
        Mobile: newMember.Mobile.trim() || null,
        Whatsapp: newMember.Whatsapp.trim() || null,
        Remark: newMember.Remark.trim() || null,
      };

      if (pickedPhoto?.uri) {
        persistedPhotoUri = await persistUploadFile(
          pickedPhoto.uri,
          pickedPhoto.fileName,
          pickedPhoto.mimeType
        );
        const res = await api.postGroup([
          {
            method: 'POST',
            path: '/api/members',
            body: payload,
            entityType: 'member',
            label: `Add member: ${payload.Name}`,
          },
          {
            method: 'POST',
            path: '/api/members/{memberId}/image',
            requestType: 'multipart',
            entityType: 'member_photo_upload',
            label: `Upload photo: ${payload.Name}`,
            body: {
              __type: 'multipart',
              fileUri: persistedPhotoUri,
              fileName: pickedPhoto.fileName || 'photo.jpg',
              mimeType: pickedPhoto.mimeType || 'image/jpeg',
              fieldName: 'file',
              pathTemplate: '/api/members/{memberId}/image',
              memberName: payload.Name,
            },
          },
        ]);

        if (res.ok) {
          showToast(
            res.queued ? 'Saved offline, will sync' : 'Member added successfully!',
            'success'
          );
          closeAddModal();
          if (!res.queued) {
            fetchMembers(1, false, { forceCacheRefresh: true });
          }
        } else if (res.failedStepIndex === 1) {
          // Step 0 succeeded (member exists on server), only photo upload failed
          await deleteLocalUploadFile(persistedPhotoUri);
          showToast(
            `Member added, but photo upload failed: ${res.error || 'upload error'}`,
            'warning'
          );
          closeAddModal();
          fetchMembers(1, false, { forceCacheRefresh: true });
        } else {
          await deleteLocalUploadFile(persistedPhotoUri);
          showToast(api.extractErrorMessage(res.data, res.error || 'Failed to add member'), 'error');
        }
      } else {
        const res = await api.post('/api/members', payload);
        if (res.ok) {
          showToast(
            res.queued ? 'Saved offline, will sync' : 'Member added successfully!',
            'success'
          );
          closeAddModal();
          if (!res.queued) {
            fetchMembers(1, false, { forceCacheRefresh: true });
          }
        } else {
          showToast(api.extractErrorMessage(res.data, res.error || 'Failed to add member'), 'error');
        }
      }
    } catch (e) {
      if (persistedPhotoUri) {
        await deleteLocalUploadFile(persistedPhotoUri);
      }
      showToast('Network error while creating member', 'error');
    } finally {
      setIsSubmitting(false);
    }
  };

  const getStatusBadge = (status) => {
    const s = (status || 'UNKNOWN').toUpperCase();
    if (s.includes('ARCHIVED')) return <Badge label="ARCHIVED" type="danger" size="sm" />;
    if (s.includes('INACTIVE')) return <Badge label="INACTIVE" type="info" size="sm" />;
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

  const openMemberDetail = (item) => {
    navigation?.navigate?.('MemberDetail', {
      memberId: item.id || item._id,
      member: item,
    });
  };

  const addPlanTypeOptions = useMemo(
    () => (getPlanTypes(memberMatrix) || []).map((p) => ({ label: p, value: p })),
    [memberMatrix]
  );

  const addPlanPeriodOptions = useMemo(() => {
    const periods = newMember.PlanType
      ? getPlanPeriods(memberMatrix, newMember.PlanType)
      : [];
    return (periods || []).map((p) => ({ label: p, value: p }));
  }, [memberMatrix, newMember.PlanType]);

  const filterPlanTypeOptions = useMemo(
    () => [
      { label: 'All', value: 'All' },
      ...uniquePlanTypes.map((p) => ({ label: p, value: p })),
    ],
    [uniquePlanTypes]
  );

  const filterPlanPeriodOptions = useMemo(
    () => [
      { label: 'All', value: 'All' },
      ...uniquePlanPeriods.map((p) => ({ label: p, value: p })),
    ],
    [uniquePlanPeriods]
  );

  const renderMemberItem = ({ item }) => {
    const itemId = String(item.id || item._id || '');
    const isSelected = !item._isPendingSync && selectedIds.includes(itemId);

    return (
      <TouchableOpacity
        testID={`member-card-${itemId}`}
        activeOpacity={0.8}
        onPress={() => openMemberDetail(item)}
        style={[
          styles.memberCard,
          {
            backgroundColor: theme.colors.card,
            borderColor: isSelected
              ? colors.primary
              : item._isPendingSync
              ? 'rgba(245, 158, 11, 0.4)'
              : theme.colors.cardBorder,
          },
        ]}
      >
        <View style={styles.avatarWrap}>
          <MemberAvatar uri={item.imageUrl} name={item.Name} />
        </View>

        <View style={styles.cardBody}>
          <View style={styles.cardHeader}>
            <View style={styles.headerInfo}>
              <Text style={[styles.memberName, { color: theme.colors.text }]} numberOfLines={1}>
                {item.Name}
              </Text>
              <View style={styles.receiptRow}>
                <Text
                  style={[
                    styles.receiptText,
                    { color: item._isPendingSync ? colors.warning : theme.colors.textDim },
                  ]}
                >
                  {item._isPendingSync
                    ? 'Pending sync'
                    : `#${item.MembershipReceiptnumber || 'REC-N/A'}`}
                </Text>
                {(item.PlanType || item.PlanPeriod) && (
                  <>
                    <Text style={[styles.bullet, { color: theme.colors.textDim }]}>•</Text>
                    <Text style={[styles.planText, { color: colors.primary }]} numberOfLines={1}>
                      {item.PlanType || 'Standard'}
                      {item.PlanPeriod ? ` (${item.PlanPeriod})` : ''}
                    </Text>
                  </>
                )}
              </View>
            </View>

            <View style={styles.rightHeaderControls}>
              <View style={styles.badgeContainer}>
                {item._isPendingSync
                  ? getPendingSyncBadge(item._syncStatus)
                  : getStatusBadge(
                      item.isDeleted
                        ? 'Archived'
                        : item.computed_status || deriveStatusFromDueDate(item.NextDuedate)
                    )}
              </View>
              {!item._isPendingSync && (
                <TouchableOpacity
                  testID={`member-select-${itemId}`}
                  onPress={() => toggleSelectId(itemId)}
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                  style={styles.checkboxBtn}
                  accessibilityLabel="Select member"
                >
                  <Ionicons
                    name={isSelected ? 'checkbox' : 'square-outline'}
                    size={20}
                    color={isSelected ? colors.primary : theme.colors.textDim}
                  />
                </TouchableOpacity>
              )}
            </View>
          </View>

          <View style={[styles.metaLines, { borderTopColor: theme.colors.border }]}>
            <View style={styles.metaGrid}>
              <View style={styles.metaCell}>
                <Text style={[styles.footerLabel, { color: theme.colors.textDim }]}>Due</Text>
                <Text
                  style={[
                    styles.metaValue,
                    { color: item._isPendingSync ? colors.warning : theme.colors.text },
                  ]}
                  numberOfLines={1}
                >
                  {item._isPendingSync
                    ? 'Pending sync'
                    : item.NextDuedate
                    ? String(item.NextDuedate).split('T')[0]
                    : 'N/A'}
                </Text>
              </View>
            </View>

            <View style={styles.actionsRow}>
              {item.Mobile || item.Whatsapp ? (
                <>
                  {item.Mobile ? (
                    <TouchableOpacity
                      onPress={() => handleCall(item.Mobile)}
                      style={[styles.actionBtn, { backgroundColor: `${colors.info}15` }]}
                      accessibilityLabel="Call Member"
                    >
                      <Ionicons name="call" size={16} color={colors.info} />
                    </TouchableOpacity>
                  ) : null}

                  <TouchableOpacity
                    onPress={() => handleWhatsApp(item.Whatsapp || item.Mobile, item.Name)}
                    style={[styles.actionBtn, { backgroundColor: `${colors.success}15` }]}
                    accessibilityLabel="WhatsApp Member"
                  >
                    <Ionicons name="logo-whatsapp" size={16} color={colors.success} />
                  </TouchableOpacity>
                </>
              ) : null}

              <TouchableOpacity
                onPress={() => openMemberDetail(item)}
                style={[styles.actionBtn, { backgroundColor: theme.colors.surfaceElevated }]}
              >
                <Ionicons name="chevron-forward" size={16} color={theme.colors.textMuted} />
              </TouchableOpacity>
            </View>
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
          {/* Search & Filter Section */}
          <View style={styles.searchSection}>
            <Input
              testID="members-search-input"
              placeholder="Search by name, phone or receipt..."
              value={searchTerm}
              onChangeText={setSearchTerm}
              leftIcon={<Ionicons name="search" size={18} color={theme.colors.textDim} />}
              rightIcon={
                searchTerm ? (
                  <TouchableOpacity
                    testID="members-search-clear-btn"
                    onPress={() => setSearchTerm('')}
                  >
                    <Ionicons name="close-circle" size={18} color={theme.colors.textDim} />
                  </TouchableOpacity>
                ) : null
              }
              containerStyle={{ marginBottom: 8 }}
            />

            {/* Status Pills */}
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.filterScroll}>
              {STATUS_FILTERS.map((status) => {
                const isActive = filterStatus === status;
                return (
                  <TouchableOpacity
                    key={status}
                    testID={`members-status-${status.toLowerCase()}`}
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

            {/* Action Toolbar: Filters toggle, Select All, Bulk Delete */}
            <View style={styles.toolbarRow}>
              <TouchableOpacity
                testID="members-filters-toggle-btn"
                onPress={() => setIsFiltersOpen((prev) => !prev)}
                style={[
                  styles.toolbarBtn,
                  {
                    backgroundColor: isFiltersOpen ? colors.primaryMuted : theme.colors.card,
                    borderColor: isFiltersOpen ? colors.primary : theme.colors.border,
                  },
                ]}
              >
                <Ionicons
                  name="options-outline"
                  size={15}
                  color={isFiltersOpen ? colors.primary : theme.colors.textMuted}
                />
                <Text
                  style={[
                    styles.toolbarBtnText,
                    { color: isFiltersOpen ? colors.primary : theme.colors.text },
                  ]}
                >
                  Filters{activeAdvancedFilterCount > 0 ? ` (${activeAdvancedFilterCount})` : ''}
                </Text>
              </TouchableOpacity>

              <TouchableOpacity
                testID="members-select-all-btn"
                onPress={handleToggleSelectAll}
                style={[
                  styles.toolbarBtn,
                  {
                    backgroundColor: theme.colors.card,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Ionicons
                  name={selectedIds.length > 0 ? 'checkbox-outline' : 'square-outline'}
                  size={15}
                  color={theme.colors.textMuted}
                />
                <Text style={[styles.toolbarBtnText, { color: theme.colors.text }]}>
                  {selectedIds.length > 0 ? 'Deselect All' : 'Select All'}
                </Text>
              </TouchableOpacity>

              {selectedIds.length > 0 && (
                <TouchableOpacity
                  testID="members-bulk-delete-btn"
                  onPress={handleBulkDelete}
                  disabled={bulkDeleting}
                  style={[
                    styles.toolbarBtn,
                    {
                      backgroundColor: colors.dangerBg,
                      borderColor: 'rgba(239,68,68,0.35)',
                    },
                  ]}
                >
                  <Ionicons name="trash-outline" size={15} color={colors.danger} />
                  <Text style={[styles.toolbarBtnText, { color: colors.danger }]}>
                    {bulkDeleting ? 'Deleting...' : `Delete (${selectedIds.length})`}
                  </Text>
                </TouchableOpacity>
              )}
            </View>

            {/* Advanced Filters Panel */}
            {isFiltersOpen && (
              <View
                testID="members-advanced-filters"
                style={[
                  styles.advancedFiltersBox,
                  {
                    backgroundColor: theme.colors.card,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <View style={styles.twoCol}>
                  <View style={{ flex: 1, marginRight: 8 }}>
                    <SelectField
                      testID="filter-gender"
                      label="Gender"
                      value={filterGender}
                      options={FILTER_GENDER_OPTIONS}
                      onChange={setFilterGender}
                    />
                  </View>
                  <View style={{ flex: 1 }}>
                    <SelectField
                      testID="filter-billtype"
                      label="Bill Type"
                      value={filterBilltype}
                      options={FILTER_BILLTYPE_OPTIONS}
                      onChange={setFilterBilltype}
                    />
                  </View>
                </View>

                <View style={styles.twoCol}>
                  <View style={{ flex: 1, marginRight: 8 }}>
                    <SelectField
                      testID="filter-plantype"
                      label="Plan Type"
                      value={filterPlanType}
                      options={filterPlanTypeOptions}
                      onChange={setFilterPlanType}
                    />
                  </View>
                  <View style={{ flex: 1 }}>
                    <SelectField
                      testID="filter-planperiod"
                      label="Plan Period"
                      value={filterPlanPeriod}
                      options={filterPlanPeriodOptions}
                      onChange={setFilterPlanPeriod}
                    />
                  </View>
                </View>

                <TouchableOpacity
                  testID="members-reset-filters-btn"
                  onPress={resetAllFilters}
                  style={styles.resetFiltersBtn}
                >
                  <Ionicons name="refresh" size={14} color={colors.primary} />
                  <Text style={styles.resetFiltersText}>Reset Filters</Text>
                </TouchableOpacity>
              </View>
            )}

            {/* Active Filter Chips */}
            {hasAnyFilter && (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                style={styles.activeChipsScroll}
              >
                {filterStatus !== 'ALL' && (
                  <TouchableOpacity
                    onPress={() => setFilterStatus('ALL')}
                    style={[styles.activeChip, { backgroundColor: colors.primaryMuted }]}
                  >
                    <Text style={[styles.activeChipText, { color: colors.primary }]}>
                      Status: {filterStatus} ×
                    </Text>
                  </TouchableOpacity>
                )}
                {filterGender !== 'All' && (
                  <TouchableOpacity
                    onPress={() => setFilterGender('All')}
                    style={[styles.activeChip, { backgroundColor: colors.primaryMuted }]}
                  >
                    <Text style={[styles.activeChipText, { color: colors.primary }]}>
                      Gender: {filterGender} ×
                    </Text>
                  </TouchableOpacity>
                )}
                {filterBilltype !== 'All' && (
                  <TouchableOpacity
                    onPress={() => setFilterBilltype('All')}
                    style={[styles.activeChip, { backgroundColor: colors.primaryMuted }]}
                  >
                    <Text style={[styles.activeChipText, { color: colors.primary }]}>
                      Bill Type: {filterBilltype} ×
                    </Text>
                  </TouchableOpacity>
                )}
                {filterPlanType !== 'All' && (
                  <TouchableOpacity
                    onPress={() => setFilterPlanType('All')}
                    style={[styles.activeChip, { backgroundColor: colors.primaryMuted }]}
                  >
                    <Text style={[styles.activeChipText, { color: colors.primary }]}>
                      Plan: {filterPlanType} ×
                    </Text>
                  </TouchableOpacity>
                )}
                {filterPlanPeriod !== 'All' && (
                  <TouchableOpacity
                    onPress={() => setFilterPlanPeriod('All')}
                    style={[styles.activeChip, { backgroundColor: colors.primaryMuted }]}
                  >
                    <Text style={[styles.activeChipText, { color: colors.primary }]}>
                      Duration: {filterPlanPeriod} ×
                    </Text>
                  </TouchableOpacity>
                )}
                <TouchableOpacity
                  testID="members-clear-filters-btn"
                  onPress={resetAllFilters}
                  style={styles.clearAllChip}
                >
                  <Text style={styles.clearAllChipText}>Clear All</Text>
                </TouchableOpacity>
              </ScrollView>
            )}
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
                  <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>
                    No members found
                  </Text>
                  <Text style={[styles.emptySubtitle, { color: theme.colors.textDim }]}>
                    {hasAnyFilter
                      ? 'Try adjusting your search or filters'
                      : 'Tap + to register your first gym member'}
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

          {/* Add Member Modal (matches web AddMemberModal.jsx) */}
          <Modal
            visible={isAddModalOpen}
            onClose={closeAddModal}
            isDirty={isAddDirty}
            title="Add Member"
            subtitle="Personal, membership & photo details"
          >
            <View style={styles.addForm}>
              <PhotoPicker
                testID="member-photo-picker"
                label="Passport Photo"
                value={pickedPhoto?.uri || null}
                name={newMember.Name}
                onChange={setPickedPhoto}
                onRemove={() => setPickedPhoto(null)}
              />

              <Input
                testID="member-name-input"
                label="Name"
                placeholder="John Doe"
                value={newMember.Name}
                onChangeText={(t) => setField('Name', t)}
                error={formErrors.Name}
                errorTestID="error-name"
                required
              />

              <View style={styles.twoCol}>
                <Input
                  testID="member-receipt-input"
                  label="Client No."
                  placeholder="Auto"
                  keyboardType="numeric"
                  value={newMember.MembershipReceiptnumber}
                  onChangeText={(t) => setField('MembershipReceiptnumber', t)}
                  error={formErrors.MembershipReceiptnumber}
                  errorTestID="error-receipt"
                  containerStyle={{ flex: 1, marginRight: 8 }}
                />
                <View style={{ flex: 1 }}>
                  <SelectField
                    testID="member-gender-select"
                    label="Gender"
                    value={newMember.Gender}
                    options={GENDER_OPTIONS}
                    onChange={(v) => setField('Gender', v)}
                  />
                </View>
              </View>

              <View style={styles.twoCol}>
                <Input
                  testID="member-age-input"
                  label="Age"
                  placeholder="25"
                  keyboardType="numeric"
                  value={newMember.Age}
                  onChangeText={(t) => setField('Age', t)}
                  error={formErrors.Age}
                  errorTestID="error-age"
                  containerStyle={{ flex: 1, marginRight: 8 }}
                />
                <Input
                  testID="member-height-input"
                  label="Height"
                  placeholder="e.g. 5.8"
                  keyboardType="decimal-pad"
                  value={newMember.height}
                  onChangeText={(t) => setField('height', t)}
                  error={formErrors.height}
                  errorTestID="error-height"
                  containerStyle={{ flex: 1, marginRight: 8 }}
                />
                <Input
                  testID="member-weight-input"
                  label="Weight (kg)"
                  placeholder="70"
                  keyboardType="numeric"
                  value={newMember.weight}
                  onChangeText={(t) => setField('weight', t)}
                  error={formErrors.weight}
                  errorTestID="error-weight"
                  containerStyle={{ flex: 1 }}
                />
              </View>

              <View style={styles.twoCol}>
                <Input
                  testID="member-mobile-input"
                  label="Mobile"
                  placeholder="9876543210"
                  keyboardType="phone-pad"
                  value={newMember.Mobile}
                  onChangeText={(t) => setField('Mobile', t)}
                  error={formErrors.Mobile}
                  errorTestID="error-mobile"
                  containerStyle={{ flex: 1, marginRight: 8 }}
                />
                <Input
                  testID="member-whatsapp-input"
                  label="WhatsApp"
                  placeholder="9876543210"
                  keyboardType="phone-pad"
                  value={newMember.Whatsapp}
                  onChangeText={(t) => setField('Whatsapp', t)}
                  error={formErrors.Whatsapp}
                  errorTestID="error-whatsapp"
                  containerStyle={{ flex: 1 }}
                />
              </View>

              <Input
                testID="member-aadhaar-input"
                label="Aadhaar"
                placeholder="12-digit Aadhaar"
                keyboardType="numeric"
                value={newMember.Aadhaar}
                onChangeText={(t) => setField('Aadhaar', t)}
                error={formErrors.Aadhaar}
                errorTestID="error-aadhaar"
              />

              <Input
                testID="member-address-input"
                label="Address"
                placeholder="Street, city..."
                value={newMember.Address}
                onChangeText={(t) => setField('Address', t)}
                error={formErrors.Address}
                errorTestID="error-address"
              />

              <View style={styles.twoCol}>
                <View style={{ flex: 1, marginRight: 8 }}>
                  <DateField
                    testID="member-doj-date"
                    label="Joining Date"
                    value={newMember.DateOfJoining}
                    onChange={(v) => setField('DateOfJoining', v)}
                  />
                </View>
                <View style={{ flex: 1 }}>
                  <DateField
                    testID="member-lastpay-date"
                    label="Last Payment Date"
                    value={newMember.LastPaymentDate}
                    onChange={(v) => setField('LastPaymentDate', v)}
                  />
                </View>
              </View>

              <SettingsNeeded
                testID="member-settings-error"
                message={
                  billConfig.loaded
                    ? addBlockText || (billConfig.pricesFailed ? PRICES_FAILED_TEXT : '')
                    : ''
                }
                onRetry={loadAddConfig}
              />

              <View style={styles.twoCol}>
                <View style={{ flex: 1, marginRight: 8 }}>
                  <SelectField
                    testID="member-plantype-select"
                    label="Plan Type"
                    value={newMember.PlanType}
                    options={addPlanTypeOptions}
                    onChange={(v) => setField('PlanType', v)}
                  />
                </View>
                <View style={{ flex: 1 }}>
                  <SelectField
                    testID="member-planperiod-select"
                    label="Duration"
                    value={newMember.PlanPeriod}
                    options={addPlanPeriodOptions}
                    onChange={(v) => setField('PlanPeriod', v)}
                    disabled={!newMember.PlanType}
                  />
                </View>
              </View>

              <View style={styles.twoCol}>
                <View style={{ flex: 1, marginRight: 8 }}>
                  <DateField
                    testID="member-nextdue-date"
                    label="Next Due Date"
                    value={newMember.NextDuedate}
                    onChange={(v) => setField('NextDuedate', v)}
                  />
                </View>
                <View style={{ flex: 1 }}>
                  <DateField
                    testID="member-expiry-date"
                    label="Admission Expiry Date"
                    value={newMember.MembershipExpiryDate}
                    onChange={(v) => setField('MembershipExpiryDate', v)}
                  />
                </View>
              </View>

              <Input
                testID="member-remark-input"
                label="Remark"
                placeholder="Optional notes"
                value={newMember.Remark}
                onChangeText={(t) => setField('Remark', t)}
                error={formErrors.Remark}
                errorTestID="error-remark"
                multiline
                numberOfLines={2}
              />

              <Button
                testID="member-create-submit-btn"
                title="Save Member"
                loading={isSubmitting}
                onPress={handleCreateMember}
                style={{ marginTop: 8 }}
              />
            </View>
          </Modal>

          <TouchableOpacity
            testID="members-add-btn"
            onPress={() => setIsAddModalOpen(true)}
            style={styles.fabAddBtn}
            activeOpacity={0.85}
            accessibilityLabel="Add New Member"
          >
            <Ionicons name="person-add" size={24} color="#fff" />
          </TouchableOpacity>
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
  toolbarRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 8,
  },
  toolbarBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 10,
    borderWidth: 1,
  },
  toolbarBtnText: {
    fontSize: 12,
    fontWeight: '600',
  },
  advancedFiltersBox: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 12,
    marginBottom: 8,
  },
  resetFiltersBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 4,
    paddingTop: 4,
  },
  resetFiltersText: {
    color: colors.primary,
    fontSize: 12,
    fontWeight: '700',
  },
  activeChipsScroll: {
    flexDirection: 'row',
    marginBottom: 6,
  },
  activeChip: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 9999,
    marginRight: 6,
  },
  activeChipText: {
    fontSize: 11,
    fontWeight: '600',
  },
  clearAllChip: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    justifyContent: 'center',
  },
  clearAllChipText: {
    color: colors.danger,
    fontSize: 11,
    fontWeight: '700',
  },
  listContent: {
    padding: 16,
    paddingTop: 8,
  },
  memberCard: {
    flexDirection: 'row',
    borderRadius: 16,
    borderWidth: 1,
    marginBottom: 12,
    overflow: 'hidden',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.15,
    shadowRadius: 4,
    elevation: 2,
  },
  avatarWrap: {
    width: 88,
    alignSelf: 'stretch',
  },
  cardBody: {
    flex: 1,
    padding: 12,
  },
  cardHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  avatar: {
    flex: 1,
    width: '100%',
    backgroundColor: `${colors.primary}25`,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarImage: {
    flex: 1,
    width: '100%',
    height: '100%',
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
    flexShrink: 1,
  },
  rightHeaderControls: {
    flexDirection: 'row',
    alignItems: 'center',
    marginLeft: 8,
  },
  badgeContainer: {
    marginRight: 6,
  },
  checkboxBtn: {
    padding: 2,
  },
  metaLines: {
    borderTopWidth: 1,
    marginTop: 8,
    paddingTop: 8,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  metaGrid: {
    flex: 1,
    flexDirection: 'row',
    gap: 10,
  },
  metaCell: {
    flex: 1,
  },
  metaValue: {
    fontSize: 12,
    fontWeight: '600',
    marginTop: 2,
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
  addForm: {
    paddingBottom: 8,
  },
  twoCol: {
    flexDirection: 'row',
  },
});
