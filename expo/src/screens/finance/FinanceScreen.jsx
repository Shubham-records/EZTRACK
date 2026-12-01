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
  Platform,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../../context/ThemeContext';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { useSync } from '../../context/SyncContext';
import { api } from '../../services/api';
import { OUTBOX_STATUS, computePendingPayments } from '../../services/outbox';
import Header from '../../components/Header';
import Input from '../../components/Input';
import Button from '../../components/Button';
import Badge from '../../components/Badge';
import Modal, { confirmCloseModal } from '../../components/Modal';
import MobileDrawer from '../../components/MobileDrawer';
import AccessDenied from '../../components/AccessDenied';
import { colors } from '../../theme/colors';

const EXPENSE_CATEGORIES = [
  'Rent',
  'Utilities',
  'Maintenance',
  'Salary',
  'Equipment',
  'Other',
];

const PAYMENT_MODES = ['CASH', 'UPI', 'CARD', 'BANK'];

const getTodayDateString = () => {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

const formatDate = (dateString) => {
  if (!dateString) return '—';
  try {
    const d = new Date(dateString);
    if (isNaN(d.getTime())) return String(dateString).slice(0, 10);
    return d.toLocaleDateString('en-IN', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });
  } catch {
    return String(dateString).slice(0, 10);
  }
};

const formatCurrency = (amount) => {
  const num = Number(amount) || 0;
  return `₹${num.toLocaleString('en-IN')}`;
};

export default function FinanceScreen({ navigation, route }) {
  const { theme } = useTheme();
  const { currentUser, userRole } = useAuth();
  const { showToast } = useToast();
  const { items: outboxItems, lastSyncedAt, isOnline } = useSync();

  const isStaff = userRole === 'STAFF';
  const hasBranchAccess =
    !isStaff || (Array.isArray(currentUser?.branches) && currentUser.branches.length > 0);
  const canViewInvoices = Boolean(userRole) && !isStaff;
  const canViewExpenses = Boolean(userRole) && (!isStaff || hasBranchAccess);
  const canCreateExpense = Boolean(userRole) && !isStaff;

  const [activeTab, setActiveTab] = useState(isStaff ? 'expenses' : 'invoices'); // 'invoices' | 'expenses'
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  // -------------------------------------------------------------
  // INVOICES STATE
  // -------------------------------------------------------------
  const [invoices, setInvoices] = useState([]);
  const [loadingInvoices, setLoadingInvoices] = useState(canViewInvoices);
  const [invoicesForbidden, setInvoicesForbidden] = useState(!canViewInvoices);
  const [invoiceSearch, setInvoiceSearch] = useState('');
  const [invoiceFilter, setInvoiceFilter] = useState('ALL'); // 'ALL' | 'PAID' | 'PARTIAL' | 'UNPAID'
  const [selectedInvoice, setSelectedInvoice] = useState(null);

  // Payment form state inside Invoice detail modal
  const [initialPayAmount, setInitialPayAmount] = useState('');
  const [payAmount, setPayAmount] = useState('');
  const [payMode, setPayMode] = useState('CASH');
  const [payNotes, setPayNotes] = useState('');
  const [isSubmittingPayment, setIsSubmittingPayment] = useState(false);

  // -------------------------------------------------------------
  // EXPENSES STATE
  // -------------------------------------------------------------
  const [expenses, setExpenses] = useState([]);
  const [loadingExpenses, setLoadingExpenses] = useState(canViewExpenses);
  const [expensesLoaded, setExpensesLoaded] = useState(false);
  const [expensesForbidden, setExpensesForbidden] = useState(!canViewExpenses);
  const [expenseSearch, setExpenseSearch] = useState('');
  const [expenseCategoryFilter, setExpenseCategoryFilter] = useState('ALL');
  const [isAddExpenseModalOpen, setIsAddExpenseModalOpen] = useState(false);

  // Add Expense form state
  const [expenseForm, setExpenseForm] = useState({
    category: 'Rent',
    amount: '',
    paymentMode: 'CASH',
    description: '',
    date: getTodayDateString(),
    notes: '',
  });
  const [isSubmittingExpense, setIsSubmittingExpense] = useState(false);
  const [expenseErrors, setExpenseErrors] = useState({});
  const EMPTY_EXPENSE = {
    category: 'Rent',
    amount: '',
    paymentMode: 'CASH',
    description: '',
    date: getTodayDateString(),
    notes: '',
  };
  const isExpenseDirty =
    !!(expenseForm.amount || expenseForm.description.trim() || expenseForm.notes) ||
    expenseForm.category !== 'Rent' ||
    expenseForm.paymentMode !== 'CASH';
  const setExpenseField = (field, value) => {
    setExpenseForm((prev) => ({ ...prev, [field]: value }));
    setExpenseErrors((e) => (e[field] ? { ...e, [field]: undefined } : e));
  };
  const closeExpenseModal = () => {
    setIsAddExpenseModalOpen(false);
    setExpenseForm({ ...EMPTY_EXPENSE, date: getTodayDateString() });
    setExpenseErrors({});
  };

  // -------------------------------------------------------------
  // DATA FETCHING
  // -------------------------------------------------------------
  const fetchInvoices = useCallback(async () => {
    if (!canViewInvoices) {
      setInvoicesForbidden(true);
      setInvoices([]);
      setLoadingInvoices(false);
      return;
    }
    try {
      setLoadingInvoices(true);
      const res = await api.get('/api/invoices/?page=1&page_size=100');
      if (res.status === 403) {
        setInvoicesForbidden(true);
        setInvoices([]);
        return;
      }
      if (res.ok && res.data) {
        setInvoicesForbidden(false);
        const list = Array.isArray(res.data) ? res.data : res.data.data || [];
        setInvoices(list);
      } else if (res.status !== 0) {
        setInvoices([]);
      }
    } catch {
      showToast('Failed to load invoices', 'error');
    } finally {
      setLoadingInvoices(false);
    }
  }, [showToast, canViewInvoices]);

  const fetchExpenses = useCallback(async () => {
    if (!canViewExpenses) {
      setExpensesForbidden(true);
      setExpenses([]);
      setLoadingExpenses(false);
      return;
    }
    try {
      setLoadingExpenses(true);
      const res = await api.get('/api/expenses?page=1&page_size=100');
      if (res.status === 403) {
        setExpensesForbidden(true);
        setExpenses([]);
        return;
      }
      if (res.ok && res.data) {
        setExpensesForbidden(false);
        setExpensesLoaded(true);
        const list = Array.isArray(res.data) ? res.data : res.data.data || [];
        setExpenses(list);
      } else if (res.status !== 0) {
        setExpenses([]);
      }
    } catch {
      showToast('Failed to load expenses', 'error');
    } finally {
      setLoadingExpenses(false);
    }
  }, [showToast, canViewExpenses]);

  const loadData = useCallback(async () => {
    await Promise.all([fetchInvoices(), fetchExpenses()]);
  }, [fetchInvoices, fetchExpenses]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  useEffect(() => {
    if (lastSyncedAt && isOnline) {
      loadData();
    }
  }, [lastSyncedAt, isOnline, loadData]);

  useEffect(() => {
    if ((!canViewInvoices || invoicesForbidden) && activeTab === 'invoices' && canViewExpenses && !expensesForbidden) {
      setActiveTab('expenses');
    } else if ((!canViewExpenses || expensesForbidden) && activeTab === 'expenses' && canViewInvoices && !invoicesForbidden) {
      setActiveTab('invoices');
    }
  }, [activeTab, canViewInvoices, canViewExpenses, invoicesForbidden, expensesForbidden]);

  useEffect(() => {
    const requestedTab = route?.params?.tab;
    const requestedAction = route?.params?.action;
    if (!requestedTab && !requestedAction) return;

    if (requestedTab === 'invoices' && canViewInvoices) {
      setActiveTab('invoices');
    } else if (requestedTab === 'expenses' && canViewExpenses) {
      setActiveTab('expenses');
    }

    if (requestedAction === 'add_expense') {
      if (!canCreateExpense || !canViewExpenses || expensesForbidden) {
        navigation?.setParams?.({ tab: undefined, action: undefined });
        return;
      }
      setActiveTab('expenses');
      if (!userRole || !expensesLoaded) return;
      setIsAddExpenseModalOpen(true);
    }

    navigation?.setParams?.({ tab: undefined, action: undefined });
  }, [
    route?.params?.tab,
    route?.params?.action,
    userRole,
    canViewInvoices,
    canViewExpenses,
    canCreateExpense,
    expensesLoaded,
    expensesForbidden,
    navigation,
  ]);

  const onRefresh = async () => {
    setRefreshing(true);
    await loadData();
    setRefreshing(false);
  };

  // -------------------------------------------------------------
  // INVOICE HELPERS & FILTERING
  // -------------------------------------------------------------
  const getInvoiceBalance = (inv) => {
    const total = Number(inv?.total) || 0;
    const paid = Number(inv?.paidAmount) || 0;
    return Math.max(0, total - paid);
  };

  // Payments queued offline against server invoices (not yet synced). Stored numbers stay untouched.
  const queuedPayments = useMemo(() => computePendingPayments(outboxItems), [outboxItems]);
  const getPayableBalance = (inv) =>
    Math.max(0, getInvoiceBalance(inv) - (queuedPayments[inv?.id] || 0));

  const pendingInvoices = useMemo(() => {
    return (outboxItems || [])
      .filter((item) => item.entity_type === 'supplement_invoice' && item.status !== OUTBOX_STATUS.DONE)
      .map((item) => {
        const body = item.parsedBody || {};
        return {
          id: `outbox-${item.id}`,
          _outboxId: item.id,
          _isPendingSync: true,
          _syncStatus: item.status,
          _syncError: item.last_error,
          customerName: body.customerName || 'Customer',
          customerPhone: body.customerPhone || null,
          total: Number(body.total) || 0,
          paidAmount: Number(body.paidAmount ?? body.total) || 0,
          status: body.status || 'PAID',
          paymentMode: body.paymentMode || 'CASH',
          invoiceDate: item.created_at,
          createdAt: item.created_at,
          items: body.items || [],
        };
      });
  }, [outboxItems]);

  const allInvoices = useMemo(() => {
    return [...pendingInvoices, ...invoices];
  }, [pendingInvoices, invoices]);

  const getInvoiceStatus = (inv) => {
    if (inv?._isPendingSync) {
      if (inv._syncStatus === OUTBOX_STATUS.CONFLICT) {
        return { label: 'Conflict', type: 'danger', key: 'PAID' };
      }
      if (inv._syncStatus === OUTBOX_STATUS.FAILED) {
        return { label: 'Sync failed', type: 'danger', key: 'PAID' };
      }
      if (inv._syncStatus === OUTBOX_STATUS.NEEDS_REVIEW) {
        return { label: 'Needs Review', type: 'warning', key: 'PAID' };
      }
      return { label: 'Pending sync', type: 'warning', key: 'PAID' };
    }
    const rawStatus = (inv?.status || '').toUpperCase();
    const balance = getInvoiceBalance(inv);
    const total = Number(inv?.total) || 0;
    const paid = Number(inv?.paidAmount) || 0;

    if (rawStatus === 'PAID' || (total > 0 && balance === 0)) {
      return { label: 'Paid', type: 'success', key: 'PAID' };
    }
    if (rawStatus === 'PARTIAL' || (paid > 0 && balance > 0)) {
      return { label: 'Partial', type: 'warning', key: 'PARTIAL' };
    }
    return { label: 'Unpaid', type: 'danger', key: 'UNPAID' };
  };

  const filteredInvoices = useMemo(() => {
    return allInvoices.filter((inv) => {
      // Filter by status pill
      const st = getInvoiceStatus(inv);
      if (invoiceFilter !== 'ALL' && st.key !== invoiceFilter) {
        return false;
      }

      // Filter by search query
      if (invoiceSearch.trim()) {
        const query = invoiceSearch.trim().toLowerCase();
        const custName = (inv.customerName || '').toLowerCase();
        const custPhone = (inv.customerPhone || '').toLowerCase();
        const invId = (inv.id || '').toLowerCase();
        const billNumber = (inv.receiptNumber || inv.invoiceNumber || '').toLowerCase();

        const matches =
          custName.includes(query) ||
          custPhone.includes(query) ||
          invId.includes(query) ||
          billNumber.includes(query);

        if (!matches) return false;
      }

      return true;
    });
  }, [allInvoices, invoiceFilter, invoiceSearch]);

  const invoiceCounts = useMemo(() => {
    let paid = 0;
    let partial = 0;
    let unpaid = 0;
    allInvoices.forEach((inv) => {
      const st = getInvoiceStatus(inv);
      if (st.key === 'PAID') paid++;
      else if (st.key === 'PARTIAL') partial++;
      else unpaid++;
    });
    return { all: allInvoices.length, paid, partial, unpaid };
  }, [allInvoices]);

  const isPayDirty =
    !!selectedInvoice &&
    getPayableBalance(selectedInvoice) > 0 &&
    !!(payAmount !== initialPayAmount || payNotes);

  const closeInvoiceModal = () => {
    setSelectedInvoice(null);
    setInitialPayAmount('');
    setPayAmount('');
    setPayMode('CASH');
    setPayNotes('');
  };

  // Open Detail Modal
  const handleOpenInvoiceDetail = (invoice) => {
    setSelectedInvoice(invoice);
    const balance = getPayableBalance(invoice);
    const initialAmt = balance > 0 ? String(balance) : '';
    setInitialPayAmount(initialAmt);
    setPayAmount(initialAmt);
    setPayMode(invoice.paymentMode || 'CASH');
    setPayNotes('');
  };

  // Collect Payment action
  const handleCollectPayment = async () => {
    if (!selectedInvoice) return;
    const amountNum = parseFloat(payAmount);

    if (isNaN(amountNum) || amountNum <= 0) {
      showToast('Please enter a valid positive payment amount', 'error');
      return;
    }

    setIsSubmittingPayment(true);
    try {
      const res = await api.post(`/api/invoices/${selectedInvoice.id}/pay`, {
        amount: amountNum,
        paymentMode: payMode.toUpperCase(),
        notes: payNotes.trim() || undefined,
      }, {
        label: `Payment ₹${amountNum} – ${selectedInvoice.customerName || 'invoice'}`,
        entityType: 'invoice_payment',
      });

      if (res.ok) {
        showToast(res.queued ? 'Saved offline, will sync' : 'Payment recorded successfully!', 'success');
        closeInvoiceModal();
        await fetchInvoices();
      } else {
        showToast(res.error || 'Failed to record payment', 'error');
      }
    } catch {
      showToast('Network error while processing payment', 'error');
    } finally {
      setIsSubmittingPayment(false);
    }
  };

  // -------------------------------------------------------------
  // EXPENSE HELPERS & METRICS
  // -------------------------------------------------------------
  const expenseMetrics = useMemo(() => {
    const todayStr = getTodayDateString();
    const currentMonthPrefix = todayStr.slice(0, 7); // 'YYYY-MM'

    let totalMonth = 0;
    let todayTotal = 0;
    let countMonth = 0;

    expenses.forEach((item) => {
      const amt = Number(item.amount) || 0;
      const dateStr = item.date ? String(item.date).slice(0, 10) : '';

      if (dateStr === todayStr) {
        todayTotal += amt;
      }
      if (dateStr.startsWith(currentMonthPrefix)) {
        totalMonth += amt;
        countMonth++;
      }
    });

    return { totalMonth, todayTotal, countMonth };
  }, [expenses]);

  const pendingExpenses = useMemo(() => {
    return (outboxItems || [])
      .filter((item) => item.entity_type === 'expense' && item.status !== OUTBOX_STATUS.DONE)
      .map((item) => {
        const body = item.parsedBody || {};
        return {
          id: `outbox-${item.id}`,
          _outboxId: item.id,
          _isPendingSync: true,
          _syncStatus: item.status,
          _syncError: item.last_error,
          category: body.category || 'Expense',
          amount: Number(body.amount) || 0,
          paymentMode: body.paymentMode || 'CASH',
          description: body.description || '',
          date: body.date || item.created_at,
          notes: body.notes || null,
        };
      });
  }, [outboxItems]);

  const allExpenses = useMemo(() => {
    return [...pendingExpenses, ...expenses];
  }, [pendingExpenses, expenses]);

  const filteredExpenses = useMemo(() => {
    return allExpenses.filter((exp) => {
      // Category filter
      if (
        expenseCategoryFilter !== 'ALL' &&
        (exp.category || '').toLowerCase() !== expenseCategoryFilter.toLowerCase()
      ) {
        return false;
      }

      // Search filter
      if (expenseSearch.trim()) {
        const query = expenseSearch.trim().toLowerCase();
        const desc = (exp.description || '').toLowerCase();
        const cat = (exp.category || '').toLowerCase();
        const notes = (exp.notes || '').toLowerCase();
        if (!desc.includes(query) && !cat.includes(query) && !notes.includes(query)) {
          return false;
        }
      }

      return true;
    });
  }, [allExpenses, expenseCategoryFilter, expenseSearch]);

  const handleCreateExpense = async () => {
    const amountNum = parseFloat(expenseForm.amount);
    if (!expenseForm.category) {
      showToast('Please select a category', 'error');
      return;
    }
    const errs = {};
    if (isNaN(amountNum) || amountNum <= 0) errs.amount = 'Amount is required';
    if (!expenseForm.description.trim()) errs.description = 'Description is required';
    if (Object.keys(errs).length) {
      setExpenseErrors(errs);
      return;
    }
    setExpenseErrors({});

    setIsSubmittingExpense(true);
    try {
      const payload = {
        category: expenseForm.category,
        amount: amountNum,
        paymentMode: expenseForm.paymentMode.toUpperCase(),
        description: expenseForm.description.trim(),
        date: expenseForm.date || getTodayDateString(),
        notes: expenseForm.notes.trim() || undefined,
      };

      const res = await api.post('/api/expenses', payload);
      if (res.ok) {
        showToast(
          res.queued ? 'Saved offline, will sync' : 'Expense added successfully',
          'success'
        );
        closeExpenseModal();
        if (!res.queued) {
          await fetchExpenses();
        }
      } else {
        showToast(res.error || 'Failed to add expense', 'error');
      }
    } catch {
      showToast('Network error while adding expense', 'error');
    } finally {
      setIsSubmittingExpense(false);
    }
  };

  // -------------------------------------------------------------
  // RENDER ITEMS
  // -------------------------------------------------------------
  const renderInvoiceItem = ({ item }) => {
    const statusInfo = getInvoiceStatus(item);
    const balance = getInvoiceBalance(item);
    const total = Number(item.total) || 0;
    const paid = Number(item.paidAmount) || 0;
    const shortId = (item.id || '').slice(0, 8).toUpperCase();
    const displayNum = item._isPendingSync
      ? 'Pending sync'
      : item.receiptNumber
      ? `#${item.receiptNumber}`
      : `#INV-${shortId}`;

    return (
      <TouchableOpacity
        activeOpacity={0.8}
        onPress={() =>
          item._isPendingSync
            ? navigation?.navigate?.('SyncStatus')
            : handleOpenInvoiceDetail(item)
        }
        style={[
          styles.card,
          {
            backgroundColor: theme.colors.card,
            borderColor: item._isPendingSync
              ? 'rgba(245, 158, 11, 0.4)'
              : theme.colors.cardBorder,
          },
        ]}
      >
        <View style={styles.cardHeader}>
          <View style={styles.cardHeaderLeft}>
            <View style={styles.iconCircle}>
              <Ionicons name="receipt-outline" size={18} color={colors.primary} />
            </View>
            <View>
              <Text style={[styles.invoiceNumber, { color: theme.colors.text }]}>
                {displayNum}
              </Text>
              <Text style={[styles.invoiceDate, { color: theme.colors.textMuted }]}>
                {formatDate(item.invoiceDate || item.createdAt)}
              </Text>
            </View>
          </View>
          <Badge label={statusInfo.label} type={statusInfo.type} size="sm" />
        </View>

        <View style={styles.customerRow}>
          <Ionicons name="person-outline" size={14} color={theme.colors.textDim} style={{ marginRight: 6 }} />
          <Text style={[styles.customerName, { color: theme.colors.text }]} numberOfLines={1}>
            {item.customerName || 'Walk-in Customer'}
          </Text>
          {item.customerPhone ? (
            <Text style={[styles.customerPhone, { color: theme.colors.textDim }]}>
              • {item.customerPhone}
            </Text>
          ) : null}
        </View>

        <View style={[styles.financialRow, { backgroundColor: theme.colors.surfaceElevated }]}>
          <View style={styles.finCol}>
            <Text style={[styles.finLabel, { color: theme.colors.textMuted }]}>Total</Text>
            <Text style={[styles.finValue, { color: theme.colors.text }]}>
              {formatCurrency(total)}
            </Text>
          </View>

          <View style={styles.finDivider} />

          <View style={styles.finCol}>
            <Text style={[styles.finLabel, { color: theme.colors.textMuted }]}>Paid</Text>
            <Text style={[styles.finValue, { color: colors.success }]}>
              {formatCurrency(paid)}
            </Text>
          </View>

          <View style={styles.finDivider} />

          <View style={styles.finCol}>
            <Text style={[styles.finLabel, { color: theme.colors.textMuted }]}>Balance</Text>
            <Text
              style={[
                styles.finValue,
                { color: balance > 0 ? colors.danger : theme.colors.textMuted },
              ]}
            >
              {formatCurrency(balance)}
            </Text>
            {queuedPayments[item.id] > 0 ? (
              <Text
                testID="payment-pending-note"
                style={[styles.finLabel, { color: colors.warning }]}
              >
                ({formatCurrency(queuedPayments[item.id])} payment pending sync)
              </Text>
            ) : null}
          </View>
        </View>

        <View style={styles.cardFooter}>
          <View style={styles.modeTag}>
            <Ionicons name="card-outline" size={12} color={theme.colors.textMuted} style={{ marginRight: 4 }} />
            <Text style={[styles.modeText, { color: theme.colors.textMuted }]}>
              {item.paymentMode || 'CASH'}
            </Text>
          </View>

          <View style={styles.cardActionHint}>
            <Text style={[styles.viewDetailsText, { color: colors.primary }]}>
              {getPayableBalance(item) > 0 ? 'Collect Payment' : 'View Details'}
            </Text>
            <Ionicons name="chevron-forward" size={14} color={colors.primary} />
          </View>
        </View>
      </TouchableOpacity>
    );
  };

  const renderExpenseItem = ({ item }) => {
    const amount = Number(item.amount) || 0;
    const pendingBadgeLabel =
      item._syncStatus === OUTBOX_STATUS.CONFLICT
        ? 'Conflict'
        : item._syncStatus === OUTBOX_STATUS.FAILED
        ? 'Sync failed'
        : item._syncStatus === OUTBOX_STATUS.NEEDS_REVIEW
        ? 'Needs Review'
        : 'Pending sync';
    const pendingBadgeType =
      item._syncStatus === OUTBOX_STATUS.CONFLICT || item._syncStatus === OUTBOX_STATUS.FAILED
        ? 'danger'
        : 'warning';

    return (
      <TouchableOpacity
        activeOpacity={item._isPendingSync ? 0.8 : 1}
        disabled={!item._isPendingSync}
        onPress={() => item._isPendingSync && navigation?.navigate?.('SyncStatus')}
        style={[
          styles.card,
          {
            backgroundColor: theme.colors.card,
            borderColor: item._isPendingSync
              ? 'rgba(245, 158, 11, 0.4)'
              : theme.colors.cardBorder,
          },
        ]}
      >
        <View style={styles.cardHeader}>
          <View style={styles.cardHeaderLeft}>
            <View style={[styles.iconCircle, { backgroundColor: colors.dangerBg }]}>
              <Ionicons name="wallet-outline" size={18} color={colors.danger} />
            </View>
            <View>
              <Text style={[styles.expenseCategory, { color: theme.colors.text }]}>
                {item.category || 'General Expense'}
              </Text>
              <Text style={[styles.expenseDate, { color: theme.colors.textMuted }]}>
                {formatDate(item.date)}
              </Text>
            </View>
          </View>
          <View style={{ alignItems: 'flex-end', gap: 4 }}>
            <Text style={[styles.expenseAmount, { color: colors.danger }]}>
              -{formatCurrency(amount)}
            </Text>
            {item._isPendingSync && (
              <Badge label={pendingBadgeLabel} type={pendingBadgeType} size="sm" />
            )}
          </View>
        </View>

        {item.description ? (
          <Text style={[styles.expenseDesc, { color: theme.colors.text }]} numberOfLines={2}>
            {item.description}
          </Text>
        ) : null}

        <View style={styles.expenseFooter}>
          <View style={[styles.pillBadge, { backgroundColor: theme.colors.surfaceElevated }]}>
            <Text style={[styles.pillBadgeText, { color: theme.colors.textMuted }]}>
              {item.paymentMode || 'CASH'}
            </Text>
          </View>
          {item.notes ? (
            <Text style={[styles.expenseNotes, { color: theme.colors.textDim }]} numberOfLines={1}>
              Note: {item.notes}
            </Text>
          ) : null}
        </View>
      </TouchableOpacity>
    );
  };

  const showInvoicesTab = canViewInvoices && !invoicesForbidden;
  const showExpensesTab = canViewExpenses && !expensesForbidden;
  const financeScreenDenied = !canViewInvoices && !canViewExpenses;

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <Header
        title="Finance"
        onOpenDrawer={() => setIsDrawerOpen(true)}
        rightAction={
          activeTab === 'expenses' && showExpensesTab && canCreateExpense ? (
            <TouchableOpacity
              onPress={() => setIsAddExpenseModalOpen(true)}
              style={styles.headerAddBtn}
              accessibilityLabel="Add Expense"
            >
              <Ionicons name="add" size={20} color={colors.white} />
            </TouchableOpacity>
          ) : null
        }
      />

      {/* Segmented Tab Bar */}
      {!financeScreenDenied && (showInvoicesTab || showExpensesTab) && (
      <View style={[styles.segmentContainer, { backgroundColor: theme.colors.surface, borderBottomColor: theme.colors.border }]}>
        {showInvoicesTab && (
          <TouchableOpacity
            activeOpacity={0.8}
            onPress={() => setActiveTab('invoices')}
            style={[
              styles.segmentBtn,
              activeTab === 'invoices' && [
                styles.segmentBtnActive,
                { backgroundColor: theme.colors.surfaceElevated, borderColor: colors.primary },
              ],
            ]}
          >
            <Ionicons
              name="receipt-outline"
              size={18}
              color={activeTab === 'invoices' ? colors.primary : theme.colors.textMuted}
              style={{ marginRight: 6 }}
            />
            <Text
              style={[
                styles.segmentText,
                { color: activeTab === 'invoices' ? colors.primary : theme.colors.textMuted },
              ]}
            >
              {`Invoices (${allInvoices.length})`}
            </Text>
          </TouchableOpacity>
        )}

        {showExpensesTab && (
          <TouchableOpacity
            activeOpacity={0.8}
            onPress={() => setActiveTab('expenses')}
            style={[
              styles.segmentBtn,
              activeTab === 'expenses' && [
                styles.segmentBtnActive,
                { backgroundColor: theme.colors.surfaceElevated, borderColor: colors.primary },
              ],
            ]}
          >
            <Ionicons
              name="wallet-outline"
              size={18}
              color={activeTab === 'expenses' ? colors.primary : theme.colors.textMuted}
              style={{ marginRight: 6 }}
            />
            <Text
              style={[
                styles.segmentText,
                { color: activeTab === 'expenses' ? colors.primary : theme.colors.textMuted },
              ]}
            >
              {expensesLoaded || pendingExpenses.length > 0 ? `Expenses (${allExpenses.length})` : 'Expenses'}
            </Text>
          </TouchableOpacity>
        )}
      </View>
      )}

      {financeScreenDenied && (
        <AccessDenied detail="Finance is only available to managers, owners, or branch-assigned staff." />
      )}

      {/* ------------------------------------------------------------- */}
      {/* INVOICES TAB CONTENT */}
      {/* ------------------------------------------------------------- */}
      {!financeScreenDenied && activeTab === 'invoices' && showInvoicesTab && (
        <View style={styles.tabContent}>
          {/* Search bar */}
          <View style={styles.searchWrapper}>
            <Input
              value={invoiceSearch}
              onChangeText={setInvoiceSearch}
              placeholder="Search by customer name or receipt #..."
              leftIcon={<Ionicons name="search" size={18} color={theme.colors.textDim} />}
              rightIcon={
                invoiceSearch ? (
                  <TouchableOpacity onPress={() => setInvoiceSearch('')}>
                    <Ionicons name="close-circle" size={18} color={theme.colors.textDim} />
                  </TouchableOpacity>
                ) : null
              }
              containerStyle={{ marginBottom: 8 }}
            />
          </View>

          {/* Filter Pills */}
          <View style={styles.filterPillsRow}>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.filterScroll}>
              {[
                { key: 'ALL', label: `All (${invoiceCounts.all})` },
                { key: 'PAID', label: `Paid (${invoiceCounts.paid})` },
                { key: 'PARTIAL', label: `Partial (${invoiceCounts.partial})` },
                { key: 'UNPAID', label: `Unpaid (${invoiceCounts.unpaid})` },
              ].map((pill) => {
                const isSelected = invoiceFilter === pill.key;
                return (
                  <TouchableOpacity
                    key={pill.key}
                    onPress={() => setInvoiceFilter(pill.key)}
                    style={[
                      styles.filterPill,
                      {
                        backgroundColor: isSelected ? colors.primary : theme.colors.surfaceElevated,
                        borderColor: isSelected ? colors.primary : theme.colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.filterPillText,
                        { color: isSelected ? colors.white : theme.colors.textMuted },
                      ]}
                    >
                      {pill.label}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </ScrollView>
          </View>

          {/* Invoices List */}
          {loadingInvoices && !refreshing ? (
            <View style={styles.centered}>
              <ActivityIndicator size="large" color={colors.primary} />
              <Text style={[styles.loadingText, { color: theme.colors.textMuted }]}>
                Loading invoices...
              </Text>
            </View>
          ) : (
            <FlatList
              data={filteredInvoices}
              keyExtractor={(item) => String(item.id || item._id)}
              renderItem={renderInvoiceItem}
              contentContainerStyle={styles.listPadding}
              refreshControl={
                <RefreshControl
                  refreshing={refreshing}
                  onRefresh={onRefresh}
                  tintColor={colors.primary}
                  colors={[colors.primary]}
                />
              }
              ListEmptyComponent={
                <View style={styles.emptyContainer}>
                  <Ionicons name="document-text-outline" size={54} color={theme.colors.textDim} />
                  <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>
                    No invoices found
                  </Text>
                  <Text style={[styles.emptySub, { color: theme.colors.textMuted }]}>
                    {invoiceSearch || invoiceFilter !== 'ALL'
                      ? 'Try adjusting your search query or status filter'
                      : 'Billing invoices will automatically appear here'}
                  </Text>
                </View>
              }
            />
          )}
        </View>
      )}

      {/* ------------------------------------------------------------- */}
      {/* EXPENSES TAB CONTENT */}
      {/* ------------------------------------------------------------- */}
      {!financeScreenDenied && activeTab === 'expenses' && showExpensesTab && (
        <View style={styles.tabContent}>
          {/* Summary Metric Cards */}
          <View style={styles.metricsRow}>
            <View
              style={[
                styles.metricCard,
                { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
              ]}
            >
              <View style={styles.metricTop}>
                <View style={[styles.metricIconWrap, { backgroundColor: `${colors.danger}18` }]}>
                  <Ionicons name="calendar-outline" size={16} color={colors.danger} />
                </View>
                <Text style={[styles.metricLabel, { color: theme.colors.textMuted }]}>
                  This Month
                </Text>
              </View>
              <Text style={[styles.metricValue, { color: colors.danger }]} numberOfLines={1}>
                {formatCurrency(expenseMetrics.totalMonth)}
              </Text>
              <Text style={[styles.metricSub, { color: theme.colors.textDim }]}>
                {expenseMetrics.countMonth} transactions
              </Text>
            </View>

            <View
              style={[
                styles.metricCard,
                { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
              ]}
            >
              <View style={styles.metricTop}>
                <View style={[styles.metricIconWrap, { backgroundColor: `${colors.warning}18` }]}>
                  <Ionicons name="today-outline" size={16} color={colors.warning} />
                </View>
                <Text style={[styles.metricLabel, { color: theme.colors.textMuted }]}>
                  Today's Spend
                </Text>
              </View>
              <Text style={[styles.metricValue, { color: colors.warning }]} numberOfLines={1}>
                {formatCurrency(expenseMetrics.todayTotal)}
              </Text>
              <Text style={[styles.metricSub, { color: theme.colors.textDim }]}>
                Daily record
              </Text>
            </View>
          </View>

          {/* Search bar & Add Button */}
          <View style={styles.expenseActionRow}>
            <View style={{ flex: 1, marginRight: canCreateExpense ? 10 : 0 }}>
              <Input
                value={expenseSearch}
                onChangeText={setExpenseSearch}
                placeholder="Search expenses..."
                leftIcon={<Ionicons name="search" size={18} color={theme.colors.textDim} />}
                containerStyle={{ marginBottom: 0 }}
              />
            </View>
            {canCreateExpense && (
              <Button
                title="Add Expense"
                icon={<Ionicons name="add" size={18} color={colors.white} style={{ marginRight: 4 }} />}
                onPress={() => setIsAddExpenseModalOpen(true)}
                size="md"
              />
            )}
          </View>

          {/* Category Filter Pills */}
          <View style={styles.filterPillsRow}>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.filterScroll}>
              {['ALL', ...EXPENSE_CATEGORIES].map((cat) => {
                const isSelected = expenseCategoryFilter.toLowerCase() === cat.toLowerCase();
                return (
                  <TouchableOpacity
                    key={cat}
                    onPress={() => setExpenseCategoryFilter(cat)}
                    style={[
                      styles.filterPill,
                      {
                        backgroundColor: isSelected ? colors.primary : theme.colors.surfaceElevated,
                        borderColor: isSelected ? colors.primary : theme.colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.filterPillText,
                        { color: isSelected ? colors.white : theme.colors.textMuted },
                      ]}
                    >
                      {cat}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </ScrollView>
          </View>

          {/* Expenses List */}
          {loadingExpenses && !refreshing ? (
            <View style={styles.centered}>
              <ActivityIndicator size="large" color={colors.primary} />
              <Text style={[styles.loadingText, { color: theme.colors.textMuted }]}>
                Loading expenses...
              </Text>
            </View>
          ) : (
            <FlatList
              data={filteredExpenses}
              keyExtractor={(item) => String(item.id || item._id)}
              renderItem={renderExpenseItem}
              contentContainerStyle={styles.listPadding}
              refreshControl={
                <RefreshControl
                  refreshing={refreshing}
                  onRefresh={onRefresh}
                  tintColor={colors.primary}
                  colors={[colors.primary]}
                />
              }
              ListEmptyComponent={
                <View style={styles.emptyContainer}>
                  <Ionicons name="wallet-outline" size={54} color={theme.colors.textDim} />
                  <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>
                    No expenses recorded
                  </Text>
                  <Text style={[styles.emptySub, { color: theme.colors.textMuted }]}>
                    {canCreateExpense
                      ? 'Tap "+ Add Expense" to log gym rent, utilities, maintenance, or staff salaries.'
                      : 'No expenses have been recorded yet.'}
                  </Text>
                </View>
              }
            />
          )}
        </View>
      )}

      {/* ------------------------------------------------------------- */}
      {/* INVOICE DETAIL & PAYMENT MODAL */}
      {/* ------------------------------------------------------------- */}
      <Modal
        visible={!!selectedInvoice}
        onClose={closeInvoiceModal}
        isDirty={isPayDirty}
        title={
          selectedInvoice?.receiptNumber
            ? `Invoice #${selectedInvoice.receiptNumber}`
            : `Invoice Details`
        }
        subtitle={selectedInvoice?.customerName || 'Walk-in Member'}
      >
        {selectedInvoice && (
          <View style={styles.modalBody}>
            {/* Summary card */}
            <View style={[styles.modalCard, { backgroundColor: theme.colors.surfaceElevated }]}>
              <View style={styles.modalCardRow}>
                <Text style={[styles.modalLabel, { color: theme.colors.textMuted }]}>Date</Text>
                <Text style={[styles.modalValue, { color: theme.colors.text }]}>
                  {formatDate(selectedInvoice.invoiceDate || selectedInvoice.createdAt)}
                </Text>
              </View>

              <View style={styles.modalCardRow}>
                <Text style={[styles.modalLabel, { color: theme.colors.textMuted }]}>Status</Text>
                <Badge
                  label={getInvoiceStatus(selectedInvoice).label}
                  type={getInvoiceStatus(selectedInvoice).type}
                  size="sm"
                />
              </View>

              <View style={styles.modalCardRow}>
                <Text style={[styles.modalLabel, { color: theme.colors.textMuted }]}>Total Amount</Text>
                <Text style={[styles.modalValueBold, { color: theme.colors.text }]}>
                  {formatCurrency(selectedInvoice.total)}
                </Text>
              </View>

              <View style={styles.modalCardRow}>
                <Text style={[styles.modalLabel, { color: theme.colors.textMuted }]}>Paid Amount</Text>
                <Text style={[styles.modalValueBold, { color: colors.success }]}>
                  {formatCurrency(selectedInvoice.paidAmount)}
                </Text>
              </View>

              <View style={[styles.modalCardRow, { borderBottomWidth: 0 }]}>
                <Text style={[styles.modalLabel, { color: theme.colors.textMuted }]}>Pending Balance</Text>
                <Text
                  style={[
                    styles.modalValueBold,
                    {
                      color:
                        getInvoiceBalance(selectedInvoice) > 0
                          ? colors.danger
                          : theme.colors.textMuted,
                    },
                  ]}
                >
                  {formatCurrency(getInvoiceBalance(selectedInvoice))}
                </Text>
              </View>
            </View>

            {/* Line Items Breakdown */}
            <Text style={[styles.sectionHeading, { color: theme.colors.text }]}>
              Item Breakdown
            </Text>
            {selectedInvoice.items && selectedInvoice.items.length > 0 ? (
              <View style={[styles.itemsBox, { borderColor: theme.colors.border }]}>
                {selectedInvoice.items.map((it, idx) => (
                  <View
                    key={idx}
                    style={[
                      styles.lineItemRow,
                      idx < selectedInvoice.items.length - 1 && {
                        borderBottomWidth: 1,
                        borderBottomColor: theme.colors.borderSubtle,
                      },
                    ]}
                  >
                    <View style={{ flex: 1 }}>
                      <Text style={[styles.lineItemDesc, { color: theme.colors.text }]}>
                        {it.description || 'Gym Membership'}
                      </Text>
                      <Text style={[styles.lineItemQty, { color: theme.colors.textMuted }]}>
                        Qty: {it.quantity || 1} × {formatCurrency(it.rate || it.amount)}
                      </Text>
                    </View>
                    <Text style={[styles.lineItemAmount, { color: theme.colors.text }]}>
                      {formatCurrency(it.amount)}
                    </Text>
                  </View>
                ))}
              </View>
            ) : (
              <View style={[styles.itemsBoxEmpty, { borderColor: theme.colors.border }]}>
                <Text style={{ color: theme.colors.textMuted }}>
                  {selectedInvoice.editReason || 'Gym Service / Membership Subscription'}
                </Text>
              </View>
            )}

            {/* Collect Payment Form (if balance > 0) */}
            {getPayableBalance(selectedInvoice) > 0 ? (
              <View style={styles.collectPaymentBox}>
                <View style={styles.collectHeader}>
                  <Ionicons name="card-outline" size={18} color={colors.primary} style={{ marginRight: 6 }} />
                  <Text style={[styles.sectionHeading, { color: theme.colors.text, marginBottom: 0 }]}>
                    Collect Payment / Pay Balance
                  </Text>
                </View>

                <Input
                  label="Payment Amount (₹)"
                  value={payAmount}
                  onChangeText={setPayAmount}
                  placeholder={`Max: ${getPayableBalance(selectedInvoice)}`}
                  keyboardType="numeric"
                  required
                />

                {/* Quick balance prefill chips */}
                <View style={styles.quickChipsRow}>
                  <TouchableOpacity
                    onPress={() => setPayAmount(String(getPayableBalance(selectedInvoice)))}
                    style={[styles.quickChip, { backgroundColor: colors.primaryMuted }]}
                  >
                    <Text style={[styles.quickChipText, { color: colors.primary }]}>
                      Full Balance ({formatCurrency(getPayableBalance(selectedInvoice))})
                    </Text>
                  </TouchableOpacity>
                  {getPayableBalance(selectedInvoice) > 100 && (
                    <TouchableOpacity
                      onPress={() =>
                        setPayAmount(String(Math.round(getPayableBalance(selectedInvoice) / 2)))
                      }
                      style={[styles.quickChip, { backgroundColor: theme.colors.surfaceElevated }]}
                    >
                      <Text style={[styles.quickChipText, { color: theme.colors.textMuted }]}>
                        50% ({formatCurrency(Math.round(getPayableBalance(selectedInvoice) / 2))})
                      </Text>
                    </TouchableOpacity>
                  )}
                </View>

                {/* Payment Mode Selector */}
                <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>Payment Mode</Text>
                <View style={styles.modeRow}>
                  {PAYMENT_MODES.map((mode) => {
                    const isSel = payMode === mode;
                    return (
                      <TouchableOpacity
                        key={mode}
                        onPress={() => setPayMode(mode)}
                        style={[
                          styles.modeBtn,
                          {
                            backgroundColor: isSel ? colors.primary : theme.colors.surfaceElevated,
                            borderColor: isSel ? colors.primary : theme.colors.border,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.modeBtnText,
                            { color: isSel ? colors.white : theme.colors.textMuted },
                          ]}
                        >
                          {mode}
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>

                <Input
                  label="Notes (Optional)"
                  value={payNotes}
                  onChangeText={setPayNotes}
                  placeholder="e.g. Part payment via GPay"
                  containerStyle={{ marginTop: 8 }}
                />

                <Button
                  title="Confirm Payment"
                  onPress={handleCollectPayment}
                  loading={isSubmittingPayment}
                  style={{ marginTop: 12 }}
                />
              </View>
            ) : (
              <View style={[styles.fullyPaidBadge, { backgroundColor: colors.successBg }]}>
                <Ionicons name="checkmark-circle" size={20} color={colors.success} style={{ marginRight: 6 }} />
                <Text style={[styles.fullyPaidText, { color: colors.success }]}>
                  This invoice is fully settled.
                </Text>
              </View>
            )}

            <Button
              title="Close"
              variant="outline"
              onPress={() => confirmCloseModal(isPayDirty, closeInvoiceModal)}
              style={{ marginTop: 12 }}
            />
          </View>
        )}
      </Modal>

      {/* ------------------------------------------------------------- */}
      {/* ADD EXPENSE MODAL */}
      {/* ------------------------------------------------------------- */}
      <Modal
        visible={isAddExpenseModalOpen}
        onClose={closeExpenseModal}
        isDirty={isExpenseDirty}
        title="Add Expense"
        subtitle="Log operational costs and overheads"
      >
        <View style={styles.modalBody}>
          {/* Category Chips */}
          <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>
            Category <Text style={{ color: colors.danger }}>*</Text>
          </Text>
          <View style={styles.categoryChipsGrid}>
            {EXPENSE_CATEGORIES.map((cat) => {
              const isSel = expenseForm.category === cat;
              return (
                <TouchableOpacity
                  key={cat}
                  onPress={() => setExpenseForm((prev) => ({ ...prev, category: cat }))}
                  style={[
                    styles.catChip,
                    {
                      backgroundColor: isSel ? colors.primary : theme.colors.surfaceElevated,
                      borderColor: isSel ? colors.primary : theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.catChipText,
                      { color: isSel ? colors.white : theme.colors.textMuted },
                    ]}
                  >
                    {cat}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>

          <Input
            testID="expense-amount-input"
            label="Amount (₹)"
            value={expenseForm.amount}
            onChangeText={(txt) => setExpenseField('amount', txt)}
            error={expenseErrors.amount}
            errorTestID="error-amount"
            placeholder="e.g. 5000"
            keyboardType="numeric"
            required
            containerStyle={{ marginTop: 8 }}
          />

          <Input
            testID="expense-description-input"
            label="Description"
            value={expenseForm.description}
            onChangeText={(txt) => setExpenseField('description', txt)}
            error={expenseErrors.description}
            errorTestID="error-description"
            placeholder="e.g. November Gym Floor Rent"
            required
            containerStyle={{ marginTop: 8 }}
          />

          {/* Payment Mode Selector */}
          <Text style={[styles.fieldLabel, { color: theme.colors.text, marginTop: 8 }]}>
            Payment Mode
          </Text>
          <View style={styles.modeRow}>
            {PAYMENT_MODES.map((mode) => {
              const isSel = expenseForm.paymentMode === mode;
              return (
                <TouchableOpacity
                  key={mode}
                  onPress={() => setExpenseForm((prev) => ({ ...prev, paymentMode: mode }))}
                  style={[
                    styles.modeBtn,
                    {
                      backgroundColor: isSel ? colors.primary : theme.colors.surfaceElevated,
                      borderColor: isSel ? colors.primary : theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.modeBtnText,
                      { color: isSel ? colors.white : theme.colors.textMuted },
                    ]}
                  >
                    {mode}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>

          <Input
            label="Date"
            value={expenseForm.date}
            onChangeText={(txt) => setExpenseForm((prev) => ({ ...prev, date: txt }))}
            placeholder="YYYY-MM-DD"
            hint="Format: YYYY-MM-DD"
            containerStyle={{ marginTop: 8 }}
          />

          <Input
            label="Notes (Optional)"
            value={expenseForm.notes}
            onChangeText={(txt) => setExpenseForm((prev) => ({ ...prev, notes: txt }))}
            placeholder="Additional remarks or reference"
            multiline
            numberOfLines={2}
            containerStyle={{ marginTop: 8 }}
          />

          <View style={styles.modalActionsRow}>
            <Button
              title="Cancel"
              variant="outline"
              onPress={() => confirmCloseModal(isExpenseDirty, closeExpenseModal)}
              style={{ flex: 1, marginRight: 8 }}
            />
            <Button
              title="Save Expense"
              onPress={handleCreateExpense}
              loading={isSubmittingExpense}
              style={{ flex: 1.4 }}
            />
          </View>
        </View>
      </Modal>

      {/* Navigation Drawer */}
      <MobileDrawer
        isOpen={isDrawerOpen}
        onClose={() => setIsDrawerOpen(false)}
        navigation={navigation}
        currentRoute="Finance"
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  headerAddBtn: {
    backgroundColor: colors.primary,
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
  },
  segmentContainer: {
    flexDirection: 'row',
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: 1,
    gap: 10,
  },
  segmentBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: 'transparent',
  },
  segmentBtnActive: {
    borderWidth: 1,
  },
  segmentText: {
    fontSize: 14,
    fontWeight: '700',
  },
  tabContent: {
    flex: 1,
  },
  searchWrapper: {
    paddingHorizontal: 16,
    paddingTop: 12,
  },
  filterPillsRow: {
    paddingBottom: 8,
  },
  filterScroll: {
    paddingHorizontal: 16,
    gap: 8,
  },
  filterPill: {
    paddingVertical: 6,
    paddingHorizontal: 14,
    borderRadius: 20,
    borderWidth: 1,
  },
  filterPillText: {
    fontSize: 12,
    fontWeight: '600',
  },
  listPadding: {
    paddingHorizontal: 16,
    paddingBottom: 32,
    paddingTop: 4,
  },
  centered: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 32,
  },
  loadingText: {
    marginTop: 12,
    fontSize: 14,
  },
  emptyContainer: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 60,
    paddingHorizontal: 24,
  },
  emptyTitle: {
    fontSize: 17,
    fontWeight: '700',
    marginTop: 14,
    textAlign: 'center',
  },
  emptySub: {
    fontSize: 13,
    textAlign: 'center',
    marginTop: 6,
    lineHeight: 18,
  },
  // Invoice & Expense Card
  card: {
    borderRadius: 14,
    borderWidth: 1,
    padding: 14,
    marginBottom: 12,
  },
  cardHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  cardHeaderLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  iconCircle: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: colors.primaryMuted,
    alignItems: 'center',
    justifyContent: 'center',
  },
  invoiceNumber: {
    fontSize: 15,
    fontWeight: '700',
  },
  invoiceDate: {
    fontSize: 12,
    marginTop: 2,
  },
  customerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 10,
  },
  customerName: {
    fontSize: 13,
    fontWeight: '600',
    flexShrink: 1,
  },
  customerPhone: {
    fontSize: 12,
    marginLeft: 6,
  },
  financialRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderRadius: 10,
    paddingVertical: 8,
    paddingHorizontal: 12,
    marginTop: 10,
  },
  finCol: {
    flex: 1,
    alignItems: 'center',
  },
  finDivider: {
    width: 1,
    height: 24,
    backgroundColor: 'rgba(150, 150, 150, 0.2)',
  },
  finLabel: {
    fontSize: 10,
    fontWeight: '600',
    textTransform: 'uppercase',
  },
  finValue: {
    fontSize: 14,
    fontWeight: '700',
    marginTop: 2,
  },
  cardFooter: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 10,
    paddingTop: 8,
    borderTopWidth: 1,
    borderTopColor: 'rgba(150, 150, 150, 0.12)',
  },
  modeTag: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  modeText: {
    fontSize: 11,
    fontWeight: '700',
    textTransform: 'uppercase',
  },
  cardActionHint: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  viewDetailsText: {
    fontSize: 12,
    fontWeight: '700',
  },
  // Expense specific styles
  expenseCategory: {
    fontSize: 15,
    fontWeight: '700',
  },
  expenseDate: {
    fontSize: 12,
    marginTop: 2,
  },
  expenseAmount: {
    fontSize: 16,
    fontWeight: '800',
  },
  expenseDesc: {
    fontSize: 13,
    marginTop: 10,
    lineHeight: 18,
  },
  expenseFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 10,
    gap: 8,
  },
  pillBadge: {
    paddingVertical: 3,
    paddingHorizontal: 8,
    borderRadius: 6,
  },
  pillBadgeText: {
    fontSize: 11,
    fontWeight: '600',
  },
  expenseNotes: {
    fontSize: 12,
    flex: 1,
  },
  // Metrics Row
  metricsRow: {
    flexDirection: 'row',
    paddingHorizontal: 16,
    paddingTop: 12,
    gap: 12,
  },
  metricCard: {
    flex: 1,
    borderRadius: 14,
    borderWidth: 1,
    padding: 12,
  },
  metricTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  metricIconWrap: {
    width: 26,
    height: 26,
    borderRadius: 13,
    alignItems: 'center',
    justifyContent: 'center',
  },
  metricLabel: {
    fontSize: 12,
    fontWeight: '600',
  },
  metricValue: {
    fontSize: 18,
    fontWeight: '800',
    marginTop: 6,
  },
  metricSub: {
    fontSize: 11,
    marginTop: 2,
  },
  expenseActionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  // Modal styles
  modalBody: {
    paddingBottom: 16,
  },
  modalCard: {
    borderRadius: 12,
    padding: 12,
    marginBottom: 16,
  },
  modalCardRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 6,
    borderBottomWidth: 1,
    borderBottomColor: 'rgba(150, 150, 150, 0.12)',
  },
  modalLabel: {
    fontSize: 13,
  },
  modalValue: {
    fontSize: 13,
    fontWeight: '600',
  },
  modalValueBold: {
    fontSize: 14,
    fontWeight: '700',
  },
  sectionHeading: {
    fontSize: 14,
    fontWeight: '700',
    marginBottom: 8,
  },
  itemsBox: {
    borderRadius: 10,
    borderWidth: 1,
    marginBottom: 16,
    overflow: 'hidden',
  },
  itemsBoxEmpty: {
    borderRadius: 10,
    borderWidth: 1,
    padding: 12,
    marginBottom: 16,
  },
  lineItemRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    padding: 10,
  },
  lineItemDesc: {
    fontSize: 13,
    fontWeight: '600',
  },
  lineItemQty: {
    fontSize: 11,
    marginTop: 2,
  },
  lineItemAmount: {
    fontSize: 13,
    fontWeight: '700',
  },
  collectPaymentBox: {
    marginTop: 8,
  },
  collectHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 12,
  },
  quickChipsRow: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 6,
    marginBottom: 12,
  },
  quickChip: {
    paddingVertical: 5,
    paddingHorizontal: 10,
    borderRadius: 8,
  },
  quickChipText: {
    fontSize: 11,
    fontWeight: '700',
  },
  fieldLabel: {
    fontSize: 13,
    fontWeight: '600',
    marginBottom: 6,
  },
  modeRow: {
    flexDirection: 'row',
    gap: 8,
    marginBottom: 10,
  },
  modeBtn: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
  },
  modeBtnText: {
    fontSize: 12,
    fontWeight: '700',
  },
  fullyPaidBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 12,
    borderRadius: 10,
    marginVertical: 12,
  },
  fullyPaidText: {
    fontSize: 13,
    fontWeight: '700',
  },
  categoryChipsGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 10,
  },
  catChip: {
    paddingVertical: 7,
    paddingHorizontal: 12,
    borderRadius: 8,
    borderWidth: 1,
  },
  catChipText: {
    fontSize: 12,
    fontWeight: '600',
  },
  modalActionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 16,
  },
});
