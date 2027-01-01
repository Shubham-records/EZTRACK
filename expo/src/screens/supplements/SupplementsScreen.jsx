import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  View,
  Text,
  StyleSheet,
  FlatList,
  TouchableOpacity,
  RefreshControl,
  ActivityIndicator,
  ScrollView,
  Alert,
  Image,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../../context/ThemeContext';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { useSync } from '../../context/SyncContext';
import { useGymSettings, lowStockLimit } from '../../services/gymSettings';
import { api } from '../../services/api';
import {
  loadProductsCache,
  filterProducts,
  refreshAllProductsCache,
  upsertProductInCache,
  removeProductFromCache,
  applyProductOutboxOverlay,
  getPendingProductCreatePhotoMap,
} from '../../services/catalogCache';
import { persistUploadFile, deleteLocalUploadFile } from '../../services/uploadQueue';
import { OUTBOX_STATUS, computePendingStockDeductions } from '../../services/outbox';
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

const PAGE_SIZE = 30;

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

const MONTH_OPTIONS = MONTHS.map((m) => ({ label: m, value: m }));

const STATUS_FILTER_OPTIONS = [
  { label: 'All', value: 'All' },
  { label: 'Active', value: 'Active' },
  { label: 'Archived', value: 'Archived' },
];

const QTY_FILTER_OPTIONS = [
  { label: 'All', value: 'All' },
  { label: '5 or less', value: '5 or less' },
];

const EXPIRY_FILTER_OPTIONS = [
  { label: 'All', value: 'All' },
  { label: 'Expiring in 2 months', value: 'Expiring in 2 months' },
];

const ALPHANUMERIC_PATTERN = /^[A-Za-z0-9\s.\-()]+$/;
const WEIGHT_PATTERN = /^[0-9]+(\.[0-9]+)?$/;

const getInitialFormData = () => ({
  Year: String(new Date().getFullYear()),
  Month: MONTHS[new Date().getMonth()],
  Brand: '',
  ProductName: '',
  Flavour: '',
  Weight: '',
  Quantity: '',
  MRPPrice: '',
  LandingPrice: '',
  SellingPrice: '',
  TotalPrice: '',
  ProfitAmount: '',
  ExpiryDate: '',
  Remark: '',
});

const computeTotals = (quantity, landingPrice, sellingPrice) => {
  const qty = parseFloat(quantity) || 0;
  const landing = parseFloat(landingPrice) || 0;
  const selling = parseFloat(sellingPrice) || 0;
  const TotalPrice = qty > 0 && landing > 0 ? (qty * landing).toFixed(2) : '';
  const ProfitAmount = selling > 0 && landing > 0 ? (selling - landing).toFixed(2) : '';
  return { TotalPrice, ProfitAmount };
};

const isExpiringWithinTwoMonths = (expiryDateStr) => {
  if (!expiryDateStr) return false;
  const clean = String(expiryDateStr).trim().slice(0, 10);
  const m = clean.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const expiry = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (Number.isNaN(expiry.getTime())) return false;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const twoMonthsLater = new Date(today.getTime() + 60 * 24 * 60 * 60 * 1000);
  return expiry >= today && expiry <= twoMonthsLater;
};

function ProductThumb({ uri, name }) {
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
        style={styles.thumbImage}
        resizeMode="cover"
        onError={() => setFailed(true)}
      />
    );
  }

  return (
    <View style={styles.thumbPlaceholder}>
      <Text style={styles.thumbInitials}>{initials}</Text>
    </View>
  );
}

export default function SupplementsScreen({ navigation }) {
  const { theme } = useTheme();
  const { userRole, gymId } = useAuth();
  const { showToast } = useToast();
  const { items: outboxItems, lastSyncedAt, isOnline } = useSync();
  const gymSettings = useGymSettings(gymId, lastSyncedAt);

  const [supplements, setSupplements] = useState([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [forbidden, setForbidden] = useState(userRole === 'STAFF');
  const [forbiddenDetail, setForbiddenDetail] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [totalRecords, setTotalRecords] = useState(0);
  const [allBrands, setAllBrands] = useState([]);

  // Web parity filters (table.jsx)
  const [isFiltersOpen, setIsFiltersOpen] = useState(false);
  const [filterYear, setFilterYear] = useState('All');
  const [filterMonth, setFilterMonth] = useState('All');
  const [filterBrand, setFilterBrand] = useState('All');
  const [filterWeight, setFilterWeight] = useState('All');
  const [filterStatus, setFilterStatus] = useState('All');
  const [filterQtyLimit, setFilterQtyLimit] = useState('All');
  const [filterExpiryLimit, setFilterExpiryLimit] = useState('All');

  // Bulk select / delete
  const [selectedIds, setSelectedIds] = useState([]);
  const [bulkDeleting, setBulkDeleting] = useState(false);

  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [showingCache, setShowingCache] = useState(false);

  // Form state for adding supplement (matches AddProteinModal.jsx)
  const [form, setForm] = useState(getInitialFormData);
  const [initialFormSnapshot, setInitialFormSnapshot] = useState(getInitialFormData);
  const [pickedPhoto, setPickedPhoto] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [formErrors, setFormErrors] = useState({});

  const isFormDirty = useMemo(() => {
    if (!isAddModalOpen) return false;
    return Boolean(
      pickedPhoto || JSON.stringify(form) !== JSON.stringify(initialFormSnapshot)
    );
  }, [isAddModalOpen, form, initialFormSnapshot, pickedPhoto]);

  const setFormField = (field, value) => {
    setForm((prev) => {
      const next = { ...prev, [field]: value };
      if (field === 'Quantity' || field === 'LandingPrice' || field === 'SellingPrice') {
        const computed = computeTotals(next.Quantity, next.LandingPrice, next.SellingPrice);
        next.TotalPrice = computed.TotalPrice;
        next.ProfitAmount = computed.ProfitAmount;
      }
      return next;
    });
    setFormErrors((e) => (e[field] ? { ...e, [field]: undefined } : e));
  };

  const openAddModal = () => {
    const fresh = getInitialFormData();
    setForm(fresh);
    setInitialFormSnapshot(fresh);
    setPickedPhoto(null);
    setFormErrors({});
    setIsAddModalOpen(true);
  };

  const closeAddModal = () => {
    const fresh = getInitialFormData();
    setIsAddModalOpen(false);
    setForm(fresh);
    setInitialFormSnapshot(fresh);
    setPickedPhoto(null);
    setFormErrors({});
  };

  useEffect(() => {
    if (userRole === 'STAFF') return;
    api
      .get('/api/proteins/brands')
      .then((res) => {
        if (res.ok && Array.isArray(res.data)) {
          setAllBrands(res.data.filter(Boolean));
        }
      })
      .catch(() => {});
  }, [userRole]);

  const fetchSupplements = useCallback(
    async (pageNum = 1, shouldAppend = false, { forceCacheRefresh = false } = {}) => {
      if (userRole === 'STAFF') {
        setForbidden(true);
        setSupplements([]);
        setLoading(false);
        setRefreshing(false);
        return;
      }
      try {
        if (pageNum === 1) setLoading(true);
        const params = new URLSearchParams();
        params.set('page', String(pageNum));
        params.set('page_size', String(PAGE_SIZE));
        if (searchTerm.trim()) params.set('search', searchTerm.trim());
        if (filterStatus === 'Archived') params.set('show_deleted', 'true');
        if (filterQtyLimit === '5 or less') params.set('qty_five_or_less', 'true');
        if (filterExpiryLimit === 'Expiring in 2 months') params.set('expiring_soon', 'true');
        if (filterBrand !== 'All') params.set('brand', filterBrand);

        const res = await api.get(`/api/proteins/?${params.toString()}`);
        if (res.status === 403) {
          setForbidden(true);
          setForbiddenDetail(api.extractErrorMessage(res.data, ''));
          setSupplements([]);
          return;
        }
        if (res.ok && res.data) {
          setForbidden(false);
          setShowingCache(false);
          const list = Array.isArray(res.data) ? res.data : res.data.data || [];
          const total = typeof res.data.total === 'number' ? res.data.total : list.length;
          const totalPages =
            typeof res.data.totalPages === 'number'
              ? res.data.totalPages
              : Math.ceil(total / PAGE_SIZE);

          if (shouldAppend) {
            setSupplements((prev) => {
              const seen = new Set(prev.map((p) => String(p.id || p._id)));
              const uniqueNew = list.filter((p) => !seen.has(String(p.id || p._id)));
              return [...prev, ...uniqueNew];
            });
          } else {
            setSupplements(list);
            setSelectedIds([]);
          }

          setTotalRecords(total);
          setPage(pageNum);
          setHasMore(
            !Array.isArray(res.data) &&
              pageNum < totalPages &&
              pageNum * PAGE_SIZE < total &&
              list.length > 0
          );

          if (pageNum === 1 && filterStatus !== 'Archived') {
            refreshAllProductsCache(gymId, { force: forceCacheRefresh }).catch(() => {});
          }
        } else if (res.status === 0) {
          if (pageNum === 1) {
            const cached = await loadProductsCache(gymId);
            if (cached) {
              setSupplements(filterProducts(cached.list, searchTerm));
              setHasMore(false);
              setTotalRecords(cached.list.length);
              setShowingCache(true);
            } else {
              setSupplements([]);
              setHasMore(false);
            }
          }
        } else if (!shouldAppend) {
          setSupplements([]);
          setHasMore(false);
        }
      } catch (e) {
        showToast('Failed to load supplements', 'error');
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [
      searchTerm,
      filterStatus,
      filterQtyLimit,
      filterExpiryLimit,
      filterBrand,
      showToast,
      userRole,
      gymId,
    ]
  );

  useEffect(() => {
    const timer = setTimeout(() => {
      fetchSupplements(1, false);
    }, 300);
    return () => clearTimeout(timer);
  }, [fetchSupplements]);

  useEffect(() => {
    if (lastSyncedAt && isOnline) {
      fetchSupplements(1, false);
    }
  }, [lastSyncedAt, isOnline, fetchSupplements]);

  useEffect(() => {
    if (!navigation?.addListener) return;
    const unsubscribe = navigation.addListener('focus', () => {
      fetchSupplements(1, false);
    });
    return unsubscribe;
  }, [navigation, fetchSupplements]);

  const pendingStockDeductions = useMemo(
    () => computePendingStockDeductions(outboxItems),
    [outboxItems]
  );

  const onRefresh = () => {
    setRefreshing(true);
    fetchSupplements(1, false, { forceCacheRefresh: true });
  };

  const loadMore = () => {
    if (!loading && hasMore) {
      fetchSupplements(page + 1, true);
    }
  };

  const pendingSupplements = useMemo(() => {
    const photoMap = getPendingProductCreatePhotoMap(outboxItems);
    return (outboxItems || [])
      .filter((item) => item.entity_type === 'protein' && item.status !== OUTBOX_STATUS.DONE)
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
          ProductName: body.ProductName || 'New Supplement',
          Brand: body.Brand || '',
          Flavour: body.Flavour || '',
          Weight: body.Weight || '',
          Quantity: Number(body.Quantity) || 0,
          MRPPrice: Number(body.MRPPrice) || 0,
          LandingPrice: Number(body.LandingPrice) || 0,
          SellingPrice: Number(body.SellingPrice) || 0,
          imageUrl: localPhoto || null,
          hasImage: Boolean(localPhoto),
        };
      });
  }, [outboxItems]);

  const overlaidServerSupplements = useMemo(
    () => applyProductOutboxOverlay(supplements, outboxItems),
    [supplements, outboxItems]
  );

  const uniqueYears = useMemo(
    () =>
      Array.from(
        new Set(overlaidServerSupplements.map((item) => item.Year).filter(Boolean).map(String))
      ).sort(),
    [overlaidServerSupplements]
  );

  const uniqueMonths = useMemo(
    () =>
      Array.from(
        new Set(overlaidServerSupplements.map((item) => item.Month).filter(Boolean).map(String))
      ).sort(),
    [overlaidServerSupplements]
  );

  const uniqueBrands = useMemo(
    () =>
      Array.from(
        new Set([
          ...allBrands,
          ...overlaidServerSupplements.map((item) => item.Brand).filter(Boolean).map(String),
        ])
      ).sort(),
    [allBrands, overlaidServerSupplements]
  );

  const uniqueWeights = useMemo(
    () =>
      Array.from(
        new Set(overlaidServerSupplements.map((item) => item.Weight).filter(Boolean).map(String))
      ).sort(),
    [overlaidServerSupplements]
  );

  const yearFilterOptions = useMemo(
    () => [{ label: 'All', value: 'All' }, ...uniqueYears.map((y) => ({ label: y, value: y }))],
    [uniqueYears]
  );

  const monthFilterOptions = useMemo(
    () => [{ label: 'All', value: 'All' }, ...uniqueMonths.map((m) => ({ label: m, value: m }))],
    [uniqueMonths]
  );

  const brandFilterOptions = useMemo(
    () => [{ label: 'All', value: 'All' }, ...uniqueBrands.map((b) => ({ label: b, value: b }))],
    [uniqueBrands]
  );

  const weightFilterOptions = useMemo(
    () => [{ label: 'All', value: 'All' }, ...uniqueWeights.map((w) => ({ label: w, value: w }))],
    [uniqueWeights]
  );

  const filteredSupplements = useMemo(() => {
    const query = searchTerm.trim().toLowerCase();

    const matchesFilters = (p) => {
      if (filterYear !== 'All' && String(p.Year || '') !== filterYear) return false;
      if (filterMonth !== 'All' && String(p.Month || '') !== filterMonth) return false;
      if (filterBrand !== 'All' && String(p.Brand || '') !== filterBrand) return false;
      if (filterWeight !== 'All' && String(p.Weight || '') !== filterWeight) return false;
      if (filterStatus === 'Active' && p.isDeleted) return false;
      if (filterStatus === 'Archived' && !p.isDeleted) return false;
      if (filterQtyLimit === '5 or less' && (Number(p.Quantity) || 0) > 5) return false;
      if (filterExpiryLimit === 'Expiring in 2 months' && !isExpiringWithinTwoMonths(p.ExpiryDate)) {
        return false;
      }
      return true;
    };

    const matchingPending =
      filterStatus !== 'Archived'
        ? pendingSupplements.filter((p) => {
            if (!matchesFilters(p)) return false;
            if (!query) return true;
            return [p.Brand, p.ProductName, p.Flavour].some((v) =>
              String(v || '').toLowerCase().includes(query)
            );
          })
        : [];

    const matchingServer = overlaidServerSupplements.filter(matchesFilters);
    return [...matchingPending, ...matchingServer];
  }, [
    pendingSupplements,
    overlaidServerSupplements,
    filterYear,
    filterMonth,
    filterBrand,
    filterWeight,
    filterStatus,
    filterQtyLimit,
    filterExpiryLimit,
    searchTerm,
  ]);

  const selectableIds = useMemo(
    () =>
      filteredSupplements
        .filter((p) => !p._isPendingSync && (p.id || p._id))
        .map((p) => String(p.id || p._id)),
    [filteredSupplements]
  );

  const activeFilterCount = useMemo(() => {
    let count = 0;
    if (filterYear !== 'All') count += 1;
    if (filterMonth !== 'All') count += 1;
    if (filterBrand !== 'All') count += 1;
    if (filterWeight !== 'All') count += 1;
    if (filterStatus !== 'All') count += 1;
    if (filterQtyLimit !== 'All') count += 1;
    if (filterExpiryLimit !== 'All') count += 1;
    return count;
  }, [
    filterYear,
    filterMonth,
    filterBrand,
    filterWeight,
    filterStatus,
    filterQtyLimit,
    filterExpiryLimit,
  ]);

  const hasAnyFilter = activeFilterCount > 0 || Boolean(searchTerm.trim());

  const resetAllFilters = () => {
    setFilterYear('All');
    setFilterMonth('All');
    setFilterBrand('All');
    setFilterWeight('All');
    setFilterStatus('All');
    setFilterQtyLimit('All');
    setFilterExpiryLimit('All');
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
              const res = await api.post(
                '/api/proteins/bulk-delete',
                { ids: selectedIds },
                { skipOfflineQueue: true }
              );
              if (res.ok) {
                const count = res.data?.count ?? selectedIds.length;
                for (const id of selectedIds) {
                  await removeProductFromCache(id, gymId);
                }
                showToast(`Successfully deleted ${count} items`, 'success');
                setSelectedIds([]);
                fetchSupplements(1, false, { forceCacheRefresh: true });
              } else {
                showToast(
                  api.extractErrorMessage(res.data, res.error || 'Failed to delete items'),
                  'error'
                );
              }
            } catch (_) {
              showToast('Failed to delete selected supplements', 'error');
            } finally {
              setBulkDeleting(false);
            }
          },
        },
      ]
    );
  };

  const validateAddForm = () => {
    const errs = {};
    const yearStr = String(form.Year || '').trim();
    if (!yearStr || !/^\d{4}$/.test(yearStr)) {
      errs.Year = 'Valid 4-digit year is required';
    }

    if (!form.Month) {
      errs.Month = 'Month is required';
    }

    const brand = form.Brand.trim();
    if (!brand) {
      errs.Brand = 'Brand name is required';
    } else if (brand.length > 50 || !ALPHANUMERIC_PATTERN.test(brand)) {
      errs.Brand =
        'Brand name must contain only letters, numbers, spaces, dots, hyphens, and parentheses';
    }

    const productName = form.ProductName.trim();
    if (!productName) {
      errs.ProductName = 'Product name is required';
    } else if (productName.length > 60 || !ALPHANUMERIC_PATTERN.test(productName)) {
      errs.ProductName =
        'Product name must contain only letters, numbers, spaces, dots, hyphens, and parentheses';
    }

    const flavour = form.Flavour.trim();
    if (!flavour) {
      errs.Flavour = 'Flavour is required';
    } else if (flavour.length > 40 || !ALPHANUMERIC_PATTERN.test(flavour)) {
      errs.Flavour =
        'Flavour must contain only letters, numbers, spaces, dots, hyphens, and parentheses';
    }

    const weight = form.Weight.trim();
    if (!weight) {
      errs.Weight = 'Weight (kg) is required';
    } else if (weight.length > 15 || !WEIGHT_PATTERN.test(weight)) {
      errs.Weight = 'Weight must be a positive number (in kg)';
    }

    const qty = parseInt(form.Quantity, 10);
    if (form.Quantity.trim() === '' || Number.isNaN(qty) || qty < 1 || qty > 99999) {
      errs.Quantity = 'Quantity must be between 1 and 99999';
    }

    const mrp = parseFloat(form.MRPPrice);
    if (form.MRPPrice.trim() === '' || Number.isNaN(mrp) || mrp < 0 || mrp > 99999999) {
      errs.MRPPrice = 'MRP must be 0 or more';
    }

    const landing = parseFloat(form.LandingPrice);
    if (
      form.LandingPrice.trim() === '' ||
      Number.isNaN(landing) ||
      landing < 0 ||
      landing > 99999999
    ) {
      errs.LandingPrice = 'Landing price must be 0 or more';
    }

    const selling = parseFloat(form.SellingPrice);
    if (
      form.SellingPrice.trim() === '' ||
      Number.isNaN(selling) ||
      selling < 0 ||
      selling > 99999999
    ) {
      errs.SellingPrice = 'Selling price must be 0 or more';
    }

    if (!form.ExpiryDate) {
      errs.ExpiryDate = 'Expiry date is required';
    }

    if (form.Remark.length > 200) {
      errs.Remark = 'Remark max 200 characters';
    }

    return errs;
  };

  const handleAddSupplement = async () => {
    const errs = validateAddForm();
    if (Object.keys(errs).length) {
      setFormErrors(errs);
      return;
    }
    setFormErrors({});

    setSubmitting(true);
    let persistedPhotoUri = null;
    try {
      const payload = {
        Year: String(form.Year).trim(),
        Month: form.Month,
        Brand: form.Brand.trim(),
        ProductName: form.ProductName.trim(),
        Flavour: form.Flavour.trim(),
        Weight: form.Weight.trim(),
        Quantity: parseInt(form.Quantity, 10),
        MRPPrice: parseFloat(form.MRPPrice),
        LandingPrice: parseFloat(form.LandingPrice),
        SellingPrice: form.SellingPrice ? parseFloat(form.SellingPrice) : null,
        TotalPrice: form.TotalPrice,
        ProfitAmount: form.ProfitAmount ? parseFloat(form.ProfitAmount) : null,
        ExpiryDate: form.ExpiryDate || null,
        Remark: form.Remark.trim(),
      };

      if (pickedPhoto?.uri) {
        persistedPhotoUri = await persistUploadFile(
          pickedPhoto.uri,
          pickedPhoto.fileName || `protein_${Date.now()}.jpg`,
          pickedPhoto.mimeType || 'image/jpeg'
        );
        const res = await api.postGroup([
          {
            method: 'POST',
            path: '/api/proteins',
            body: payload,
            entityType: 'protein',
            label: `Add supplement: ${payload.ProductName}`,
          },
          {
            method: 'POST',
            path: '/api/proteins/{id}/image',
            requestType: 'multipart',
            entityType: 'protein_photo_upload',
            label: `Upload supplement photo: ${payload.ProductName}`,
            body: {
              __type: 'multipart',
              fileUri: persistedPhotoUri,
              fileName: pickedPhoto.fileName || 'photo.jpg',
              mimeType: pickedPhoto.mimeType || 'image/jpeg',
              fieldName: 'file',
              pathTemplate: '/api/proteins/{id}/image',
              productName: payload.ProductName,
            },
          },
        ]);

        if (res.ok) {
          showToast(
            res.queued ? 'Saved offline, will sync' : 'Supplement added successfully',
            'success'
          );
          closeAddModal();
          if (!res.queued) {
            fetchSupplements(1, false, { forceCacheRefresh: true });
          }
        } else if (res.failedStepIndex === 1) {
          await deleteLocalUploadFile(persistedPhotoUri);
          showToast(
            `Supplement added, but photo upload failed: ${res.error || 'upload error'}`,
            'warning'
          );
          closeAddModal();
          fetchSupplements(1, false, { forceCacheRefresh: true });
        } else {
          await deleteLocalUploadFile(persistedPhotoUri);
          showToast(api.extractErrorMessage(res.data, res.error || 'Failed to add supplement'), 'error');
        }
      } else {
        const res = await api.post('/api/proteins', payload, {
          entityType: 'protein',
          label: `Add supplement: ${payload.ProductName}`,
        });
        if (res.ok) {
          if (!res.queued && res.data) {
            upsertProductInCache(res.data, gymId).catch(() => {});
          }
          showToast(
            res.queued ? 'Saved offline, will sync' : 'Supplement added successfully',
            'success'
          );
          closeAddModal();
          if (!res.queued) {
            fetchSupplements(1, false, { forceCacheRefresh: true });
          }
        } else {
          showToast(api.extractErrorMessage(res.data, res.error || 'Failed to add supplement'), 'error');
        }
      }
    } catch (e) {
      if (persistedPhotoUri) {
        await deleteLocalUploadFile(persistedPhotoUri);
      }
      showToast('Network error while adding supplement', 'error');
    } finally {
      setSubmitting(false);
    }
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

  const openSupplementDetail = (item) => {
    navigation?.navigate?.('SupplementDetail', {
      proteinId: item.id || item._id,
      protein: item,
    });
  };

  const renderProductItem = ({ item }) => {
    const itemId = String(item.id || item._id || '');
    const isSelected = !item._isPendingSync && selectedIds.includes(itemId);
    const pendingSold = pendingStockDeductions[itemId] || 0;
    const effectiveQty = Math.max(0, (Number(item.Quantity) || 0) - pendingSold);
    const lowLimit = lowStockLimit(item, gymSettings);
    const isLowStock = lowLimit !== null && effectiveQty <= lowLimit;
    const isOutOfStock = effectiveQty <= 0;
    const weightDisplay = item.Weight
      ? /^\d+(\.\d+)?$/.test(String(item.Weight))
        ? `${item.Weight} kg`
        : String(item.Weight)
      : '';

    return (
      <TouchableOpacity
        testID={`supplement-card-${itemId}`}
        activeOpacity={0.8}
        onPress={() => openSupplementDetail(item)}
        style={[
          styles.productCard,
          {
            backgroundColor: theme.colors.card,
            borderColor: isSelected
              ? colors.primary
              : item._isPendingSync || pendingSold > 0
              ? 'rgba(245, 158, 11, 0.45)'
              : theme.colors.cardBorder,
          },
        ]}
      >
        <View style={styles.thumbWrap}>
          <ProductThumb uri={item.imageUrl} name={item.ProductName || item.Brand} />
        </View>

        <View style={styles.cardBody}>
          <View style={styles.brandRow}>
            <Text style={[styles.brandText, { color: theme.colors.textDim }]} numberOfLines={1}>
              {item.Brand || 'Brand'}
            </Text>
            <View style={styles.topRightRow}>
              {item._isPendingSync ? (
                getPendingSyncBadge(item._syncStatus)
              ) : item.isDeleted ? (
                <Badge label="Archived" type="danger" size="sm" />
              ) : pendingSold > 0 ? (
                <Badge label={`Pending -${pendingSold}`} type="warning" size="sm" />
              ) : isOutOfStock ? (
                <Badge label="Out of Stock" type="danger" size="sm" />
              ) : isLowStock ? (
                <Badge label={`Low: ${effectiveQty}`} type="warning" size="sm" />
              ) : (
                <Badge label={`Stock: ${effectiveQty}`} type="success" size="sm" />
              )}
              {!item._isPendingSync && (
                <TouchableOpacity
                  testID={`supplement-select-${itemId}`}
                  onPress={() => toggleSelectId(itemId)}
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                  style={styles.checkboxBtn}
                  accessibilityLabel="Select supplement"
                >
                  <Ionicons
                    name={isSelected ? 'checkbox' : 'square-outline'}
                    size={18}
                    color={isSelected ? colors.primary : theme.colors.textDim}
                  />
                </TouchableOpacity>
              )}
            </View>
          </View>

          <Text style={[styles.productTitle, { color: theme.colors.text }]} numberOfLines={2}>
            {item.ProductName}
          </Text>

          <View style={styles.variantRow}>
            {item.Flavour ? (
              <Text style={[styles.flavourTag, { color: theme.colors.textMuted }]} numberOfLines={1}>
                {item.Flavour}
              </Text>
            ) : null}
            {weightDisplay ? (
              <Text style={[styles.weightTag, { color: theme.colors.textDim }]} numberOfLines={1}>
                {weightDisplay}
              </Text>
            ) : null}
            {(item.Month || item.Year) ? (
              <Text style={[styles.periodText, { color: theme.colors.textDim }]} numberOfLines={1}>
                {[item.Month, item.Year].filter(Boolean).join(' ')}
              </Text>
            ) : null}
          </View>

          <View style={[styles.divider, { backgroundColor: theme.colors.border }]} />

          <View style={styles.priceRow}>
            <View>
              <Text style={[styles.priceLabel, { color: theme.colors.textDim }]}>Selling Price</Text>
              <Text style={[styles.priceValue, { color: colors.primary }]}>
                ₹{item.SellingPrice || item.MRPPrice || 0}
              </Text>
            </View>

            {item.MRPPrice && item.MRPPrice > item.SellingPrice ? (
              <View style={{ alignItems: 'flex-end' }}>
                <Text style={[styles.priceLabel, { color: theme.colors.textDim }]}>MRP</Text>
                <Text style={[styles.mrpStrike, { color: theme.colors.textDim }]}>
                  ₹{item.MRPPrice}
                </Text>
              </View>
            ) : null}
          </View>
        </View>
      </TouchableOpacity>
    );
  };

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <Header
        title="Supplements"
        onOpenDrawer={() => setIsDrawerOpen(true)}
      />

      <MobileDrawer
        isOpen={isDrawerOpen}
        onClose={() => setIsDrawerOpen(false)}
        navigation={navigation}
        currentRoute="Supplements"
      />

      {forbidden ? (
        <AccessDenied detail={forbiddenDetail} />
      ) : (
        <>
          {/* Search & Filter Toolbar */}
          <View style={styles.searchSection}>
            <Input
              testID="supplements-search-input"
              placeholder="Search by brand, product or flavour..."
              value={searchTerm}
              onChangeText={setSearchTerm}
              leftIcon={<Ionicons name="search" size={18} color={theme.colors.textDim} />}
              rightIcon={
                searchTerm ? (
                  <TouchableOpacity
                    testID="supplements-search-clear-btn"
                    onPress={() => setSearchTerm('')}
                  >
                    <Ionicons name="close-circle" size={18} color={theme.colors.textDim} />
                  </TouchableOpacity>
                ) : null
              }
              containerStyle={{ marginBottom: 8 }}
            />

            <View style={styles.toolbarRow}>
              <TouchableOpacity
                testID="supplements-filters-toggle-btn"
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
                  Filters{activeFilterCount > 0 ? ` (${activeFilterCount})` : ''}
                </Text>
              </TouchableOpacity>

              <TouchableOpacity
                testID="supplements-select-all-btn"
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
                  testID="supplements-bulk-delete-btn"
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

            {/* Advanced Filters Panel (matches web table.jsx) */}
            {isFiltersOpen && (
              <View
                testID="supplements-advanced-filters"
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
                      testID="filter-supplement-year"
                      label="Year"
                      value={filterYear}
                      options={yearFilterOptions}
                      onChange={setFilterYear}
                    />
                  </View>
                  <View style={{ flex: 1 }}>
                    <SelectField
                      testID="filter-supplement-month"
                      label="Month"
                      value={filterMonth}
                      options={monthFilterOptions}
                      onChange={setFilterMonth}
                    />
                  </View>
                </View>

                <View style={styles.twoCol}>
                  <View style={{ flex: 1, marginRight: 8 }}>
                    <SelectField
                      testID="filter-supplement-brand"
                      label="Brand"
                      value={filterBrand}
                      options={brandFilterOptions}
                      onChange={setFilterBrand}
                    />
                  </View>
                  <View style={{ flex: 1 }}>
                    <SelectField
                      testID="filter-supplement-weight"
                      label="Weight"
                      value={filterWeight}
                      options={weightFilterOptions}
                      onChange={setFilterWeight}
                    />
                  </View>
                </View>

                <View style={styles.twoCol}>
                  <View style={{ flex: 1, marginRight: 8 }}>
                    <SelectField
                      testID="filter-supplement-status"
                      label="Status"
                      value={filterStatus}
                      options={STATUS_FILTER_OPTIONS}
                      onChange={setFilterStatus}
                    />
                  </View>
                  <View style={{ flex: 1 }}>
                    <SelectField
                      testID="filter-supplement-qty"
                      label="Quantity"
                      value={filterQtyLimit}
                      options={QTY_FILTER_OPTIONS}
                      onChange={setFilterQtyLimit}
                    />
                  </View>
                </View>

                <SelectField
                  testID="filter-supplement-expiry"
                  label="Expiry"
                  value={filterExpiryLimit}
                  options={EXPIRY_FILTER_OPTIONS}
                  onChange={setFilterExpiryLimit}
                />

                <TouchableOpacity
                  testID="supplements-reset-filters-btn"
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
                {filterYear !== 'All' && (
                  <TouchableOpacity
                    onPress={() => setFilterYear('All')}
                    style={[styles.activeChip, { backgroundColor: colors.primaryMuted }]}
                  >
                    <Text style={[styles.activeChipText, { color: colors.primary }]}>
                      Year: {filterYear} ×
                    </Text>
                  </TouchableOpacity>
                )}
                {filterMonth !== 'All' && (
                  <TouchableOpacity
                    onPress={() => setFilterMonth('All')}
                    style={[styles.activeChip, { backgroundColor: colors.primaryMuted }]}
                  >
                    <Text style={[styles.activeChipText, { color: colors.primary }]}>
                      Month: {filterMonth} ×
                    </Text>
                  </TouchableOpacity>
                )}
                {filterBrand !== 'All' && (
                  <TouchableOpacity
                    onPress={() => setFilterBrand('All')}
                    style={[styles.activeChip, { backgroundColor: colors.primaryMuted }]}
                  >
                    <Text style={[styles.activeChipText, { color: colors.primary }]}>
                      Brand: {filterBrand} ×
                    </Text>
                  </TouchableOpacity>
                )}
                {filterWeight !== 'All' && (
                  <TouchableOpacity
                    onPress={() => setFilterWeight('All')}
                    style={[styles.activeChip, { backgroundColor: colors.primaryMuted }]}
                  >
                    <Text style={[styles.activeChipText, { color: colors.primary }]}>
                      Weight: {filterWeight} ×
                    </Text>
                  </TouchableOpacity>
                )}
                {filterStatus !== 'All' && (
                  <TouchableOpacity
                    onPress={() => setFilterStatus('All')}
                    style={[styles.activeChip, { backgroundColor: colors.primaryMuted }]}
                  >
                    <Text style={[styles.activeChipText, { color: colors.primary }]}>
                      Status: {filterStatus} ×
                    </Text>
                  </TouchableOpacity>
                )}
                {filterQtyLimit !== 'All' && (
                  <TouchableOpacity
                    onPress={() => setFilterQtyLimit('All')}
                    style={[styles.activeChip, { backgroundColor: colors.primaryMuted }]}
                  >
                    <Text style={[styles.activeChipText, { color: colors.primary }]}>
                      Quantity: {filterQtyLimit} ×
                    </Text>
                  </TouchableOpacity>
                )}
                {filterExpiryLimit !== 'All' && (
                  <TouchableOpacity
                    onPress={() => setFilterExpiryLimit('All')}
                    style={[styles.activeChip, { backgroundColor: colors.primaryMuted }]}
                  >
                    <Text style={[styles.activeChipText, { color: colors.primary }]}>
                      Expiry: {filterExpiryLimit} ×
                    </Text>
                  </TouchableOpacity>
                )}
                <TouchableOpacity
                  testID="supplements-clear-filters-btn"
                  onPress={resetAllFilters}
                  style={styles.clearAllChip}
                >
                  <Text style={styles.clearAllChipText}>Clear All</Text>
                </TouchableOpacity>
              </ScrollView>
            )}
          </View>

          {/* Full-Row FlatList */}
          <FlatList
            data={filteredSupplements}
            keyExtractor={(item, index) => item.id?.toString() || index.toString()}
            renderItem={renderProductItem}
            contentContainerStyle={styles.listContent}
            onEndReached={loadMore}
            onEndReachedThreshold={0.3}
            refreshControl={
              <RefreshControl
                refreshing={refreshing}
                onRefresh={onRefresh}
                tintColor={colors.primary}
                colors={[colors.primary]}
              />
            }
            ListHeaderComponent={
              showingCache ? (
                <Text
                  testID="supplements-cached-note"
                  style={{
                    color: theme.colors.textDim,
                    fontSize: 12,
                    marginBottom: 8,
                    paddingHorizontal: 4,
                  }}
                >
                  Offline - showing saved list
                </Text>
              ) : totalRecords > 0 ? (
                <Text
                  testID="supplements-count-note"
                  style={{
                    color: theme.colors.textDim,
                    fontSize: 11,
                    marginBottom: 8,
                    paddingHorizontal: 4,
                  }}
                >
                  Showing {supplements.length} of {totalRecords} products
                </Text>
              ) : null
            }
            ListEmptyComponent={
              !loading ? (
                <View style={styles.emptyContainer}>
                  <Ionicons name="cube-outline" size={48} color={theme.colors.textDim} />
                  <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>
                    No products found
                  </Text>
                  <Text style={[styles.emptySubtitle, { color: theme.colors.textDim }]}>
                    {hasAnyFilter
                      ? 'Try adjusting your search or filters'
                      : 'Tap + to add your first supplement product'}
                  </Text>
                </View>
              ) : (
                <View style={{ paddingVertical: 40 }}>
                  <ActivityIndicator size="large" color={colors.primary} />
                </View>
              )
            }
            ListFooterComponent={
              loading && page > 1 ? (
                <View style={{ paddingVertical: 16 }}>
                  <ActivityIndicator size="small" color={colors.primary} />
                </View>
              ) : hasMore ? (
                <TouchableOpacity
                  testID="supplements-load-more-btn"
                  onPress={loadMore}
                  style={[
                    styles.loadMoreBtn,
                    { backgroundColor: theme.colors.card, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={[styles.loadMoreText, { color: colors.primary }]}>Load More</Text>
                </TouchableOpacity>
              ) : null
            }
          />

          {/* Add Supplement Modal (matches web AddProteinModal.jsx) */}
          <Modal
            visible={isAddModalOpen}
            onClose={closeAddModal}
            isDirty={isFormDirty}
            title="Add Supplement"
            subtitle="Register new inventory item"
          >
            <View style={styles.modalForm}>
              <PhotoPicker
                testID="supplement-photo-picker"
                label="Product Photo"
                value={pickedPhoto?.uri || null}
                name={form.ProductName}
                onChange={setPickedPhoto}
                onRemove={() => setPickedPhoto(null)}
              />

              <View style={styles.twoCol}>
                <Input
                  testID="supplement-year-input"
                  label="Year"
                  keyboardType="numeric"
                  value={form.Year}
                  onChangeText={(t) => setFormField('Year', t)}
                  error={formErrors.Year}
                  errorTestID="error-supplement-year"
                  required
                  containerStyle={{ flex: 1, marginRight: 8 }}
                />
                <View style={{ flex: 1 }}>
                  <SelectField
                    testID="supplement-month-select"
                    label="Month"
                    value={form.Month}
                    options={MONTH_OPTIONS}
                    onChange={(v) => setFormField('Month', v)}
                    error={formErrors.Month}
                    errorTestID="error-supplement-month"
                    required
                  />
                </View>
              </View>

              <Input
                testID="supplement-brand-input"
                label="Brand"
                placeholder="e.g. MuscleBlaze, ON"
                value={form.Brand}
                onChangeText={(t) => setFormField('Brand', t)}
                error={formErrors.Brand}
                errorTestID="error-supplement-brand"
                required
              />

              <Input
                testID="supplement-product-name-input"
                label="Product Name"
                placeholder="e.g. Gold Standard Whey"
                value={form.ProductName}
                onChangeText={(t) => setFormField('ProductName', t)}
                error={formErrors.ProductName}
                errorTestID="error-supplement-product-name"
                required
              />

              <View style={styles.twoCol}>
                <Input
                  testID="supplement-flavour-input"
                  label="Flavour"
                  placeholder="e.g. Chocolate"
                  value={form.Flavour}
                  onChangeText={(t) => setFormField('Flavour', t)}
                  error={formErrors.Flavour}
                  errorTestID="error-supplement-flavour"
                  required
                  containerStyle={{ flex: 1, marginRight: 8 }}
                />
                <Input
                  testID="supplement-weight-input"
                  label="Weight (kg)"
                  placeholder="e.g. 1, 2.27, 5"
                  keyboardType="decimal-pad"
                  value={form.Weight}
                  onChangeText={(t) => setFormField('Weight', t)}
                  error={formErrors.Weight}
                  errorTestID="error-supplement-weight"
                  required
                  containerStyle={{ flex: 1 }}
                />
              </View>

              <View style={styles.twoCol}>
                <Input
                  testID="supplement-quantity-input"
                  label="Quantity"
                  keyboardType="numeric"
                  value={form.Quantity}
                  onChangeText={(t) => setFormField('Quantity', t)}
                  error={formErrors.Quantity}
                  errorTestID="error-supplement-quantity"
                  required
                  containerStyle={{ flex: 1, marginRight: 8 }}
                />
                <Input
                  testID="supplement-mrp-input"
                  label="MRP (per pcs)"
                  keyboardType="decimal-pad"
                  value={form.MRPPrice}
                  onChangeText={(t) => setFormField('MRPPrice', t)}
                  error={formErrors.MRPPrice}
                  errorTestID="error-supplement-mrp"
                  required
                  containerStyle={{ flex: 1 }}
                />
              </View>

              <View style={styles.twoCol}>
                <Input
                  testID="supplement-landing-price-input"
                  label="Landing Price (per pcs)"
                  keyboardType="decimal-pad"
                  value={form.LandingPrice}
                  onChangeText={(t) => setFormField('LandingPrice', t)}
                  error={formErrors.LandingPrice}
                  errorTestID="error-supplement-landing-price"
                  required
                  containerStyle={{ flex: 1, marginRight: 8 }}
                />
                <Input
                  testID="supplement-selling-price-input"
                  label="Selling Price (per pcs)"
                  placeholder="Your sale price"
                  keyboardType="decimal-pad"
                  value={form.SellingPrice}
                  onChangeText={(t) => setFormField('SellingPrice', t)}
                  error={formErrors.SellingPrice}
                  errorTestID="error-supplement-selling-price"
                  required
                  containerStyle={{ flex: 1 }}
                />
              </View>

              <View style={styles.twoCol}>
                <Input
                  testID="supplement-total-price-input"
                  label="Total Landing Price (auto)"
                  placeholder="Qty × Landing"
                  value={form.TotalPrice}
                  editable={false}
                  containerStyle={{ flex: 1, marginRight: 8 }}
                />
                <Input
                  testID="supplement-profit-amount-input"
                  label="Profit ₹ / pcs (auto)"
                  placeholder="Selling − Landing"
                  value={form.ProfitAmount}
                  editable={false}
                  containerStyle={{ flex: 1 }}
                />
              </View>

              <DateField
                testID="supplement-expiry-date"
                label="Expiry Date"
                value={form.ExpiryDate}
                onChange={(v) => setFormField('ExpiryDate', v)}
                error={formErrors.ExpiryDate}
                errorTestID="error-supplement-expiry-date"
                required
              />

              <Input
                testID="supplement-remark-input"
                label="Remark"
                placeholder="Optional notes"
                value={form.Remark}
                onChangeText={(t) => setFormField('Remark', t)}
                error={formErrors.Remark}
                errorTestID="error-supplement-remark"
                multiline
                numberOfLines={2}
              />

              <Button
                testID="supplement-create-submit-btn"
                title="Save Supplement"
                loading={submitting}
                onPress={handleAddSupplement}
                style={{ marginTop: 8 }}
              />
            </View>
          </Modal>

          <TouchableOpacity
            testID="supplements-add-btn"
            onPress={openAddModal}
            style={styles.fabAddBtn}
            activeOpacity={0.85}
            accessibilityLabel="Add Supplement"
          >
            <Ionicons name="add" size={26} color="#fff" />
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
    padding: 12,
    paddingBottom: 28,
  },
  columnWrapper: {
    justifyContent: 'space-between',
  },
  productCard: {
    flexDirection: 'row',
    width: '100%',
    borderRadius: 16,
    borderWidth: 1,
    marginBottom: 12,
    overflow: 'hidden',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.1,
    shadowRadius: 4,
    elevation: 2,
  },
  thumbWrap: {
    width: 92,
    alignSelf: 'stretch',
  },
  cardBody: {
    flex: 1,
    padding: 12,
  },
  topRightRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  thumbImage: {
    flex: 1,
    width: '100%',
    height: '100%',
  },
  thumbPlaceholder: {
    flex: 1,
    width: '100%',
    backgroundColor: `${colors.primary}20`,
    alignItems: 'center',
    justifyContent: 'center',
  },
  thumbInitials: {
    color: colors.primary,
    fontSize: 18,
    fontWeight: '800',
  },
  cardTopMeta: {
    flex: 1,
  },
  brandRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 4,
  },
  brandText: {
    fontSize: 10,
    fontWeight: '700',
    textTransform: 'uppercase',
    flex: 1,
    marginRight: 4,
  },
  checkboxBtn: {
    padding: 1,
  },
  statusRow: {
    flexDirection: 'row',
  },
  productTitle: {
    fontSize: 14,
    fontWeight: '700',
    lineHeight: 18,
    marginBottom: 4,
  },
  variantRow: {
    flexDirection: 'row',
    gap: 6,
    marginBottom: 2,
  },
  flavourTag: {
    fontSize: 11,
    flexShrink: 1,
  },
  weightTag: {
    fontSize: 11,
  },
  periodText: {
    fontSize: 10,
    marginBottom: 4,
  },
  divider: {
    height: 1,
    marginVertical: 8,
  },
  priceRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-end',
  },
  priceLabel: {
    fontSize: 9,
    textTransform: 'uppercase',
    fontWeight: '600',
  },
  priceValue: {
    fontSize: 16,
    fontWeight: '800',
  },
  mrpStrike: {
    fontSize: 12,
    textDecorationLine: 'line-through',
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
  loadMoreBtn: {
    alignSelf: 'center',
    paddingHorizontal: 20,
    paddingVertical: 10,
    borderRadius: 12,
    borderWidth: 1,
    marginTop: 4,
  },
  loadMoreText: {
    fontSize: 13,
    fontWeight: '700',
  },
  modalForm: {
    paddingBottom: 8,
  },
  twoCol: {
    flexDirection: 'row',
  },
});
