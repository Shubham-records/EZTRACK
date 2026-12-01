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
import { loadProductsCache, filterProducts, refreshAllProductsCache } from '../../services/catalogCache';
import { OUTBOX_STATUS, computePendingStockDeductions } from '../../services/outbox';
import Header from '../../components/Header';
import Input from '../../components/Input';
import Button from '../../components/Button';
import Badge from '../../components/Badge';
import Modal from '../../components/Modal';
import MobileDrawer from '../../components/MobileDrawer';
import AccessDenied from '../../components/AccessDenied';
import { colors } from '../../theme/colors';

export default function SupplementsScreen({ navigation }) {
  const { theme } = useTheme();
  const { userRole, gymId } = useAuth();
  const { showToast } = useToast();
  const { items: outboxItems, lastSyncedAt, isOnline } = useSync();

  const [supplements, setSupplements] = useState([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [forbidden, setForbidden] = useState(userRole === 'STAFF');
  const [forbiddenDetail, setForbiddenDetail] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [selectedProduct, setSelectedProduct] = useState(null);
  const [showingCache, setShowingCache] = useState(false);

  // Form state for adding supplement
  const [form, setForm] = useState({
    Brand: '',
    ProductName: '',
    Flavour: '',
    Weight: '1kg',
    Quantity: '10',
    MRPPrice: '',
    SellingPrice: '',
    LandingPrice: '',
    ExpiryDate: '',
    Remark: '',
  });
  const [submitting, setSubmitting] = useState(false);
  const [formErrors, setFormErrors] = useState({});
  const EMPTY_FORM = {
    Brand: '',
    ProductName: '',
    Flavour: '',
    Weight: '1kg',
    Quantity: '10',
    MRPPrice: '',
    SellingPrice: '',
    LandingPrice: '',
    ExpiryDate: '',
    Remark: '',
  };
  const isFormDirty = Object.keys(EMPTY_FORM).some((k) => (form[k] ?? '') !== EMPTY_FORM[k]);
  const setFormField = (field, value) => {
    setForm((p) => ({ ...p, [field]: value }));
    setFormErrors((e) => (e[field] ? { ...e, [field]: undefined } : e));
  };
  const closeAddModal = () => {
    setIsAddModalOpen(false);
    setForm(EMPTY_FORM);
    setFormErrors({});
  };

  const fetchSupplements = useCallback(async ({ forceCacheRefresh = false } = {}) => {
    if (userRole === 'STAFF') {
      setForbidden(true);
      setSupplements([]);
      setLoading(false);
      setRefreshing(false);
      return;
    }
    try {
      setLoading(true);
      const searchParam = searchTerm.trim() ? `&search=${encodeURIComponent(searchTerm.trim())}` : '';
      const res = await api.get(`/api/proteins/?page=1&page_size=50${searchParam}`);
      if (res.status === 403) {
        setForbidden(true);
        setForbiddenDetail(api.extractErrorMessage(res.data, ''));
        setSupplements([]);
        return;
      }
      if (res.ok && res.data) {
        setForbidden(false);
        const list = Array.isArray(res.data) ? res.data : res.data.data || [];
        setSupplements(list);
        setShowingCache(false);
        refreshAllProductsCache(gymId, { force: forceCacheRefresh }).catch(() => {});
      } else {
        const cached = await loadProductsCache(gymId);
        if (cached) {
          setSupplements(filterProducts(cached.list, searchTerm));
          setShowingCache(true);
        } else if (res.status !== 0) {
          setSupplements([]);
        }
      }
    } catch (e) {
      showToast('Failed to load supplements', 'error');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [searchTerm, showToast, userRole, gymId]);

  useEffect(() => {
    const timer = setTimeout(() => {
      fetchSupplements();
    }, 300);
    return () => clearTimeout(timer);
  }, [fetchSupplements]);

  useEffect(() => {
    if (lastSyncedAt && isOnline) {
      fetchSupplements();
    }
  }, [lastSyncedAt, isOnline, fetchSupplements]);

  const pendingStockDeductions = useMemo(
    () => computePendingStockDeductions(outboxItems),
    [outboxItems]
  );

  const onRefresh = () => {
    setRefreshing(true);
    fetchSupplements({ forceCacheRefresh: true });
  };

  const handleAddSupplement = async () => {
    const errs = {};
    if (!form.Brand.trim()) errs.Brand = 'Brand name is required';
    if (!form.ProductName.trim()) errs.ProductName = 'Product name is required';
    if (!form.SellingPrice.trim()) errs.SellingPrice = 'Selling price is required';
    if (Object.keys(errs).length) {
      setFormErrors(errs);
      return;
    }
    setFormErrors({});

    setSubmitting(true);
    try {
      const payload = {
        ...form,
        Quantity: parseInt(form.Quantity, 10) || 0,
        MRPPrice: parseFloat(form.MRPPrice) || 0,
        SellingPrice: parseFloat(form.SellingPrice) || 0,
        LandingPrice: parseFloat(form.LandingPrice) || 0,
      };

      const res = await api.post('/api/proteins', payload);
      if (res.ok) {
        showToast('Supplement added to inventory!', 'success');
        closeAddModal();
        fetchSupplements();
      } else {
        showToast(res.error || 'Failed to add supplement', 'error');
      }
    } catch (e) {
      showToast('Network error while adding supplement', 'error');
    } finally {
      setSubmitting(false);
    }
  };

  const renderProductItem = ({ item }) => {
    const pendingSold = pendingStockDeductions[item.id] || 0;
    const effectiveQty = Math.max(0, (item.Quantity || 0) - pendingSold);
    const isLowStock = effectiveQty <= 3;
    const isOutOfStock = effectiveQty <= 0;

    return (
      <TouchableOpacity
        activeOpacity={0.8}
        onPress={() => setSelectedProduct(item)}
        style={[
          styles.productCard,
          {
            backgroundColor: theme.colors.card,
            borderColor: pendingSold > 0 ? 'rgba(245, 158, 11, 0.45)' : theme.colors.cardBorder,
          },
        ]}
      >
        <View style={styles.cardHeader}>
          <View style={styles.brandRow}>
            <Text style={[styles.brandText, { color: theme.colors.textDim }]}>{item.Brand || 'Brand'}</Text>
            {pendingSold > 0 ? (
              <Badge label={`Pending -${pendingSold}`} type="warning" size="sm" />
            ) : isOutOfStock ? (
              <Badge label="Out of Stock" type="danger" size="sm" />
            ) : isLowStock ? (
              <Badge label={`Low: ${effectiveQty}`} type="warning" size="sm" />
            ) : (
              <Badge label={`Stock: ${effectiveQty}`} type="success" size="sm" />
            )}
          </View>
          <Text style={[styles.productTitle, { color: theme.colors.text }]} numberOfLines={2}>
            {item.ProductName}
          </Text>
        </View>

        <View style={styles.variantRow}>
          {item.Flavour ? (
            <Text style={[styles.flavourTag, { color: theme.colors.textMuted }]}>
              {item.Flavour}
            </Text>
          ) : null}
          {item.Weight ? (
            <Text style={[styles.weightTag, { color: theme.colors.textDim }]}>
              {item.Weight}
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
      </TouchableOpacity>
    );
  };

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <Header
        title="Supplements"
        onOpenDrawer={() => setIsDrawerOpen(true)}
        rightAction={
          !forbidden ? (
            <TouchableOpacity
              onPress={() => setIsAddModalOpen(true)}
              style={styles.headerAddBtn}
              activeOpacity={0.8}
            >
              <Ionicons name="add" size={20} color="#fff" />
            </TouchableOpacity>
          ) : null
        }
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
          {/* Search */}
      <View style={styles.searchSection}>
        <Input
          placeholder="Search by brand, product or flavour..."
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
          containerStyle={{ marginBottom: 4 }}
        />
      </View>

      {/* Grid FlatList */}
      <FlatList
        data={supplements}
        keyExtractor={(item, index) => item.id?.toString() || index.toString()}
        renderItem={renderProductItem}
        numColumns={2}
        contentContainerStyle={styles.listContent}
        columnWrapperStyle={styles.columnWrapper}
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
            <Text style={{ color: theme.colors.textDim, fontSize: 12, marginBottom: 8, paddingHorizontal: 4 }}>
              Offline - showing saved list
            </Text>
          ) : null
        }
        ListEmptyComponent={
          !loading ? (
            <View style={styles.emptyContainer}>
              <Ionicons name="cube-outline" size={48} color={theme.colors.textDim} />
              <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>No products found</Text>
              <Text style={[styles.emptySubtitle, { color: theme.colors.textDim }]}>
                Tap + to add your first supplement product
              </Text>
            </View>
          ) : (
            <View style={{ paddingVertical: 40 }}>
              <ActivityIndicator size="large" color={colors.primary} />
            </View>
          )
        }
      />

      {/* Product Details Modal */}
      <Modal
        visible={!!selectedProduct}
        onClose={() => setSelectedProduct(null)}
        title={selectedProduct?.ProductName}
        subtitle={selectedProduct?.Brand}
      >
        {selectedProduct && (
          <View style={styles.modalContent}>
            <View style={styles.detailRow}>
              <Text style={[styles.detailLabel, { color: theme.colors.textDim }]}>Flavour</Text>
              <Text style={[styles.detailValue, { color: theme.colors.text }]}>{selectedProduct.Flavour || 'Unflavoured'}</Text>
            </View>
            <View style={styles.detailRow}>
              <Text style={[styles.detailLabel, { color: theme.colors.textDim }]}>Weight / Size</Text>
              <Text style={[styles.detailValue, { color: theme.colors.text }]}>{selectedProduct.Weight || 'N/A'}</Text>
            </View>
            <View style={styles.detailRow}>
              <Text style={[styles.detailLabel, { color: theme.colors.textDim }]}>Current Stock</Text>
              <Text style={[styles.detailValue, { color: colors.primary, fontWeight: '800' }]}>
                {selectedProduct.Quantity || 0} Units
              </Text>
            </View>
            <View style={styles.detailRow}>
              <Text style={[styles.detailLabel, { color: theme.colors.textDim }]}>Selling Price</Text>
              <Text style={[styles.detailValue, { color: colors.success, fontWeight: '800' }]}>
                ₹{selectedProduct.SellingPrice || selectedProduct.MRPPrice || 0}
              </Text>
            </View>
            <View style={styles.detailRow}>
              <Text style={[styles.detailLabel, { color: theme.colors.textDim }]}>MRP</Text>
              <Text style={[styles.detailValue, { color: theme.colors.text }]}>₹{selectedProduct.MRPPrice || 0}</Text>
            </View>
            {selectedProduct.ExpiryDate ? (
              <View style={styles.detailRow}>
                <Text style={[styles.detailLabel, { color: theme.colors.textDim }]}>Expiry Date</Text>
                <Text style={[styles.detailValue, { color: colors.danger }]}>{selectedProduct.ExpiryDate}</Text>
              </View>
            ) : null}

            <Button
              title="Sell This Product"
              onPress={() => {
                setSelectedProduct(null);
                navigation.navigate('MainTabs', { screen: 'Billing' });
              }}
              style={{ marginTop: 16 }}
            />
          </View>
        )}
      </Modal>

      {/* Add Supplement Modal */}
      <Modal
        visible={isAddModalOpen}
        onClose={closeAddModal}
        isDirty={isFormDirty}
        title="Add Supplement"
        subtitle="Register new inventory item"
      >
        <View style={styles.modalForm}>
          <Input
            label="Brand Name"
            placeholder="e.g. MuscleBlaze, ON"
            value={form.Brand}
            onChangeText={(t) => setFormField('Brand', t)}
            error={formErrors.Brand}
            errorTestID="error-brand"
            required
          />

          <Input
            label="Product Name"
            placeholder="e.g. Gold Standard Whey"
            value={form.ProductName}
            onChangeText={(t) => setFormField('ProductName', t)}
            error={formErrors.ProductName}
            errorTestID="error-product-name"
            required
          />

          <View style={styles.twoCol}>
            <Input
              label="Flavour"
              placeholder="e.g. Chocolate"
              value={form.Flavour}
              onChangeText={(t) => setFormField('Flavour', t)}
              containerStyle={{ flex: 1, marginRight: 8 }}
            />
            <Input
              label="Weight"
              placeholder="e.g. 1kg, 2lbs"
              value={form.Weight}
              onChangeText={(t) => setFormField('Weight', t)}
              containerStyle={{ flex: 1 }}
            />
          </View>

          <View style={styles.twoCol}>
            <Input
              label="Quantity in Stock"
              keyboardType="numeric"
              value={form.Quantity}
              onChangeText={(t) => setFormField('Quantity', t)}
              required
              containerStyle={{ flex: 1, marginRight: 8 }}
            />
            <Input
              label="Selling Price (₹)"
              keyboardType="numeric"
              value={form.SellingPrice}
              onChangeText={(t) => setFormField('SellingPrice', t)}
              error={formErrors.SellingPrice}
              errorTestID="error-selling-price"
              required
              containerStyle={{ flex: 1 }}
            />
          </View>

          <Input
            label="MRP Price (₹)"
            placeholder="Optional"
            keyboardType="numeric"
            value={form.MRPPrice}
            onChangeText={(t) => setFormField('MRPPrice', t)}
          />

          <Button
            title="Save to Inventory"
            loading={submitting}
            onPress={handleAddSupplement}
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
  listContent: {
    padding: 12,
  },
  columnWrapper: {
    justifyContent: 'space-between',
  },
  productCard: {
    width: '48%',
    borderRadius: 16,
    padding: 12,
    borderWidth: 1,
    marginBottom: 12,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.1,
    shadowRadius: 4,
    elevation: 2,
  },
  cardHeader: {
    marginBottom: 8,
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
  },
  productTitle: {
    fontSize: 14,
    fontWeight: '700',
    lineHeight: 18,
  },
  variantRow: {
    flexDirection: 'row',
    gap: 6,
    marginBottom: 8,
  },
  flavourTag: {
    fontSize: 11,
  },
  weightTag: {
    fontSize: 11,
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
  modalForm: {
    paddingBottom: 8,
  },
  twoCol: {
    flexDirection: 'row',
  },
});
