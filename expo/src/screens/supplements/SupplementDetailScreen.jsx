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
import { useGymSettings, lowStockLimit } from '../../services/gymSettings';
import { api } from '../../services/api';
import {
  getCachedProductById,
  upsertProductInCache,
  removeProductFromCache,
  applyProductOutboxOverlay,
  getPendingProductCreatePhotoMap,
} from '../../services/catalogCache';
import { persistUploadFile, deleteLocalUploadFile } from '../../services/uploadQueue';
import Input from '../../components/Input';
import Button from '../../components/Button';
import Badge from '../../components/Badge';
import DateField from '../../components/DateField';
import SelectField from '../../components/SelectField';
import PhotoPicker from '../../components/PhotoPicker';
import { colors } from '../../theme/colors';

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

const ALPHANUMERIC_PATTERN = /^[A-Za-z0-9\s.\-()]+$/;
const WEIGHT_PATTERN = /^[0-9]+(\.[0-9]+)?$/;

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

const formatCurrencyValue = (val) => {
  if (val === null || val === undefined || String(val).trim() === '') return '-';
  const num = Number(val);
  return Number.isFinite(num) ? `₹${num}` : String(val);
};

const computeTotals = (quantity, landingPrice, sellingPrice) => {
  const qty = parseFloat(quantity) || 0;
  const landing = parseFloat(landingPrice) || 0;
  const selling = parseFloat(sellingPrice) || 0;
  const TotalPrice = qty > 0 && landing > 0 ? (qty * landing).toFixed(2) : '';
  const ProfitAmount = selling > 0 && landing > 0 ? (selling - landing).toFixed(2) : '';
  return { TotalPrice, ProfitAmount };
};

const buildEditState = (product) => {
  const qty =
    product?.Quantity !== null && product?.Quantity !== undefined ? String(product.Quantity) : '';
  const landing =
    product?.LandingPrice !== null && product?.LandingPrice !== undefined
      ? String(product.LandingPrice)
      : '';
  const selling =
    product?.SellingPrice !== null && product?.SellingPrice !== undefined
      ? String(product.SellingPrice)
      : '';
  const computed = computeTotals(qty, landing, selling);
  return {
    Year:
      product?.Year !== null && product?.Year !== undefined && String(product.Year).trim() !== ''
        ? String(product.Year)
        : String(new Date().getFullYear()),
    Month: product?.Month || MONTHS[new Date().getMonth()],
    Brand: String(product?.Brand ?? ''),
    ProductName: String(product?.ProductName ?? ''),
    Flavour: String(product?.Flavour ?? ''),
    Weight: String(product?.Weight ?? ''),
    Quantity: qty,
    MRPPrice:
      product?.MRPPrice !== null && product?.MRPPrice !== undefined
        ? String(product.MRPPrice)
        : '',
    LandingPrice: landing,
    SellingPrice: selling,
    TotalPrice:
      computed.TotalPrice ||
      (product?.TotalPrice !== null && product?.TotalPrice !== undefined
        ? String(product.TotalPrice)
        : ''),
    ProfitAmount:
      computed.ProfitAmount ||
      (product?.ProfitAmount !== null && product?.ProfitAmount !== undefined
        ? String(product.ProfitAmount)
        : ''),
    ExpiryDate: normalizeDateToIso(product?.ExpiryDate),
    Remark: String(product?.Remark ?? ''),
  };
};

export default function SupplementDetailScreen({ navigation, route }) {
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { gymId } = useAuth();
  const { showToast } = useToast();
  const { items: outboxItems, lastSyncedAt, isOnline } = useSync();
  const gymSettings = useGymSettings(gymId, lastSyncedAt);

  const initialProtein = route?.params?.protein || null;
  const proteinId = route?.params?.proteinId || initialProtein?.id || initialProtein?._id;
  const isPendingOnly = Boolean(
    initialProtein?._isPendingSync || (proteinId && String(proteinId).startsWith('outbox-'))
  );

  const [serverProduct, setServerProduct] = useState(initialProtein);
  const [loading, setLoading] = useState(!isPendingOnly && !initialProtein?.isDeleted);
  const [refreshing, setRefreshing] = useState(false);
  const [showingCached, setShowingCached] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [editForm, setEditForm] = useState(() => buildEditState(initialProtein));
  const [initialEditSnapshot, setInitialEditSnapshot] = useState(() =>
    buildEditState(initialProtein)
  );
  const [formErrors, setFormErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [imageError, setImageError] = useState(false);

  // Merge pending outbox edits / photo updates onto the loaded supplement
  const product = useMemo(() => {
    if (!serverProduct) return null;
    if (isPendingOnly) {
      const pendingPhotoMap = getPendingProductCreatePhotoMap(outboxItems);
      const localUri = serverProduct._outboxGroupId
        ? pendingPhotoMap[serverProduct._outboxGroupId]
        : null;
      return localUri ? { ...serverProduct, imageUrl: localUri, hasImage: true } : serverProduct;
    }
    const [overlaid] = applyProductOutboxOverlay([serverProduct], outboxItems);
    return overlaid || serverProduct;
  }, [serverProduct, outboxItems, isPendingOnly]);

  const isArchived = Boolean(product?.isDeleted || product?.status === 'Archived');

  useEffect(() => {
    setImageError(false);
  }, [product?.imageUrl]);

  const fetchProductDetail = useCallback(async () => {
    if (!proteinId || isPendingOnly || initialProtein?.isDeleted) {
      setLoading(false);
      setRefreshing(false);
      return;
    }
    try {
      const res = await api.get(`/api/proteins/${proteinId}`);
      if (res.ok && res.data) {
        setServerProduct(res.data);
        setShowingCached(false);
        upsertProductInCache(res.data, gymId).catch(() => {});
      } else if (res.status === 0) {
        const cached = await getCachedProductById(proteinId, gymId);
        if (cached) {
          setServerProduct(cached);
          setShowingCached(true);
        } else if (initialProtein) {
          setServerProduct(initialProtein);
          setShowingCached(true);
        }
      } else if (res.status === 404) {
        if (!initialProtein?.isDeleted) {
          showToast('Supplement not found', 'error');
        }
      } else {
        showToast(api.extractErrorMessage(res.data, 'Failed to load supplement details'), 'error');
      }
    } catch (_) {
      const cached = await getCachedProductById(proteinId, gymId);
      if (cached) {
        setServerProduct(cached);
        setShowingCached(true);
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [proteinId, isPendingOnly, initialProtein, gymId, showToast]);

  useEffect(() => {
    fetchProductDetail();
  }, [fetchProductDetail]);

  useEffect(() => {
    if (lastSyncedAt && isOnline && !isPendingOnly) {
      fetchProductDetail();
    }
  }, [lastSyncedAt, isOnline, isPendingOnly, fetchProductDetail]);

  const onRefresh = () => {
    setRefreshing(true);
    fetchProductDetail();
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
    if (isArchived) {
      showToast('Archived supplements cannot be edited', 'warning');
      return;
    }
    if (!product) return;
    const snap = buildEditState(product);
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
      if (field === 'Quantity' || field === 'LandingPrice' || field === 'SellingPrice') {
        const computed = computeTotals(next.Quantity, next.LandingPrice, next.SellingPrice);
        next.TotalPrice = computed.TotalPrice;
        next.ProfitAmount = computed.ProfitAmount;
      }
      return next;
    });
    setFormErrors((e) => (e[field] ? { ...e, [field]: undefined } : e));
  };

  const validateEditForm = () => {
    const errs = {};
    const yearStr = String(editForm.Year || '').trim();
    if (yearStr && !/^\d{4}$/.test(yearStr)) {
      errs.Year = 'Valid 4-digit year is required';
    }

    const brand = editForm.Brand.trim();
    if (!brand) {
      errs.Brand = 'Brand is required';
    } else if (brand.length > 50 || !ALPHANUMERIC_PATTERN.test(brand)) {
      errs.Brand = 'Brand must be max 50 chars (letters, numbers, spaces, . - ( ))';
    }

    const productName = editForm.ProductName.trim();
    if (!productName) {
      errs.ProductName = 'Product name is required';
    } else if (productName.length > 60 || !ALPHANUMERIC_PATTERN.test(productName)) {
      errs.ProductName = 'Product name must be max 60 chars (letters, numbers, spaces, . - ( ))';
    }

    const flavour = editForm.Flavour.trim();
    if (flavour && (flavour.length > 40 || !ALPHANUMERIC_PATTERN.test(flavour))) {
      errs.Flavour = 'Flavour must be max 40 chars (letters, numbers, spaces, . - ( ))';
    }

    const weight = editForm.Weight.trim();
    if (weight && (weight.length > 15 || !WEIGHT_PATTERN.test(weight))) {
      errs.Weight = 'Weight must be a positive number (in kg)';
    }

    const qty = parseInt(editForm.Quantity, 10);
    if (editForm.Quantity.trim() === '' || Number.isNaN(qty) || qty < 1 || qty > 99999) {
      errs.Quantity = 'Quantity must be between 1 and 99999';
    }

    if (editForm.MRPPrice.trim() !== '') {
      const mrp = parseFloat(editForm.MRPPrice);
      if (Number.isNaN(mrp) || mrp < 0 || mrp > 99999999) {
        errs.MRPPrice = 'MRP must be 0 or more';
      }
    }

    if (editForm.LandingPrice.trim() !== '') {
      const landing = parseFloat(editForm.LandingPrice);
      if (Number.isNaN(landing) || landing < 0 || landing > 99999999) {
        errs.LandingPrice = 'Landing price must be 0 or more';
      }
    }

    const selling = parseFloat(editForm.SellingPrice);
    if (
      editForm.SellingPrice.trim() === '' ||
      Number.isNaN(selling) ||
      selling < 0 ||
      selling > 99999999
    ) {
      errs.SellingPrice = 'Selling price must be 0 or more';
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
      return;
    }

    setSaving(true);
    try {
      const payload = {
        Year: String(editForm.Year).trim() || null,
        Month: editForm.Month || null,
        Brand: editForm.Brand.trim(),
        ProductName: editForm.ProductName.trim(),
        Flavour: editForm.Flavour.trim() || null,
        Weight: editForm.Weight.trim() || null,
        Quantity: parseInt(editForm.Quantity, 10),
        MRPPrice: editForm.MRPPrice.trim() !== '' ? parseFloat(editForm.MRPPrice) : null,
        LandingPrice:
          editForm.LandingPrice.trim() !== '' ? parseFloat(editForm.LandingPrice) : null,
        SellingPrice: editForm.SellingPrice.trim() !== '' ? parseFloat(editForm.SellingPrice) : null,
        TotalPrice: editForm.TotalPrice || null,
        ProfitAmount: editForm.ProfitAmount !== '' ? parseFloat(editForm.ProfitAmount) : null,
        ExpiryDate: editForm.ExpiryDate || null,
        Remark: editForm.Remark.trim() || null,
      };

      const res = await api.put(`/api/proteins/${proteinId}`, payload, {
        label: `Update supplement: ${payload.ProductName}`,
        entityType: 'protein_update',
      });

      if (res.ok) {
        if (res.queued) {
          showToast('Saved offline, will sync', 'success');
        } else {
          if (res.data) {
            setServerProduct(res.data);
            upsertProductInCache(res.data, gymId).catch(() => {});
          }
          showToast('Data updated successfully', 'success');
        }
        setIsEditing(false);
      } else {
        showToast(api.extractErrorMessage(res.data, res.error || 'Failed to update supplement'), 'error');
      }
    } catch (_) {
      showToast('Failed to update supplement', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = () => {
    if (isPendingOnly) {
      showToast('Sync first to edit', 'warning');
      return;
    }
    if (isArchived) {
      showToast('Supplement is already archived', 'warning');
      return;
    }
    Alert.alert(
      'Delete Item',
      'Are you sure you want to delete this row? This action is permanent.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: async () => {
            setDeleting(true);
            try {
              const res = await api.delete(`/api/proteins/${proteinId}`, {
                label: `Delete supplement: ${product?.ProductName || 'Supplement'}`,
                entityType: 'protein_delete',
              });
              if (res.ok || res.status === 204) {
                if (res.queued) {
                  showToast('Delete queued offline, will sync', 'success');
                } else {
                  await removeProductFromCache(proteinId, gymId);
                  showToast('Supplement deleted successfully', 'success');
                }
                navigation.goBack();
              } else {
                showToast(api.extractErrorMessage(res.data, res.error || 'Failed to delete supplement'), 'error');
              }
            } catch (_) {
              showToast('Failed to delete supplement', 'error');
            } finally {
              setDeleting(false);
            }
          },
        },
      ]
    );
  };

  const handlePhotoPick = async (asset) => {
    if (!asset?.uri) return;
    if (isPendingOnly) {
      showToast('Sync first to edit', 'warning');
      return;
    }
    if (isArchived) {
      showToast('Archived supplements cannot be edited', 'warning');
      return;
    }
    setUploadingPhoto(true);
    let persistedUri = null;
    try {
      persistedUri = await persistUploadFile(
        asset.uri,
        asset.fileName || `protein_${Date.now()}.jpg`,
        asset.mimeType || 'image/jpeg'
      );
      const res = await api.postGroup([
        {
          method: 'POST',
          path: `/api/proteins/${proteinId}/image`,
          requestType: 'multipart',
          entityType: 'protein_photo_upload',
          label: `Upload supplement photo: ${product?.ProductName || 'Supplement'}`,
          body: {
            __type: 'multipart',
            fileUri: persistedUri,
            fileName: asset.fileName || `protein_${Date.now()}.jpg`,
            mimeType: asset.mimeType || 'image/jpeg',
            fieldName: 'file',
            productName: product?.ProductName || null,
          },
        },
      ]);

      if (res.ok) {
        if (res.queued) {
          showToast('Photo saved offline, will sync', 'success');
        } else {
          const nextUrl = res.data?.imageUrl || asset.uri;
          setServerProduct((prev) =>
            prev ? { ...prev, imageUrl: nextUrl, hasImage: true } : prev
          );
          if (serverProduct) {
            upsertProductInCache(
              { ...serverProduct, imageUrl: nextUrl, hasImage: true },
              gymId
            ).catch(() => {});
          }
          showToast('Image uploaded successfully', 'success');
        }
      } else {
        await deleteLocalUploadFile(persistedUri);
        showToast(api.extractErrorMessage(res.data, res.error || 'Failed to upload image'), 'error');
      }
    } catch (_) {
      if (persistedUri) {
        await deleteLocalUploadFile(persistedUri);
      }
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
    if (isArchived) {
      showToast('Archived supplements cannot be edited', 'warning');
      return;
    }
    Alert.alert('Remove Photo', 'Remove this product photo?', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Remove',
        style: 'destructive',
        onPress: async () => {
          setUploadingPhoto(true);
          try {
            const res = await api.delete(`/api/proteins/${proteinId}/image`, {
              label: `Remove supplement photo: ${product?.ProductName || 'Supplement'}`,
              entityType: 'protein_photo_delete',
            });
            if (res.ok || res.status === 204) {
              if (res.queued) {
                showToast('Photo removal queued offline, will sync', 'success');
              } else {
                setServerProduct((prev) =>
                  prev ? { ...prev, imageUrl: null, hasImage: false } : prev
                );
                if (serverProduct) {
                  upsertProductInCache(
                    { ...serverProduct, imageUrl: null, hasImage: false },
                    gymId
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

  const initials = (product?.ProductName || product?.Brand || '?')
    .split(' ')
    .filter(Boolean)
    .map((w) => w[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();

  const detailFields = product
    ? [
        { label: 'Year', value: formatDisplayValue(product.Year), testID: 'detail-val-year' },
        { label: 'Month', value: formatDisplayValue(product.Month), testID: 'detail-val-month' },
        { label: 'Brand', value: formatDisplayValue(product.Brand), testID: 'detail-val-brand' },
        {
          label: 'Product Name',
          value: formatDisplayValue(product.ProductName),
          testID: 'detail-val-product-name',
        },
        {
          label: 'Flavour',
          value: formatDisplayValue(product.Flavour),
          testID: 'detail-val-flavour',
        },
        {
          label: 'Weight (kg)',
          value: product.Weight
            ? /^\d+(\.\d+)?$/.test(String(product.Weight))
              ? `${product.Weight} kg`
              : String(product.Weight)
            : '-',
          testID: 'detail-val-weight',
        },
        {
          label: 'Quantity',
          value:
            product.Quantity !== null && product.Quantity !== undefined
              ? String(product.Quantity)
              : '-',
          testID: 'detail-val-quantity',
        },
        {
          label: 'MRP (per pcs)',
          value: formatCurrencyValue(product.MRPPrice),
          testID: 'detail-val-mrp',
        },
        {
          label: 'Landing Price (per pcs)',
          value: formatCurrencyValue(product.LandingPrice),
          testID: 'detail-val-landing-price',
        },
        {
          label: 'Selling Price (per pcs)',
          value: formatCurrencyValue(product.SellingPrice),
          testID: 'detail-val-selling-price',
        },
        {
          label: 'Total Landing Price',
          value: formatCurrencyValue(product.TotalPrice),
          testID: 'detail-val-total-price',
        },
        {
          label: 'Profit ₹ / pcs',
          value: formatCurrencyValue(product.ProfitAmount),
          testID: 'detail-val-profit-amount',
        },
        {
          label: 'Expiry Date',
          value: formatDisplayValue(product.ExpiryDate),
          testID: 'detail-val-expiry-date',
        },
        {
          label: 'Remark',
          value: formatDisplayValue(product.Remark),
          testID: 'detail-val-remark',
        },
      ]
    : [];

  return (
    <View
      testID="supplement-detail-screen"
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
          testID="supplement-detail-back-btn"
          onPress={() => (isEditing ? handleCancelEdit() : navigation.goBack())}
          hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
          style={styles.backBtn}
        >
          <Ionicons name="arrow-back" size={24} color={theme.colors.text} />
        </TouchableOpacity>
        <View style={{ flex: 1 }}>
          <Text style={[styles.topTitle, { color: theme.colors.text }]} numberOfLines={1}>
            {isEditing ? 'Edit Supplement' : product?.ProductName || 'Supplement Details'}
          </Text>
          {product?.Brand ? (
            <Text style={[styles.topSub, { color: theme.colors.textDim }]} numberOfLines={1}>
              {product.Brand}
            </Text>
          ) : null}
        </View>
        {!isEditing && product && !isArchived && (
          <View style={styles.topActions}>
            <TouchableOpacity
              testID="supplement-detail-edit-btn"
              onPress={handleStartEdit}
              style={[
                styles.iconActionBtn,
                { backgroundColor: colors.primaryMuted, borderColor: 'rgba(22, 163, 74, 0.35)' },
              ]}
            >
              <Ionicons name="create-outline" size={18} color={colors.primary} />
            </TouchableOpacity>
            <TouchableOpacity
              testID="supplement-detail-delete-btn"
              onPress={handleDelete}
              disabled={deleting}
              style={[
                styles.iconActionBtn,
                {
                  backgroundColor: colors.dangerBg,
                  borderColor: 'rgba(239,68,68,0.35)',
                  marginLeft: 8,
                },
              ]}
            >
              <Ionicons name="trash-outline" size={18} color={colors.danger} />
            </TouchableOpacity>
          </View>
        )}
      </View>

      {loading && !product ? (
        <View style={styles.centerBox}>
          <ActivityIndicator size="large" color={colors.primary} />
        </View>
      ) : !product ? (
        <View style={styles.centerBox}>
          <Ionicons name="cube-outline" size={48} color={theme.colors.textDim} />
          <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>
            Supplement not found
          </Text>
        </View>
      ) : (
        <KeyboardAvoidingView
          behavior="padding"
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
                testID="supplement-pending-sync-banner"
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
                    This supplement has not synced to the server yet.
                  </Text>
                </View>
                <TouchableOpacity
                  testID="supplement-detail-sync-queue-btn"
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
                testID="supplement-detail-cached-note"
                style={{
                  color: theme.colors.textDim,
                  fontSize: 12,
                  textAlign: 'center',
                  marginBottom: 4,
                }}
              >
                Offline — showing saved supplement details
              </Text>
            )}

            {product._hasPendingEdit && !isPendingOnly && (
              <View
                testID="supplement-pending-edit-banner"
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
                <View style={styles.twoCol}>
                  <Input
                    testID="edit-supplement-year-input"
                    label="Year"
                    keyboardType="numeric"
                    value={editForm.Year}
                    onChangeText={(t) => setField('Year', t)}
                    error={formErrors.Year}
                    errorTestID="error-edit-supplement-year"
                    required
                    containerStyle={{ flex: 1, marginRight: 8 }}
                  />
                  <View style={{ flex: 1 }}>
                    <SelectField
                      testID="edit-supplement-month-select"
                      label="Month"
                      value={editForm.Month}
                      options={MONTH_OPTIONS}
                      onChange={(v) => setField('Month', v)}
                      error={formErrors.Month}
                      errorTestID="error-edit-supplement-month"
                      required
                    />
                  </View>
                </View>

                <Input
                  testID="edit-supplement-brand-input"
                  label="Brand"
                  value={editForm.Brand}
                  onChangeText={(t) => setField('Brand', t)}
                  error={formErrors.Brand}
                  errorTestID="error-edit-supplement-brand"
                  required
                />

                <Input
                  testID="edit-supplement-product-name-input"
                  label="Product Name"
                  value={editForm.ProductName}
                  onChangeText={(t) => setField('ProductName', t)}
                  error={formErrors.ProductName}
                  errorTestID="error-edit-supplement-product-name"
                  required
                />

                <View style={styles.twoCol}>
                  <Input
                    testID="edit-supplement-flavour-input"
                    label="Flavour"
                    value={editForm.Flavour}
                    onChangeText={(t) => setField('Flavour', t)}
                    error={formErrors.Flavour}
                    errorTestID="error-edit-supplement-flavour"
                    required
                    containerStyle={{ flex: 1, marginRight: 8 }}
                  />
                  <Input
                    testID="edit-supplement-weight-input"
                    label="Weight (kg)"
                    placeholder="e.g. 1, 2.27, 5"
                    keyboardType="decimal-pad"
                    value={editForm.Weight}
                    onChangeText={(t) => setField('Weight', t)}
                    error={formErrors.Weight}
                    errorTestID="error-edit-supplement-weight"
                    required
                    containerStyle={{ flex: 1 }}
                  />
                </View>

                <View style={styles.twoCol}>
                  <Input
                    testID="edit-supplement-quantity-input"
                    label="Quantity"
                    keyboardType="numeric"
                    value={editForm.Quantity}
                    onChangeText={(t) => setField('Quantity', t)}
                    error={formErrors.Quantity}
                    errorTestID="error-edit-supplement-quantity"
                    required
                    containerStyle={{ flex: 1, marginRight: 8 }}
                  />
                  <Input
                    testID="edit-supplement-mrp-input"
                    label="MRP (per pcs)"
                    keyboardType="decimal-pad"
                    value={editForm.MRPPrice}
                    onChangeText={(t) => setField('MRPPrice', t)}
                    error={formErrors.MRPPrice}
                    errorTestID="error-edit-supplement-mrp"
                    required
                    containerStyle={{ flex: 1 }}
                  />
                </View>

                <View style={styles.twoCol}>
                  <Input
                    testID="edit-supplement-landing-price-input"
                    label="Landing Price (per pcs)"
                    keyboardType="decimal-pad"
                    value={editForm.LandingPrice}
                    onChangeText={(t) => setField('LandingPrice', t)}
                    error={formErrors.LandingPrice}
                    errorTestID="error-edit-supplement-landing-price"
                    required
                    containerStyle={{ flex: 1, marginRight: 8 }}
                  />
                  <Input
                    testID="edit-supplement-selling-price-input"
                    label="Selling Price (per pcs)"
                    placeholder="Your sale price"
                    keyboardType="decimal-pad"
                    value={editForm.SellingPrice}
                    onChangeText={(t) => setField('SellingPrice', t)}
                    error={formErrors.SellingPrice}
                    errorTestID="error-edit-supplement-selling-price"
                    required
                    containerStyle={{ flex: 1 }}
                  />
                </View>

                <View style={styles.twoCol}>
                  <Input
                    testID="edit-supplement-total-price-input"
                    label="Total Landing Price (auto)"
                    placeholder="Qty × Landing"
                    value={editForm.TotalPrice}
                    editable={false}
                    containerStyle={{ flex: 1, marginRight: 8 }}
                  />
                  <Input
                    testID="edit-supplement-profit-amount-input"
                    label="Profit ₹ / pcs (auto)"
                    placeholder="Selling − Landing"
                    value={editForm.ProfitAmount}
                    editable={false}
                    containerStyle={{ flex: 1 }}
                  />
                </View>

                <DateField
                  testID="edit-supplement-expiry-date"
                  label="Expiry Date"
                  value={editForm.ExpiryDate}
                  onChange={(v) => setField('ExpiryDate', v)}
                  error={formErrors.ExpiryDate}
                  errorTestID="error-edit-supplement-expiry-date"
                  required
                />

                <Input
                  testID="edit-supplement-remark-input"
                  label="Remark"
                  value={editForm.Remark}
                  onChangeText={(t) => setField('Remark', t)}
                  error={formErrors.Remark}
                  errorTestID="error-edit-supplement-remark"
                  multiline
                  numberOfLines={2}
                />

                <View style={styles.editActions}>
                  <Button
                    testID="supplement-edit-cancel-btn"
                    title="Cancel"
                    variant="outline"
                    onPress={handleCancelEdit}
                    style={{ flex: 1, marginRight: 8 }}
                  />
                  <Button
                    testID="supplement-edit-save-btn"
                    title="Save"
                    loading={saving}
                    onPress={handleSaveEdit}
                    style={{ flex: 1 }}
                  />
                </View>
              </View>
            ) : (
              <>
                {/* Header + Photo */}
                <View
                  style={[
                    styles.card,
                    { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
                  ]}
                >
                  <View style={styles.profileTop}>
                    <View style={styles.photoPreviewBox}>
                      {product.imageUrl && !imageError ? (
                        <Image
                          testID="supplement-detail-photo"
                          source={{ uri: product.imageUrl }}
                          style={styles.photoPreviewImg}
                          resizeMode="cover"
                          onError={() => setImageError(true)}
                        />
                      ) : (
                        <Text testID="supplement-detail-initials" style={styles.photoInitials}>
                          {initials}
                        </Text>
                      )}
                    </View>
                    <View style={{ flex: 1, marginLeft: 14 }}>
                      <Text style={[styles.profileName, { color: theme.colors.text }]}>
                        {product.ProductName || 'Unnamed Supplement'}
                      </Text>
                      <Text style={[styles.profileBrand, { color: theme.colors.textDim }]}>
                        {product.Brand || 'Unknown Brand'}
                      </Text>
                      <View style={styles.badgesRow}>
                        {isPendingOnly ? (
                          <Badge label="PENDING SYNC" type="warning" size="sm" />
                        ) : isArchived ? (
                          <Badge label="ARCHIVED" type="danger" size="sm" />
                        ) : (product.Quantity || 0) <= 0 ? (
                          <Badge label="Out of Stock" type="danger" size="sm" />
                        ) : (product.Quantity || 0) <= (lowStockLimit(product, gymSettings) ?? 0) ? (
                          <Badge label={`Low: ${product.Quantity}`} type="warning" size="sm" />
                        ) : (
                          <Badge label={`Stock: ${product.Quantity}`} type="success" size="sm" />
                        )}
                      </View>
                    </View>
                  </View>

                  {!isPendingOnly && !isArchived && (
                    <View style={{ marginTop: 14 }}>
                      <PhotoPicker
                        testID="supplement-detail-photo-picker"
                        label="Product Photo"
                        value={product.imageUrl || null}
                        name={product.ProductName}
                        loading={uploadingPhoto}
                        onChange={handlePhotoPick}
                        onRemove={handlePhotoRemove}
                      />
                    </View>
                  )}

                  {!isArchived && (
                    <Button
                      testID="supplement-detail-sell-btn"
                      title="Sell This Product"
                      onPress={() =>
                        navigation.navigate('MainTabs', {
                          screen: 'Billing',
                          params: { tab: 'supplement' },
                        })
                      }
                      style={{ marginTop: 4 }}
                    />
                  )}
                </View>

                {/* All Supplement Fields */}
                <View
                  style={[
                    styles.card,
                    { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
                  ]}
                >
                  <Text style={[styles.sectionTitle, { color: colors.primary }]}>
                    Supplement Details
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
  profileBrand: {
    fontSize: 13,
    marginTop: 2,
  },
  badgesRow: {
    flexDirection: 'row',
    marginTop: 8,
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
