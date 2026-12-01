import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  KeyboardAvoidingView,
  Platform,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { addMonths, subDays, format } from 'date-fns';
import { useTheme } from '../../context/ThemeContext';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { useSync } from '../../context/SyncContext';
import { api } from '../../services/api';
import { loadProductsCache, filterProducts, refreshAllProductsCache } from '../../services/catalogCache';
import { loadMembersCache, filterMembers } from '../../services/membersCache';
import { OUTBOX_STATUS, computePendingStockDeductions } from '../../services/outbox';
import Header from '../../components/Header';
import Input from '../../components/Input';
import Button from '../../components/Button';
import Badge from '../../components/Badge';
import MobileDrawer from '../../components/MobileDrawer';
import PendingBalancesTab from './PendingBalancesTab';
import ReAdmissionTab from './ReAdmissionTab';
import { colors } from '../../theme/colors';

export default function BillingScreen({ navigation, route }) {
  const { theme } = useTheme();
  const { userRole, gymId, userId } = useAuth();
  const { showToast } = useToast();
  const { items: outboxItems, lastSyncedAt, isOnline } = useSync();

  const isStaff = userRole === 'STAFF';
  const [activeTab, setActiveTab] = useState('admission'); // 'admission' | 'readmission' | 'renewal' | 'pending' | 'supplement'
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [supplementsForbidden, setSupplementsForbidden] = useState(false);

  // New Admission State
  const [admissionForm, setAdmissionForm] = useState({
    Name: '',
    Mobile: '',
    Gender: 'Male',
    Age: '',
    PlanType: 'Gym & Cardio',
    PlanPeriod: '1',
    LastPaymentAmount: '',
    Billtype: 'CASH',
    Remark: '',
  });

  // Renewal State
  const [renewalSearch, setRenewalSearch] = useState('');
  const [searchedMembers, setSearchedMembers] = useState([]);
  const [selectedRenewalMember, setSelectedRenewalMember] = useState(null);
  const [renewalForm, setRenewalForm] = useState({
    PlanPeriod: '1',
    Amount: '',
    PaymentMode: 'CASH',
    Remark: '',
  });

  // Supplement Sale State
  const [supplements, setSupplements] = useState([]);
  const [showingCache, setShowingCache] = useState(false);
  const [selectedSupplement, setSelectedSupplement] = useState(null);
  const [supplementForm, setSupplementForm] = useState({
    customerName: '',
    customerMobile: '',
    quantity: '1',
    paymentMode: 'CASH',
  });
  const [saleErrors, setSaleErrors] = useState({});

  useEffect(() => {
    if (route?.params?.tab || route?.params?.action) {
      if (route?.params?.tab) {
        const requested = route.params.tab;
        if (requested === 'pending' && isStaff) {
          setActiveTab('admission');
        } else {
          setActiveTab(requested);
        }
      }
      navigation?.setParams?.({ tab: undefined, action: undefined });
    }
  }, [route?.params?.tab, route?.params?.action, isStaff, navigation]);

  const fetchSupplements = useCallback(async () => {
    try {
      const res = await api.get('/api/proteins/?page=1&page_size=50');
      if (res.status === 403) {
        setSupplementsForbidden(true);
        return;
      }
      if (res.ok && res.data) {
        setSupplementsForbidden(false);
        const list = Array.isArray(res.data) ? res.data : res.data.data || [];
        setSupplements(list);
        setShowingCache(false);
        refreshAllProductsCache(gymId).catch(() => {});
      } else {
        const cached = await loadProductsCache(gymId);
        if (cached) {
          setSupplements(filterProducts(cached.list, ''));
          setShowingCache(true);
        }
      }
    } catch (_) {}
  }, [gymId]);

  useEffect(() => {
    fetchSupplements();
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

  const pendingSupplementSales = useMemo(() => {
    return (outboxItems || []).filter(
      (item) => item.entity_type === 'supplement_invoice' && item.status !== OUTBOX_STATUS.DONE
    );
  }, [outboxItems]);

  const queuedRenewals = useMemo(() => {
    return (outboxItems || []).filter(
      (item) => item.entity_type === 'member_renewal' && item.status !== OUTBOX_STATUS.DONE
    );
  }, [outboxItems]);

  const getQueuedBadgeProps = (status) => {
    if (status === OUTBOX_STATUS.CONFLICT) return { label: 'Conflict', type: 'danger' };
    if (status === OUTBOX_STATUS.FAILED) return { label: 'Sync failed', type: 'danger' };
    if (status === OUTBOX_STATUS.NEEDS_REVIEW) return { label: 'Needs Review', type: 'warning' };
    return { label: 'Pending sync', type: 'warning' };
  };

  // Search member for renewal
  const handleSearchRenewal = async (term) => {
    setRenewalSearch(term);
    if (!term || term.length < 2) {
      setSearchedMembers([]);
      return;
    }
    try {
      const res = await api.get(`/api/members/?page=1&page_size=10&search=${encodeURIComponent(term)}`);
      if (res.ok && res.data) {
        const list = Array.isArray(res.data) ? res.data : res.data.data || [];
        setSearchedMembers(list);
      } else if (res.status === 0) {
        const cached = await loadMembersCache({ gymId, userId });
        setSearchedMembers(cached ? filterMembers(cached.list, term).slice(0, 10) : []);
      }
    } catch (_) {}
  };

  // Submit Admission
  const handleSubmitAdmission = async () => {
    if (!admissionForm.Name.trim()) {
      showToast('Please enter member name', 'error');
      return;
    }
    if (!admissionForm.Mobile.trim() || admissionForm.Mobile.length < 10) {
      showToast('Please enter a 10-digit mobile number', 'error');
      return;
    }
    if (!admissionForm.LastPaymentAmount) {
      showToast('Please enter paid amount', 'error');
      return;
    }

    setSubmitting(true);
    try {
      const ageNum = parseInt(admissionForm.Age, 10);
      const amountNum = parseFloat(admissionForm.LastPaymentAmount);
      const planPeriodStr = String(admissionForm.PlanPeriod ?? '1').trim() || '1';
      const res = await api.post('/api/members', {
        ...admissionForm,
        Name: admissionForm.Name.trim(),
        Mobile: admissionForm.Mobile.trim(),
        Age: !isNaN(ageNum) && ageNum > 0 ? ageNum : null,
        PlanPeriod: planPeriodStr,
        LastPaymentAmount: !isNaN(amountNum) ? amountNum : 0,
        paymentMode: admissionForm.Billtype || 'CASH',
        Remark: admissionForm.Remark?.trim() || null,
      });

      if (res.ok) {
        showToast(
          res.queued ? 'Saved offline, will sync' : 'New admission created successfully!',
          'success'
        );
        setAdmissionForm({
          Name: '',
          Mobile: '',
          Gender: 'Male',
          Age: '',
          PlanType: 'Gym & Cardio',
          PlanPeriod: '1',
          LastPaymentAmount: '',
          Billtype: 'CASH',
          Remark: '',
        });
      } else {
        showToast(res.error || 'Failed to create admission', 'error');
      }
    } catch (e) {
      showToast('Network error while creating admission', 'error');
    } finally {
      setSubmitting(false);
    }
  };

  // Submit Renewal
  const handleSubmitRenewal = async () => {
    if (!selectedRenewalMember) {
      showToast('Please select a member first', 'error');
      return;
    }
    if (!renewalForm.Amount) {
      showToast('Please enter renewal amount', 'error');
      return;
    }

    setSubmitting(true);
    try {
      // Backend route is POST /api/members/renewal with a MemberCreate body (same as web).
      const months = parseInt(renewalForm.PlanPeriod, 10) || 1;
      const periodLabels = { 1: 'Monthly', 3: 'Quarterly', 6: 'HalfYearly', 12: 'Yearly' };
      const today = new Date();
      const todayStr = format(today, 'yyyy-MM-dd');
      const amountNum = parseFloat(renewalForm.Amount) || 0;
      const renewalName = selectedRenewalMember.Name;
      const res = await api.post(
        '/api/members/renewal',
        {
          Name: renewalName,
          MembershipReceiptnumber: selectedRenewalMember.MembershipReceiptnumber,
          PlanType: selectedRenewalMember.PlanType || null,
          PlanPeriod: periodLabels[months] || String(months),
          Billtype: 'Renewal',
          DateOfReJoin: todayStr,
          LastPaymentDate: todayStr,
          NextDuedate: format(subDays(addMonths(today, months), 1), 'yyyy-MM-dd'),
          LastPaymentAmount: amountNum,
          paidAmount: amountNum,
          paymentMode: renewalForm.PaymentMode,
          Remark: renewalForm.Remark?.trim() || null,
        },
        { label: `Renewal – ${renewalName}`, entityType: 'member_renewal' }
      );

      if (res.ok) {
        showToast(res.queued ? 'Saved offline, will sync' : 'Membership renewed successfully!', 'success');
        setSelectedRenewalMember(null);
        setRenewalSearch('');
        setRenewalForm({
          PlanPeriod: '1',
          Amount: '',
          PaymentMode: 'CASH',
          Remark: '',
        });
      } else {
        showToast(res.error || 'Failed to renew membership', 'error');
      }
    } catch (e) {
      showToast('Error submitting renewal', 'error');
    } finally {
      setSubmitting(false);
    }
  };

  // Submit Supplement Sale (ordered stock adjustment + invoice creation)
  const handleSubmitSupplementSale = async () => {
    const errs = {};
    if (!selectedSupplement) errs.product = 'Please select a product';
    if (!supplementForm.customerName.trim()) errs.customerName = 'Customer name is required';
    const qty = parseInt(supplementForm.quantity, 10);
    if (isNaN(qty) || qty <= 0) errs.quantity = 'Enter a valid positive quantity';
    if (Object.keys(errs).length) {
      setSaleErrors(errs);
      return;
    }
    setSaleErrors({});

    const pendingSold = pendingStockDeductions[selectedSupplement.id] || 0;
    const availableStock = Math.max(0, (selectedSupplement.Quantity || 0) - pendingSold);
    if (qty > availableStock) {
      showToast(`Only ${availableStock} in stock`, 'error');
      return;
    }

    const unitRate = Number(selectedSupplement.SellingPrice || selectedSupplement.MRPPrice || 0);
    const totalAmount = unitRate * qty;
    const productDesc = `${selectedSupplement.Brand || ''} ${selectedSupplement.ProductName || ''}${
      selectedSupplement.Flavour ? ` (${selectedSupplement.Flavour})` : ''
    }`.trim();

    setSubmitting(true);
    try {
      const res = await api.postGroup([
        {
          method: 'POST',
          path: `/api/proteins/${selectedSupplement.id}/adjust-stock`,
          body: {
            adjustment: -qty,
            reason: 'Sale',
          },
          entityType: 'supplement_stock',
          label: `Supplement stock: ${selectedSupplement.ProductName || 'Item'} (-${qty})`,
        },
        {
          method: 'POST',
          path: '/api/invoices',
          body: {
            customerName: supplementForm.customerName.trim(),
            customerPhone: supplementForm.customerMobile?.trim() || null,
            invoiceType: 'Protein',
            status: 'PAID',
            paymentMode: supplementForm.paymentMode,
            subTotal: totalAmount,
            tax: 0,
            discount: 0,
            total: totalAmount,
            paidAmount: totalAmount,
            items: [
              {
                description: productDesc,
                quantity: qty,
                rate: unitRate,
                amount: totalAmount,
              },
            ],
          },
          entityType: 'supplement_invoice',
          label: `Supplement sale: ${supplementForm.customerName.trim()} (₹${totalAmount})`,
        },
      ]);

      if (res.ok) {
        showToast(
          res.queued ? 'Saved offline, will sync' : 'Supplement sale recorded!',
          'success'
        );
        setSelectedSupplement(null);
        setSupplementForm({
          customerName: '',
          customerMobile: '',
          quantity: '1',
          paymentMode: 'CASH',
        });
        if (!res.queued) {
          fetchSupplements();
        }
      } else {
        showToast(res.error || 'Failed to record supplement sale', 'error');
      }
    } catch (e) {
      showToast('Error recording sale', 'error');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <Header
        title="Billing & POS"
        onOpenDrawer={() => setIsDrawerOpen(true)}
      />

      <MobileDrawer
        isOpen={isDrawerOpen}
        onClose={() => setIsDrawerOpen(false)}
        navigation={navigation}
        currentRoute="Billing"
      />

      {/* Segmented Tab Navigation */}
      <View style={[styles.tabBarWrapper, { backgroundColor: theme.colors.surface, borderBottomColor: theme.colors.border }]}>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.tabBar}>
          {[
            { id: 'admission', label: 'Admission', icon: 'person-add-outline' },
            { id: 'readmission', label: 'Re-Admission', icon: 'person-outline' },
            { id: 'renewal', label: 'Renewal', icon: 'refresh-outline' },
            ...(!isStaff ? [{ id: 'pending', label: 'Pending', icon: 'time-outline' }] : []),
            ...(!supplementsForbidden ? [{ id: 'supplement', label: 'Supplement', icon: 'cube-outline' }] : []),
          ].map((tab) => {
            const isActive = activeTab === tab.id;
            return (
              <TouchableOpacity
                key={tab.id}
                testID={`billing-tab-${tab.id}`}
                onPress={() => setActiveTab(tab.id)}
                style={[
                  styles.tabItem,
                  isActive && {
                    backgroundColor: colors.primaryMuted,
                    borderColor: colors.primary,
                  },
                ]}
              >
                <Ionicons
                  name={tab.icon}
                  size={16}
                  color={isActive ? colors.primary : theme.colors.textMuted}
                  style={{ marginRight: 6 }}
                />
                <Text
                  style={[
                    styles.tabLabel,
                    {
                      color: isActive ? colors.primary : theme.colors.textMuted,
                      fontWeight: isActive ? '700' : '500',
                    },
                  ]}
                >
                  {tab.label}
                </Text>
              </TouchableOpacity>
            );
          })}
        </ScrollView>
      </View>

      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={{ flex: 1 }}
      >
        <ScrollView
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
        >
          {/* TAB 1: NEW ADMISSION */}
          {activeTab === 'admission' && (
            <View style={[styles.card, { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder }]}>
              <Text style={[styles.cardTitle, { color: theme.colors.text }]}>New Member Admission</Text>
              <Text style={[styles.cardSubtitle, { color: theme.colors.textDim }]}>
                Register a new member and create their invoice
              </Text>

              <Input
                label="Full Name"
                placeholder="e.g. John Doe"
                value={admissionForm.Name}
                onChangeText={(t) => setAdmissionForm((p) => ({ ...p, Name: t }))}
                required
              />

              <Input
                label="Mobile Number"
                placeholder="10-digit mobile"
                keyboardType="phone-pad"
                value={admissionForm.Mobile}
                onChangeText={(t) => setAdmissionForm((p) => ({ ...p, Mobile: t }))}
                required
              />

              <View style={styles.twoCol}>
                <Input
                  label="Plan Duration (Months)"
                  placeholder="1, 3, 6, 12"
                  keyboardType="numeric"
                  value={admissionForm.PlanPeriod}
                  onChangeText={(t) => setAdmissionForm((p) => ({ ...p, PlanPeriod: t }))}
                  containerStyle={{ flex: 1, marginRight: 8 }}
                />

                <Input
                  label="Fee Amount (₹)"
                  placeholder="e.g. 1500"
                  keyboardType="numeric"
                  value={admissionForm.LastPaymentAmount}
                  onChangeText={(t) => setAdmissionForm((p) => ({ ...p, LastPaymentAmount: t }))}
                  required
                  containerStyle={{ flex: 1 }}
                />
              </View>

              <View style={styles.paymentModeSection}>
                <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>Payment Mode</Text>
                <View style={styles.modePillRow}>
                  {['CASH', 'UPI', 'CARD'].map((mode) => (
                    <TouchableOpacity
                      key={mode}
                      onPress={() => setAdmissionForm((p) => ({ ...p, Billtype: mode }))}
                      style={[
                        styles.modePill,
                        {
                          backgroundColor:
                            admissionForm.Billtype === mode ? colors.primary : theme.colors.surfaceElevated,
                          borderColor:
                            admissionForm.Billtype === mode ? colors.primary : theme.colors.border,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.modePillText,
                          {
                            color: admissionForm.Billtype === mode ? '#fff' : theme.colors.text,
                            fontWeight: admissionForm.Billtype === mode ? '700' : '500',
                          },
                        ]}
                      >
                        {mode}
                      </Text>
                    </TouchableOpacity>
                  ))}
                </View>
              </View>

              <Input
                label="Remarks"
                placeholder="Optional notes"
                value={admissionForm.Remark}
                onChangeText={(t) => setAdmissionForm((p) => ({ ...p, Remark: t }))}
                multiline
                numberOfLines={2}
              />

              <Button
                title="Complete Admission"
                loading={submitting}
                onPress={handleSubmitAdmission}
                style={{ marginTop: 8 }}
              />
            </View>
          )}

          {/* TAB 2: RE-ADMISSION */}
          {activeTab === 'readmission' && <ReAdmissionTab navigation={navigation} />}

          {/* TAB 3: RENEWAL */}
          {activeTab === 'renewal' && (
            <View style={[styles.card, { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder }]}>
              <Text style={[styles.cardTitle, { color: theme.colors.text }]}>Membership Renewal</Text>
              <Text style={[styles.cardSubtitle, { color: theme.colors.textDim }]}>
                Search member to extend membership
              </Text>

              {!selectedRenewalMember ? (
                <>
                  <Input
                    testID="renewal-search-input"
                    placeholder="Search member by name or phone..."
                    value={renewalSearch}
                    onChangeText={handleSearchRenewal}
                    leftIcon={<Ionicons name="search" size={18} color={theme.colors.textDim} />}
                  />

                  {searchedMembers.length > 0 && (
                    <View style={styles.searchResultsBox}>
                      {searchedMembers.map((m, index) => (
                        <TouchableOpacity
                          key={m.id || index}
                          testID={`renewal-result-${index}`}
                          onPress={() => setSelectedRenewalMember(m)}
                          style={[styles.memberSearchItem, { borderBottomColor: theme.colors.border }]}
                        >
                          <View>
                            <Text style={[styles.searchMemberName, { color: theme.colors.text }]}>{m.Name}</Text>
                            <Text style={[styles.searchMemberSub, { color: theme.colors.textDim }]}>
                              {m.Mobile} • Exp: {m.MembershipExpiryDate?.split('T')[0] || 'N/A'}
                            </Text>
                          </View>
                          <Ionicons name="add-circle" size={24} color={colors.primary} />
                        </TouchableOpacity>
                      ))}
                    </View>
                  )}
                </>
              ) : (
                <View style={styles.selectedMemberBox}>
                  <View style={[styles.selectedHeader, { backgroundColor: `${colors.primary}15` }]}>
                    <View>
                      <Text style={[styles.selectedName, { color: colors.primary }]}>{selectedRenewalMember.Name}</Text>
                      <Text style={[styles.selectedExpiry, { color: theme.colors.textMuted }]}>
                        Current Expiry: {selectedRenewalMember.MembershipExpiryDate?.split('T')[0] || 'N/A'}
                      </Text>
                    </View>
                    <TouchableOpacity onPress={() => setSelectedRenewalMember(null)}>
                      <Ionicons name="close-circle" size={22} color={colors.danger} />
                    </TouchableOpacity>
                  </View>

                  <View style={styles.twoCol}>
                    <Input
                      testID="renewal-months-input"
                      label="Renew Duration (Months)"
                      placeholder="1, 3, 6, 12"
                      keyboardType="numeric"
                      value={renewalForm.PlanPeriod}
                      onChangeText={(t) => setRenewalForm((p) => ({ ...p, PlanPeriod: t }))}
                      containerStyle={{ flex: 1, marginRight: 8 }}
                    />
                    <Input
                      testID="renewal-amount-input"
                      label="Renewal Fee (₹)"
                      placeholder="e.g. 1500"
                      keyboardType="numeric"
                      value={renewalForm.Amount}
                      onChangeText={(t) => setRenewalForm((p) => ({ ...p, Amount: t }))}
                      required
                      containerStyle={{ flex: 1 }}
                    />
                  </View>

                  <View style={styles.paymentModeSection}>
                    <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>Payment Mode</Text>
                    <View testID="renewal-payment-mode" style={styles.modePillRow}>
                      {['CASH', 'UPI', 'CARD', 'BANK'].map((mode) => (
                        <TouchableOpacity
                          key={mode}
                          onPress={() => setRenewalForm((p) => ({ ...p, PaymentMode: mode }))}
                          style={[
                            styles.modePill,
                            {
                              backgroundColor:
                                renewalForm.PaymentMode === mode ? colors.primary : theme.colors.surfaceElevated,
                              borderColor:
                                renewalForm.PaymentMode === mode ? colors.primary : theme.colors.border,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              styles.modePillText,
                              {
                                color: renewalForm.PaymentMode === mode ? '#fff' : theme.colors.text,
                                fontWeight: renewalForm.PaymentMode === mode ? '700' : '500',
                              },
                            ]}
                          >
                            {mode}
                          </Text>
                        </TouchableOpacity>
                      ))}
                    </View>
                  </View>

                  <Button
                    testID="renewal-submit-btn"
                    title="Confirm Renewal"
                    loading={submitting}
                    onPress={handleSubmitRenewal}
                    style={{ marginTop: 8 }}
                  />
                </View>
              )}

              {queuedRenewals.length > 0 && (
                <View style={{ marginTop: 18 }}>
                  <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>
                    Waiting to sync
                  </Text>
                  {queuedRenewals.map((item) => {
                    const body = item.parsedBody || {};
                    const amount = Number(body.LastPaymentAmount ?? body.paidAmount) || 0;
                    const badge = getQueuedBadgeProps(item.status);
                    return (
                      <TouchableOpacity
                        key={item.id}
                        testID="queued-renewal-row"
                        activeOpacity={0.8}
                        onPress={() => navigation?.navigate?.('SyncStatus')}
                        style={[
                          styles.pendingSaleRow,
                          {
                            backgroundColor: theme.colors.surfaceElevated,
                            borderColor: 'rgba(245, 158, 11, 0.4)',
                          },
                        ]}
                      >
                        <View style={{ flex: 1 }}>
                          <Text style={[styles.pendingSaleTitle, { color: theme.colors.text }]} numberOfLines={1}>
                            {body.Name || 'Member'} • ₹{amount.toLocaleString('en-IN')}
                          </Text>
                          <Text style={[styles.pendingSaleSub, { color: theme.colors.textMuted }]} numberOfLines={1}>
                            {body.PlanPeriod || 'Renewal'} • {body.paymentMode || 'CASH'}
                          </Text>
                        </View>
                        <Badge label={badge.label} type={badge.type} size="sm" />
                      </TouchableOpacity>
                    );
                  })}
                </View>
              )}
            </View>
          )}

          {/* TAB 4: PENDING BALANCES */}
          {activeTab === 'pending' && !isStaff && <PendingBalancesTab />}

          {/* TAB 5: SUPPLEMENT SALE */}
          {activeTab === 'supplement' && !supplementsForbidden && (
            <View style={[styles.card, { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder }]}>
              <Text style={[styles.cardTitle, { color: theme.colors.text }]}>Supplement POS</Text>
              <Text style={[styles.cardSubtitle, { color: theme.colors.textDim }]}>
                Sell protein powder or gym supplements
              </Text>

              {/* Supplement selector */}
              <Text style={[styles.fieldLabel, { color: theme.colors.text, marginBottom: 8 }]}>Select Product</Text>
              {showingCache && (
                <Text style={{ color: theme.colors.textDim, fontSize: 12, marginBottom: 8 }}>
                  Offline - showing saved list
                </Text>
              )}
              {supplements.length === 0 && (
                <Text style={{ color: theme.colors.textDim, fontSize: 13, marginBottom: 8 }}>
                  No products available. Open this screen once while online to save the product list for offline sales.
                </Text>
              )}
              {!!saleErrors.product && (
                <Text testID="error-product" style={{ color: colors.danger, fontSize: 12, marginBottom: 8 }}>
                  {saleErrors.product}
                </Text>
              )}
              <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.productScroll}>
                {supplements.map((item) => {
                  const isSelected = selectedSupplement?.id === item.id;
                  const pendingSold = pendingStockDeductions[item.id] || 0;
                  const effectiveQty = Math.max(0, (item.Quantity || 0) - pendingSold);
                  return (
                    <TouchableOpacity
                      key={item.id}
                      onPress={() => {
                        setSelectedSupplement(item);
                        setSaleErrors((e) => (e.product ? { ...e, product: undefined } : e));
                      }}
                      style={[
                        styles.productCard,
                        {
                          backgroundColor: isSelected ? colors.primaryMuted : theme.colors.surfaceElevated,
                          borderColor: isSelected ? colors.primary : theme.colors.border,
                        },
                      ]}
                    >
                      <Text style={[styles.productBrand, { color: theme.colors.textDim }]}>{item.Brand}</Text>
                      <Text style={[styles.productName, { color: theme.colors.text }]} numberOfLines={1}>
                        {item.ProductName}
                      </Text>
                      <Text style={[styles.productPrice, { color: colors.primary }]}>
                        ₹{item.SellingPrice || item.MRPPrice || 0}
                      </Text>
                      <Text style={[styles.stockText, { color: effectiveQty < 5 ? colors.danger : colors.success }]}>
                        Stock: {effectiveQty}
                        {pendingSold > 0 ? ` (-${pendingSold} pending)` : ''}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </ScrollView>

              {selectedSupplement && (
                <View style={{ marginTop: 16 }}>
                  <Input
                    label="Customer Name"
                    placeholder="Buyer's name"
                    value={supplementForm.customerName}
                    onChangeText={(t) => {
                      setSupplementForm((p) => ({ ...p, customerName: t }));
                      setSaleErrors((e) => (e.customerName ? { ...e, customerName: undefined } : e));
                    }}
                    error={saleErrors.customerName}
                    errorTestID="error-customer-name"
                    required
                  />

                  <View style={styles.twoCol}>
                    <Input
                      label="Quantity"
                      keyboardType="numeric"
                      value={supplementForm.quantity}
                      onChangeText={(t) => {
                        setSupplementForm((p) => ({ ...p, quantity: t }));
                        setSaleErrors((e) => (e.quantity ? { ...e, quantity: undefined } : e));
                      }}
                      error={saleErrors.quantity}
                      errorTestID="error-quantity"
                      containerStyle={{ flex: 1, marginRight: 8 }}
                    />
                    <Input
                      label="Customer Mobile"
                      placeholder="Optional"
                      keyboardType="phone-pad"
                      value={supplementForm.customerMobile}
                      onChangeText={(t) => setSupplementForm((p) => ({ ...p, customerMobile: t }))}
                      containerStyle={{ flex: 1 }}
                    />
                  </View>

                  <Button
                    title="Generate Invoice & Sell"
                    loading={submitting}
                    onPress={handleSubmitSupplementSale}
                    style={{ marginTop: 8 }}
                  />
                </View>
              )}

              {pendingSupplementSales.length > 0 && (
                <View style={{ marginTop: 18 }}>
                  <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>
                    Queued Supplement Sales
                  </Text>
                  {pendingSupplementSales.map((sale) => {
                    const body = sale.parsedBody || {};
                    const badge = getQueuedBadgeProps(sale.status);
                    return (
                      <TouchableOpacity
                        key={sale.id}
                        activeOpacity={0.8}
                        onPress={() => navigation?.navigate?.('SyncStatus')}
                        style={[
                          styles.pendingSaleRow,
                          {
                            backgroundColor: theme.colors.surfaceElevated,
                            borderColor: 'rgba(245, 158, 11, 0.4)',
                          },
                        ]}
                      >
                        <View style={{ flex: 1 }}>
                          <Text style={[styles.pendingSaleTitle, { color: theme.colors.text }]} numberOfLines={1}>
                            {body.customerName || 'Customer'} • ₹{body.total || 0}
                          </Text>
                          <Text style={[styles.pendingSaleSub, { color: theme.colors.textMuted }]} numberOfLines={1}>
                            {body.items?.[0]?.description || 'Supplement sale'} (x{body.items?.[0]?.quantity || 1})
                          </Text>
                        </View>
                        <Badge
                          label={badge.label}
                          type={badge.type}
                          size="sm"
                        />
                      </TouchableOpacity>
                    );
                  })}
                </View>
              )}
            </View>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  tabBarWrapper: {
    borderBottomWidth: 1,
  },
  tabBar: {
    flexDirection: 'row',
    padding: 8,
    paddingHorizontal: 10,
  },
  tabItem: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 9,
    paddingHorizontal: 14,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: 'transparent',
    marginHorizontal: 3,
  },
  tabLabel: {
    fontSize: 13,
  },
  scrollContent: {
    padding: 16,
  },
  card: {
    borderRadius: 16,
    padding: 16,
    borderWidth: 1,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.15,
    shadowRadius: 6,
    elevation: 3,
  },
  cardTitle: {
    fontSize: 18,
    fontWeight: '700',
    letterSpacing: -0.3,
  },
  cardSubtitle: {
    fontSize: 12,
    marginTop: 2,
    marginBottom: 16,
  },
  twoCol: {
    flexDirection: 'row',
  },
  paymentModeSection: {
    marginBottom: 16,
  },
  fieldLabel: {
    fontSize: 13,
    fontWeight: '600',
    marginBottom: 6,
  },
  modePillRow: {
    flexDirection: 'row',
    gap: 8,
  },
  modePill: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1,
  },
  modePillText: {
    fontSize: 13,
  },
  searchResultsBox: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#333',
    overflow: 'hidden',
    marginTop: 4,
    marginBottom: 16,
  },
  memberSearchItem: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 12,
    borderBottomWidth: 1,
  },
  searchMemberName: {
    fontSize: 14,
    fontWeight: '600',
  },
  searchMemberSub: {
    fontSize: 12,
    marginTop: 2,
  },
  selectedMemberBox: {
    marginTop: 8,
  },
  selectedHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 12,
    borderRadius: 10,
    marginBottom: 16,
  },
  selectedName: {
    fontSize: 16,
    fontWeight: '700',
  },
  selectedExpiry: {
    fontSize: 12,
    marginTop: 2,
  },
  productScroll: {
    marginBottom: 8,
  },
  productCard: {
    width: 140,
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
    marginRight: 10,
  },
  productBrand: {
    fontSize: 11,
    textTransform: 'uppercase',
    fontWeight: '600',
  },
  productName: {
    fontSize: 13,
    fontWeight: '700',
    marginVertical: 4,
  },
  productPrice: {
    fontSize: 15,
    fontWeight: '800',
  },
  stockText: {
    fontSize: 11,
    fontWeight: '600',
    marginTop: 4,
  },
  pendingSaleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 12,
    borderRadius: 10,
    borderWidth: 1,
    marginBottom: 8,
    gap: 8,
  },
  pendingSaleTitle: {
    fontSize: 13,
    fontWeight: '700',
  },
  pendingSaleSub: {
    fontSize: 11,
    marginTop: 2,
  },
});
