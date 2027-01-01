import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ActivityIndicator,
  ScrollView,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { format } from 'date-fns';
import { useTheme } from '../../context/ThemeContext';
import { useToast } from '../../context/ToastContext';
import { useAuth } from '../../context/AuthContext';
import { useSync } from '../../context/SyncContext';
import { api } from '../../services/api';
import { saveBillingCache, loadBillingCache } from '../../services/billingCache';
import {
  OUTBOX_STATUS,
  computePendingPayments,
  computePendingDiscounts,
} from '../../services/outbox';
import { checkDuePayment, duePaymentRows, roundMoney } from '../../services/pricing';
import MoneySummary from '../../components/MoneySummary';
import { sendPaymentReminder } from '../../services/paymentReminder';
import Input from '../../components/Input';
import Button from '../../components/Button';
import Badge from '../../components/Badge';
import Modal from '../../components/Modal';
import { colors } from '../../theme/colors';

const PAYMENT_MODES = ['CASH', 'UPI', 'CARD', 'BANK'];

export default function PendingBalancesTab() {
  const { theme } = useTheme();
  const { showToast } = useToast();
  const { gymId } = useAuth();
  const { items: outboxItems, lastSyncedAt, isOnline } = useSync();

  const [showingCache, setShowingCache] = useState(false);
  const [loading, setLoading] = useState(true);
  const [forbidden, setForbidden] = useState(false);
  const [balances, setBalances] = useState([]);
  const [summary, setSummary] = useState({ totalPending: 0, totalCount: 0, overdueCount: 0 });
  const [filter, setFilter] = useState('all'); // 'all' | 'pending' | 'partial' | 'overdue'

  // Modals
  const [showAddModal, setShowAddModal] = useState(false);
  const [payTarget, setPayTarget] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [remindingId, setRemindingId] = useState(null);

  const [newBalance, setNewBalance] = useState({
    entityType: 'member',
    entityName: '',
    phone: '',
    amount: '',
    dueDate: format(new Date(), 'yyyy-MM-dd'),
    notes: '',
  });

  const [addErrors, setAddErrors] = useState({});
  const isAddDirty = !!(
    newBalance.entityName.trim() ||
    newBalance.phone ||
    newBalance.amount ||
    newBalance.notes ||
    newBalance.entityType !== 'member'
  );
  const clearAddError = (field) => setAddErrors((e) => (e[field] ? { ...e, [field]: undefined } : e));
  const closeAddModal = () => {
    setShowAddModal(false);
    setNewBalance({
      entityType: 'member',
      entityName: '',
      phone: '',
      amount: '',
      dueDate: format(new Date(), 'yyyy-MM-dd'),
      notes: '',
    });
    setAddErrors({});
  };

  const [paymentData, setPaymentData] = useState({
    amount: '',
    discount: '',
    paymentMode: 'CASH',
    notes: '',
  });
  const [initialPayAmount, setInitialPayAmount] = useState('');
  const isPayDirty = !!(
    paymentData.amount !== initialPayAmount ||
    paymentData.notes ||
    paymentData.discount
  );
  const closePayModal = () => {
    setPayTarget(null);
    setInitialPayAmount('');
    setPaymentData({ amount: '', discount: '', paymentMode: 'CASH', notes: '' });
  };

  const requestIdRef = useRef(0);

  const fetchBalances = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    const pageSize = 200;
    const maxPages = 100;
    const basePath =
      filter === 'overdue' ? '/api/invoices/pending/overdue' : '/api/invoices/pending';
    const seenIds = new Set();
    const allRows = [];

    try {
      setLoading(true);
      const sumPromise = api.get('/api/invoices/pending/summary');
      let sumRes = null;
      let pageFailed = false;

      // Load pages in order until a page returns fewer than 200 rows.
      for (let page = 1; page <= maxPages; page += 1) {
        let url = `${basePath}?page=${page}&page_size=${pageSize}`;
        if (filter !== 'overdue' && filter !== 'all') {
          url += `&status_filter=${encodeURIComponent(filter)}`;
        }

        let balRes;
        if (page === 1) {
          [balRes, sumRes] = await Promise.all([api.get(url), sumPromise]);
        } else {
          balRes = await api.get(url);
        }

        // Ignore late answers after the filter changes.
        if (requestId !== requestIdRef.current) return;

        if (balRes.status === 403 || sumRes?.status === 403) {
          setForbidden(true);
          setBalances([]);
          return;
        }

        if (!balRes.ok || !Array.isArray(balRes.data)) {
          pageFailed = true;
          break;
        }

        for (const row of balRes.data) {
          const rowId = row?.id ?? row?._id;
          if (rowId != null) {
            if (seenIds.has(rowId)) continue;
            seenIds.add(rowId);
          }
          allRows.push(row);
        }

        if (balRes.data.length < pageSize) {
          break;
        }
      }

      if (requestId !== requestIdRef.current) return;

      setForbidden(false);
      if (!pageFailed) {
        setBalances(allRows);
        setShowingCache(false);
        saveBillingCache(`pending_list_${filter}`, allRows, gymId);
        if (sumRes?.ok && sumRes.data) {
          setSummary(sumRes.data);
          saveBillingCache('pending_summary', sumRes.data, gymId);
        }
      } else {
        // Offline or failed page: show the last saved list for this gym.
        const cachedList = await loadBillingCache(`pending_list_${filter}`, gymId);
        if (requestId !== requestIdRef.current) return;
        if (cachedList && Array.isArray(cachedList.data)) {
          setBalances(cachedList.data);
          setShowingCache(true);
          const cachedSum = await loadBillingCache('pending_summary', gymId);
          if (requestId !== requestIdRef.current) return;
          if (cachedSum?.data) setSummary(cachedSum.data);
        } else {
          setBalances([]);
          // An empty list alone looks like no dues.
          showToast('Failed to load pending balances', 'error');
        }
      }
    } catch (_) {
      if (requestId !== requestIdRef.current) return;
      showToast('Failed to load pending balances', 'error');
    } finally {
      if (requestId === requestIdRef.current) {
        setLoading(false);
      }
    }
  }, [filter, showToast, gymId]);

  useEffect(() => {
    fetchBalances();
    return () => {
      requestIdRef.current += 1;
    };
  }, [fetchBalances]);

  useEffect(() => {
    if (lastSyncedAt && isOnline) {
      fetchBalances();
    }
  }, [lastSyncedAt, isOnline, fetchBalances]);

  // Pending balances created offline that are not on the server yet.
  const queuedBalances = useMemo(
    () =>
      (outboxItems || []).filter(
        (item) => item.entity_type === 'pending_balance' && item.status !== OUTBOX_STATUS.DONE
      ),
    [outboxItems]
  );

  // Payments queued against server balances: shown as a note, stored numbers are untouched.
  const queuedPayments = useMemo(() => computePendingPayments(outboxItems), [outboxItems]);
  const queuedDiscounts = useMemo(() => computePendingDiscounts(outboxItems), [outboxItems]);
  // Due of the open balance, less the payments that wait for sync.
  const payDue = payTarget
    ? roundMoney(
        Math.max(
          0,
          (Number(payTarget.amount) || 0) -
            (Number(payTarget.paidAmount) || 0) -
            (queuedPayments[payTarget.id] || 0)
        )
      )
    : 0;

  const getQueuedBadge = (status) => {
    if (status === OUTBOX_STATUS.CONFLICT) return <Badge label="Conflict" type="danger" size="sm" />;
    if (status === OUTBOX_STATUS.FAILED) return <Badge label="Sync failed" type="danger" size="sm" />;
    if (status === OUTBOX_STATUS.NEEDS_REVIEW) return <Badge label="Needs Review" type="warning" size="sm" />;
    return <Badge label="Pending sync" type="warning" size="sm" />;
  };

  const handleAddBalance = async () => {
    const amountNum = parseFloat(newBalance.amount);
    const errs = {};
    if (!newBalance.entityName.trim()) errs.entityName = 'Name is required';
    if (isNaN(amountNum) || amountNum <= 0) errs.amount = 'Amount is required';
    if (Object.keys(errs).length) {
      setAddErrors(errs);
      return;
    }
    setAddErrors({});

    setSubmitting(true);
    try {
      const res = await api.post('/api/invoices/pending', {
        entityType: newBalance.entityType,
        entityName: newBalance.entityName.trim(),
        phone: newBalance.phone.trim() || null,
        amount: amountNum,
        dueDate: newBalance.dueDate.trim() || format(new Date(), 'yyyy-MM-dd'),
        notes: newBalance.notes.trim() || null,
      }, {
        label: `Pending balance ₹${amountNum} – ${newBalance.entityName.trim()}`,
        entityType: 'pending_balance',
      });

      if (res.ok) {
        showToast(res.queued ? 'Saved offline, will sync' : 'Pending balance added', 'success');
        closeAddModal();
        fetchBalances();
      } else {
        showToast(api.extractErrorMessage(res.data, 'Failed to add pending balance'), 'error');
      }
    } catch (_) {
      showToast('Network error while adding pending balance', 'error');
    } finally {
      setSubmitting(false);
    }
  };

  const handleRecordPayment = async () => {
    if (!payTarget) return;
    const check = checkDuePayment({
      due: payDue,
      amountText: paymentData.amount,
      discountText: paymentData.discount,
    });
    if (check.error) {
      showToast(check.error, 'error');
      return;
    }
    const amountNum = check.amount;
    const discountNum = check.discount;

    setSubmitting(true);
    try {
      const res = await api.post(`/api/invoices/pending/${payTarget.id}/pay`, {
        amount: amountNum,
        paymentMode: paymentData.paymentMode.toLowerCase(),
        notes: paymentData.notes.trim() || undefined,
        ...(discountNum > 0 ? { discount: discountNum } : {}),
      }, {
        label: `Payment ₹${amountNum}${discountNum > 0 ? ` + discount ₹${discountNum}` : ''} – ${
          payTarget.entityName || 'balance'
        }`,
        entityType: 'invoice_payment',
      });

      if (res.ok) {
        showToast(res.queued ? 'Saved offline, will sync' : 'Payment recorded', 'success');
        closePayModal();
        fetchBalances();
      } else {
        showToast(api.extractErrorMessage(res.data, 'Failed to record payment'), 'error');
      }
    } catch (_) {
      showToast('Network error while recording payment', 'error');
    } finally {
      setSubmitting(false);
    }
  };

  const handleWhatsAppReminder = async (balance) => {
    if (remindingId) return;
    setRemindingId(balance.id);
    try {
      const result = await sendPaymentReminder(balance.id, { gymId });
      if (result.imageAdded === false) {
        showToast(
          'The reminder image was not added. Only the text is in WhatsApp. Press Send there.',
          'warning',
          8000
        );
      }
    } catch (err) {
      showToast(err?.message || 'Failed to send the reminder', 'error');
    } finally {
      setRemindingId(null);
    }
  };

  const getStatusBadge = (status) => {
    const s = (status || 'pending').toLowerCase();
    if (s === 'paid') return <Badge label="PAID" type="success" size="sm" />;
    if (s === 'partial') return <Badge label="PARTIAL" type="info" size="sm" />;
    return <Badge label="PENDING" type="warning" size="sm" />;
  };

  if (forbidden) {
    return null;
  }

  const todayStr = format(new Date(), 'yyyy-MM-dd');

  return (
    <View style={styles.container}>
      {/* Header Row */}
      <View style={styles.headerRow}>
        <View style={{ flex: 1 }}>
          <Text style={[styles.title, { color: theme.colors.text }]}>Pending Balances</Text>
          <Text style={[styles.subtitle, { color: theme.colors.textDim }]}>
            Track and collect outstanding dues
          </Text>
        </View>
        <Button
          testID="pending-add-btn"
          title="Add Pending"
          size="sm"
          icon={<Ionicons name="add" size={16} color="#fff" />}
          onPress={() => setShowAddModal(true)}
        />
      </View>

      {/* Summary Cards */}
      <View style={styles.summaryRow}>
        <View
          style={[
            styles.summaryCard,
            { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
          ]}
        >
          <Text style={[styles.summaryLabel, { color: theme.colors.textDim }]}>Total Pending</Text>
          <Text style={[styles.summaryValue, { color: colors.danger }]}>
            ₹{(Number(summary.totalPending) || 0).toLocaleString('en-IN')}
          </Text>
        </View>
        <View
          style={[
            styles.summaryCard,
            { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
          ]}
        >
          <Text style={[styles.summaryLabel, { color: theme.colors.textDim }]}>Count</Text>
          <Text style={[styles.summaryValue, { color: theme.colors.text }]}>
            {summary.totalCount || 0}
          </Text>
        </View>
        <View
          style={[
            styles.summaryCard,
            { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
          ]}
        >
          <Text style={[styles.summaryLabel, { color: theme.colors.textDim }]}>Overdue</Text>
          <Text style={[styles.summaryValue, { color: colors.warning }]}>
            {summary.overdueCount || 0}
          </Text>
        </View>
      </View>

      {showingCache && (
        <Text
          testID="pending-cached-note"
          style={{ color: theme.colors.textDim, fontSize: 12, marginBottom: 8 }}
        >
          Offline - showing saved list
        </Text>
      )}

      {/* Filter Pills */}
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.filterScroll}>
        {['all', 'pending', 'partial', 'overdue'].map((f) => {
          const active = filter === f;
          return (
            <TouchableOpacity
              key={f}
              onPress={() => setFilter(f)}
              style={[
                styles.filterPill,
                {
                  backgroundColor: active ? colors.primary : theme.colors.card,
                  borderColor: active ? colors.primary : theme.colors.border,
                },
              ]}
            >
              <Text
                style={[
                  styles.filterText,
                  { color: active ? '#fff' : theme.colors.textMuted, fontWeight: active ? '700' : '500' },
                ]}
              >
                {f.charAt(0).toUpperCase() + f.slice(1)}
              </Text>
            </TouchableOpacity>
          );
        })}
      </ScrollView>

      {/* List */}
      {loading ? (
        <View style={styles.loadingWrap}>
          <ActivityIndicator size="large" color={colors.primary} />
        </View>
      ) : balances.length === 0 && queuedBalances.length === 0 ? (
        <View
          style={[
            styles.emptyCard,
            { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
          ]}
        >
          <Ionicons name="checkmark-circle-outline" size={40} color={colors.success} />
          <Text style={[styles.emptyText, { color: theme.colors.text }]}>No pending balances found</Text>
        </View>
      ) : (
        <View style={styles.listWrap}>
          {queuedBalances.map((q) => {
            const body = q.parsedBody || {};
            return (
              <View
                key={`outbox-${q.id}`}
                testID="pending-sync-row"
                style={[
                  styles.balanceCard,
                  { backgroundColor: theme.colors.card, borderColor: 'rgba(245, 158, 11, 0.4)' },
                ]}
              >
                <View style={styles.cardTop}>
                  <View style={{ flex: 1, marginRight: 8 }}>
                    <View style={styles.nameRow}>
                      <Text style={[styles.entityName, { color: theme.colors.text }]} numberOfLines={1}>
                        {body.entityName || 'Pending balance'}
                      </Text>
                      {getQueuedBadge(q.status)}
                    </View>
                    <Text style={[styles.metaText, { color: theme.colors.textDim }]}>
                      {(body.entityType || 'member').toUpperCase()}
                      {body.phone ? ` • ${body.phone}` : ''}
                      {body.dueDate ? ` • Due: ${body.dueDate}` : ''}
                    </Text>
                    <Text style={[styles.notesText, { color: theme.colors.textMuted }]}>
                      Invoice no: Pending sync
                    </Text>
                  </View>
                  <View style={{ alignItems: 'flex-end' }}>
                    <Text style={[styles.amountText, { color: colors.danger }]}>
                      ₹{(Number(body.amount) || 0).toLocaleString('en-IN')}
                    </Text>
                  </View>
                </View>
                <Text style={[styles.notesText, { color: theme.colors.textMuted }]}>
                  Sync first to record payment
                </Text>
              </View>
            );
          })}
          {balances.map((item) => {
            const remaining = Math.max(0, (Number(item.amount) || 0) - (Number(item.paidAmount) || 0));
            const queuedAmt = queuedPayments[item.id] || 0;
            const payable = Math.max(0, remaining - queuedAmt);
            const isOverdue = item.dueDate && item.dueDate < todayStr;
            return (
              <View
                key={item.id || item._id}
                style={[
                  styles.balanceCard,
                  {
                    backgroundColor: theme.colors.card,
                    borderColor: isOverdue ? colors.danger : theme.colors.cardBorder,
                  },
                ]}
              >
                <View style={styles.cardTop}>
                  <View style={{ flex: 1, marginRight: 8 }}>
                    <View style={styles.nameRow}>
                      <Text style={[styles.entityName, { color: theme.colors.text }]} numberOfLines={1}>
                        {item.entityName}
                      </Text>
                      {getStatusBadge(item.status)}
                    </View>
                    <Text style={[styles.metaText, { color: theme.colors.textDim }]}>
                      {(item.entityType || 'member').toUpperCase()}
                      {item.phone ? ` • ${item.phone}` : ''}
                      {item.dueDate ? ` • Due: ${item.dueDate}` : ''}
                    </Text>
                    {item.notes ? (
                      <Text style={[styles.notesText, { color: theme.colors.textMuted }]} numberOfLines={2}>
                        {item.notes}
                      </Text>
                    ) : null}
                  </View>

                  <View style={{ alignItems: 'flex-end' }}>
                    <Text style={[styles.amountText, { color: colors.danger }]}>
                      ₹{remaining.toLocaleString('en-IN')}
                    </Text>
                    {queuedAmt > 0 ? (
                      <Text
                        testID="payment-pending-note"
                        style={[styles.paidText, { color: colors.warning }]}
                      >
                        (₹{roundMoney(queuedAmt - (queuedDiscounts[item.id] || 0)).toLocaleString('en-IN')} payment
                        {queuedDiscounts[item.id] > 0
                          ? ` and ₹${queuedDiscounts[item.id].toLocaleString('en-IN')} discount`
                          : ''}{' '}
                        pending sync)
                      </Text>
                    ) : null}
                    {item.paidAmount > 0 ? (
                      <Text style={[styles.paidText, { color: colors.success }]}>
                        Paid: ₹{Number(item.paidAmount).toLocaleString('en-IN')}
                      </Text>
                    ) : null}
                  </View>
                </View>

                <View style={styles.actionRow}>
                  <TouchableOpacity
                    testID={`pending-remind-${item.id}`}
                    disabled={Boolean(remindingId)}
                    onPress={() => handleWhatsAppReminder(item)}
                    style={[styles.iconActionBtn, { backgroundColor: `${colors.success}18` }]}
                  >
                    <Ionicons name="logo-whatsapp" size={16} color={colors.success} />
                    <Text style={[styles.iconActionText, { color: colors.success }]}>
                      {remindingId === item.id ? 'Preparing...' : 'Remind'}
                    </Text>
                  </TouchableOpacity>
                  {payable > 0 ? (
                  <TouchableOpacity
                    testID="pending-record-payment-btn"
                    onPress={() => {
                      const initialAmt = String(payable);
                      setInitialPayAmount(initialAmt);
                      setPaymentData({
                        amount: initialAmt,
                        discount: '',
                        paymentMode: 'CASH',
                        notes: '',
                      });
                      setPayTarget(item);
                    }}
                    style={[styles.iconActionBtn, { backgroundColor: `${colors.primary}18` }]}
                  >
                    <Ionicons name="cash-outline" size={16} color={colors.primary} />
                    <Text style={[styles.iconActionText, { color: colors.primary }]}>Record Payment</Text>
                  </TouchableOpacity>
                  ) : null}
                </View>
              </View>
            );
          })}
        </View>
      )}

      {/* Add Pending Modal */}
      <Modal
        visible={showAddModal}
        onClose={closeAddModal}
        isDirty={isAddDirty}
        title="Add Pending Balance"
        subtitle="Create an outstanding balance entry"
      >
        <View style={styles.modalForm}>
          <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>Type</Text>
          <View style={styles.pillRow}>
            {[
              { value: 'member', label: 'Member' },
              { value: 'protein', label: 'Protein Sale' },
            ].map((opt) => {
              const sel = newBalance.entityType === opt.value;
              return (
                <TouchableOpacity
                  key={opt.value}
                  onPress={() => setNewBalance((p) => ({ ...p, entityType: opt.value }))}
                  style={[
                    styles.modePill,
                    {
                      backgroundColor: sel ? colors.primary : theme.colors.surfaceElevated,
                      borderColor: sel ? colors.primary : theme.colors.border,
                    },
                  ]}
                >
                  <Text style={{ color: sel ? '#fff' : theme.colors.text, fontWeight: '600', fontSize: 13 }}>
                    {opt.label}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>

          <Input
            testID="pending-name-input"
            label="Name"
            placeholder="Customer or member name"
            value={newBalance.entityName}
            onChangeText={(t) => {
              setNewBalance((p) => ({ ...p, entityName: t }));
              clearAddError('entityName');
            }}
            error={addErrors.entityName}
            errorTestID="error-name"
            required
          />
          <Input
            testID="pending-phone-input"
            label="Phone"
            placeholder="10-digit mobile"
            keyboardType="phone-pad"
            value={newBalance.phone}
            onChangeText={(t) => setNewBalance((p) => ({ ...p, phone: t }))}
          />
          <Input
            testID="pending-amount-input"
            label="Amount (₹)"
            placeholder="e.g. 1500"
            keyboardType="numeric"
            value={newBalance.amount}
            onChangeText={(t) => {
              setNewBalance((p) => ({ ...p, amount: t }));
              clearAddError('amount');
            }}
            error={addErrors.amount}
            errorTestID="error-amount"
            required
          />
          <Input
            testID="pending-due-date-input"
            label="Due Date (YYYY-MM-DD)"
            placeholder="YYYY-MM-DD"
            value={newBalance.dueDate}
            onChangeText={(t) => setNewBalance((p) => ({ ...p, dueDate: t }))}
          />
          <Input
            testID="pending-notes-input"
            label="Notes"
            placeholder="Optional notes"
            value={newBalance.notes}
            onChangeText={(t) => setNewBalance((p) => ({ ...p, notes: t }))}
            multiline
            numberOfLines={2}
          />
          <Button
            testID="pending-add-submit-btn"
            title="Add Pending Balance"
            loading={submitting}
            onPress={handleAddBalance}
            style={{ marginTop: 8 }}
          />
        </View>
      </Modal>

      {/* Record Payment Modal */}
      <Modal
        visible={!!payTarget}
        onClose={closePayModal}
        isDirty={isPayDirty}
        title="Record Payment"
        subtitle={payTarget?.entityName || ''}
      >
        {payTarget && (
          <View style={styles.modalForm}>
            <View style={[styles.outstandingBox, { backgroundColor: theme.colors.surfaceElevated }]}>
              <Text style={[styles.outstandingLabel, { color: theme.colors.textDim }]}>
                Outstanding Balance
              </Text>
              <Text style={[styles.outstandingValue, { color: colors.danger }]}>
                ₹{((Number(payTarget.amount) || 0) - (Number(payTarget.paidAmount) || 0)).toLocaleString('en-IN')}
              </Text>
            </View>

            <Input
              testID="pending-pay-amount-input"
              label="Payment Amount (₹)"
              keyboardType="numeric"
              value={paymentData.amount}
              onChangeText={(t) => setPaymentData((p) => ({ ...p, amount: t }))}
              required
            />

            <Input
              testID="pay-discount-input"
              label="Discount (₹)"
              keyboardType="numeric"
              placeholder="0"
              value={paymentData.discount}
              onChangeText={(t) => setPaymentData((p) => ({ ...p, discount: t }))}
            />
            <MoneySummary
              testID="pay-money-summary"
              rows={duePaymentRows(
                checkDuePayment({
                  due: payDue,
                  amountText: paymentData.amount,
                  discountText: paymentData.discount,
                })
              )}
            />

            <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>Payment Mode</Text>
            <View style={styles.pillRow}>
              {PAYMENT_MODES.map((m) => {
                const sel = paymentData.paymentMode === m;
                return (
                  <TouchableOpacity
                    key={m}
                    testID={`pending-pay-mode-${m.toLowerCase()}`}
                    onPress={() => setPaymentData((p) => ({ ...p, paymentMode: m }))}
                    style={[
                      styles.modePill,
                      {
                        backgroundColor: sel ? colors.primary : theme.colors.surfaceElevated,
                        borderColor: sel ? colors.primary : theme.colors.border,
                      },
                    ]}
                  >
                    <Text style={{ color: sel ? '#fff' : theme.colors.text, fontWeight: '600', fontSize: 12 }}>
                      {m}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            <Input
              testID="pending-pay-notes-input"
              label="Notes"
              placeholder="Optional payment note"
              value={paymentData.notes}
              onChangeText={(t) => setPaymentData((p) => ({ ...p, notes: t }))}
            />

            <Button
              testID="pending-pay-submit-btn"
              title="Confirm Payment"
              loading={submitting}
              onPress={handleRecordPayment}
              style={{ marginTop: 8 }}
            />
          </View>
        )}
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 14,
  },
  title: {
    fontSize: 18,
    fontWeight: '700',
  },
  subtitle: {
    fontSize: 12,
    marginTop: 2,
  },
  summaryRow: {
    flexDirection: 'row',
    gap: 8,
    marginBottom: 14,
  },
  summaryCard: {
    flex: 1,
    borderRadius: 12,
    borderWidth: 1,
    padding: 12,
  },
  summaryLabel: {
    fontSize: 10,
    fontWeight: '700',
    textTransform: 'uppercase',
  },
  summaryValue: {
    fontSize: 17,
    fontWeight: '800',
    marginTop: 4,
  },
  filterScroll: {
    flexDirection: 'row',
    marginBottom: 14,
  },
  filterPill: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 20,
    borderWidth: 1,
    marginRight: 8,
  },
  filterText: {
    fontSize: 12,
  },
  loadingWrap: {
    paddingVertical: 40,
    alignItems: 'center',
  },
  emptyCard: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 32,
    alignItems: 'center',
  },
  emptyText: {
    fontSize: 14,
    fontWeight: '600',
    marginTop: 10,
  },
  listWrap: {
    gap: 10,
  },
  balanceCard: {
    borderRadius: 14,
    borderWidth: 1,
    padding: 14,
  },
  cardTop: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
  },
  nameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexWrap: 'wrap',
  },
  entityName: {
    fontSize: 15,
    fontWeight: '700',
  },
  metaText: {
    fontSize: 12,
    marginTop: 4,
  },
  notesText: {
    fontSize: 12,
    marginTop: 4,
  },
  amountText: {
    fontSize: 18,
    fontWeight: '800',
  },
  paidText: {
    fontSize: 11,
    fontWeight: '600',
    marginTop: 2,
  },
  actionRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 8,
    marginTop: 12,
  },
  iconActionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 8,
    gap: 5,
  },
  iconActionText: {
    fontSize: 12,
    fontWeight: '700',
  },
  fieldLabel: {
    fontSize: 13,
    fontWeight: '600',
    marginBottom: 6,
  },
  pillRow: {
    flexDirection: 'row',
    gap: 8,
    marginBottom: 16,
  },
  modePill: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1,
  },
  outstandingBox: {
    padding: 12,
    borderRadius: 10,
    marginBottom: 14,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  outstandingLabel: {
    fontSize: 13,
    fontWeight: '600',
  },
  outstandingValue: {
    fontSize: 18,
    fontWeight: '800',
  },
  modalForm: {
    paddingBottom: 24,
  },
});
