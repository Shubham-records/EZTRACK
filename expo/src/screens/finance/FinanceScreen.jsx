import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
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
import * as FileSystem from 'expo-file-system/legacy';
import { useTheme } from '../../context/ThemeContext';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { useSync } from '../../context/SyncContext';
import { api, getAccessToken, attemptRefresh } from '../../services/api';
import { buildFullUrl } from '../../services/httpClient';
import { OUTBOX_STATUS, computePendingPayments } from '../../services/outbox';
import { checkDuePayment, duePaymentRows, roundMoney } from '../../services/pricing';
import MoneySummary from '../../components/MoneySummary';
import { persistUploadFile, deleteLocalUploadFile } from '../../services/uploadQueue';
import { loadMembersCache } from '../../services/membersCache';
import {
  saveInvoicesCache,
  loadInvoicesCache,
  removeInvoiceFromCache,
  saveExpensesCache,
  loadExpensesCache,
  removeExpenseFromCache,
  saveExpenseCategoriesCache,
  loadExpenseCategoriesCache,
  saveInvoicePaymentHistoryCache,
  loadInvoicePaymentHistoryCache,
} from '../../services/financeCache';
import {
  fetchInvoicePdfContext,
  generateInvoicePdf,
  includedGst,
  invoiceReceiptNumber,
  shareInvoicePdf,
} from '../../services/invoicePdf';
import { useGymSettings, invoicePrefixOf } from '../../services/gymSettings';
import {
  fetchWhatsAppTemplate,
  renderTemplate,
  sendInvoiceOnWhatsApp,
  NO_IMAGE_TEXT,
} from '../../services/whatsappShare';
import Header from '../../components/Header';
import Input from '../../components/Input';
import Button from '../../components/Button';
import Badge from '../../components/Badge';
import DateField from '../../components/DateField';
import SelectField from '../../components/SelectField';
import PhotoPicker from '../../components/PhotoPicker';
import Modal, { confirmCloseModal } from '../../components/Modal';
import MobileDrawer from '../../components/MobileDrawer';
import AccessDenied from '../../components/AccessDenied';
import { colors } from '../../theme/colors';

const DEFAULT_EXPENSE_CATEGORIES = [
  'Rent',
  'Electricity',
  'Salaries',
  'Maintenance',
  'Supplies',
  'Marketing',
  'Equipment',
  'Insurance',
  'Utilities',
  'Other',
];

const PAYMENT_MODES = ['CASH', 'UPI', 'CARD', 'BANK'];
const INVOICE_PAGE_SIZE = 50;
const EXPENSE_PAGE_SIZE = 50;

const INVOICE_TYPE_OPTIONS = [
  { label: 'All Types', value: 'ALL' },
  { label: '🆕 New Admission', value: 'new-admission' },
  { label: '🔄 Renewal', value: 'renewal' },
  { label: '🔁 Re-Admission', value: 're-admission' },
  { label: '🥤 Protein/Supplement', value: 'protein' },
  { label: '📄 General', value: 'general' },
];

const INVOICE_PAYMENT_MODE_OPTIONS = [
  { label: 'All Payment Modes', value: 'ALL' },
  { label: 'Cash', value: 'CASH' },
  { label: 'UPI', value: 'UPI' },
  { label: 'Card', value: 'CARD' },
  { label: 'Bank Transfer', value: 'BANK' },
];

const INVOICE_TYPE_META = {
  'new-admission': { emoji: '🆕', label: '🆕 New Admission', bg: 'rgba(59, 130, 246, 0.14)', text: '#3b82f6' },
  renewal: { emoji: '🔄', label: '🔄 Renewal', bg: 'rgba(20, 184, 166, 0.14)', text: '#14b8a6' },
  're-admission': { emoji: '🔁', label: '🔁 Re-Admission', bg: 'rgba(168, 85, 247, 0.14)', text: '#a855f7' },
  protein: { emoji: '🥤', label: '🥤 Protein/Supplement', bg: 'rgba(249, 115, 22, 0.14)', text: '#f97316' },
  general: { emoji: '📄', label: '📄 Invoice', bg: 'rgba(113, 113, 122, 0.15)', text: '#71717a' },
};

const TYPE_TO_TEMPLATE_MAP = {
  'new-admission': 'Admission',
  renewal: 'Renewal',
  're-admission': 'Re-Admission',
  protein: 'Protein',
  general: 'Admission',
};

const detectInvoiceType = (invoice) => {
  const explicit = (invoice?.invoiceType || '').toLowerCase();
  if (explicit === 'admission' || explicit === 'new-admission') return 'new-admission';
  if (explicit === 'renewal') return 'renewal';
  if (explicit === 're-admission' || explicit === 'readmission') return 're-admission';
  if (explicit === 'protein' || explicit === 'supplement') return 'protein';

  const reason = (invoice?.editReason || '').toLowerCase();
  if (reason.includes('renewal')) return 'renewal';
  if (reason.includes('re-admission') || reason.includes('readmission')) return 're-admission';
  if (reason.includes('protein') || reason.includes('supplement')) return 'protein';
  if (reason.includes('new admission') || reason.includes('admission')) return 'new-admission';

  const items = invoice?.items || [];
  const desc = (items[0]?.description || '').toLowerCase();
  if (desc.includes('renewal')) return 'renewal';
  if (desc.includes('re-admission') || desc.includes('readmission')) return 're-admission';
  if (desc.includes('new admission') || desc.includes('admission')) return 'new-admission';
  if (invoice?._isPendingSync) return 'protein';
  return 'general';
};

const getTodayDateString = () => {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

const extractYmd = (value) => {
  if (!value) return '';
  const str = String(value).trim();
  const isoMatch = str.match(/^(\d{4}-\d{2}-\d{2})/);
  if (isoMatch) return isoMatch[1];
  const d = new Date(str);
  if (Number.isNaN(d.getTime())) return '';
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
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

const formatDateTime = (dateString) => {
  if (!dateString) return '—';
  try {
    const d = new Date(dateString);
    if (isNaN(d.getTime())) return String(dateString);
    return `${d.toLocaleDateString('en-IN')} at ${d.toLocaleTimeString('en-IN', {
      hour: '2-digit',
      minute: '2-digit',
    })}`;
  } catch {
    return String(dateString);
  }
};

const formatCurrency = (amount) => {
  const num = Number(amount) || 0;
  return `₹${num.toLocaleString('en-IN')}`;
};

const formatGender = (g) => {
  if (g === 'M') return 'Male';
  if (g === 'F') return 'Female';
  if (g === 'O') return 'Other';
  return g || null;
};

const mergeUniqueById = (existing, incoming) => {
  const seen = new Set(existing.map((item) => String(item.id || item._id)));
  const next = [...existing];
  for (const item of incoming) {
    const key = String(item.id || item._id);
    if (!seen.has(key)) {
      seen.add(key);
      next.push(item);
    }
  }
  return next;
};

const extractEntityIdFromDeletePath = (path, prefix) => {
  const clean = String(path || '').split('?')[0].replace(/\/+$/, '');
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = clean.match(new RegExp(`^${escaped}/([^/]+)$`));
  return match ? match[1] : null;
};

const extractExpenseIdFromReceiptPath = (path) => {
  const clean = String(path || '').split('?')[0].replace(/\/+$/, '');
  const match = clean.match(/^\/api\/expenses\/([^/]+)\/receipt$/);
  return match ? match[1] : null;
};

export default function FinanceScreen({ navigation, route }) {
  const { theme } = useTheme();
  const { currentUser, userRole, gymId, userId, gymInfo } = useAuth();
  const { showToast } = useToast();
  const { items: outboxItems, lastSyncedAt, isOnline } = useSync();

  const isStaff = userRole === 'STAFF';
  const hasBranchAccess =
    !isStaff || (Array.isArray(currentUser?.branches) && currentUser.branches.length > 0);
  const canViewInvoices = Boolean(userRole) && !isStaff;
  const canViewExpenses = Boolean(userRole) && (!isStaff || hasBranchAccess);
  const canCreateExpense = Boolean(userRole) && !isStaff;
  const canDeleteRecords = Boolean(userRole) && !isStaff;

  const [activeTab, setActiveTab] = useState(isStaff ? 'expenses' : 'invoices');
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  // -------------------------------------------------------------
  // INVOICES STATE
  // -------------------------------------------------------------
  const [invoices, setInvoices] = useState([]);
  const [loadingInvoices, setLoadingInvoices] = useState(canViewInvoices);
  const [loadingMoreInvoices, setLoadingMoreInvoices] = useState(false);
  const [invoicePage, setInvoicePage] = useState(1);
  const [invoiceHasMore, setInvoiceHasMore] = useState(false);
  const [showingCachedInvoices, setShowingCachedInvoices] = useState(false);
  const [invoicesForbidden, setInvoicesForbidden] = useState(!canViewInvoices);
  const invoicePage1ReqRef = useRef(0);
  const visibleInvoiceLoadRef = useRef(0);
  const hasFocusedInvoicesRef = useRef(false);
  const openInvoiceByIdReqRef = useRef(0);
  const isMountedRef = useRef(true);
  const invoicesRef = useRef(invoices);
  invoicesRef.current = invoices;
  const openInvoiceDetailRef = useRef(null);

  // Invoice filters
  const [invoiceSearch, setInvoiceSearch] = useState('');
  const [invoiceStatusFilter, setInvoiceStatusFilter] = useState('ALL'); // 'ALL' | 'PAID' | 'PARTIAL' | 'PENDING'
  const [invoiceTypeFilter, setInvoiceTypeFilter] = useState('ALL');
  const [invoicePaymentModeFilter, setInvoicePaymentModeFilter] = useState('ALL');
  const [invoiceDateFrom, setInvoiceDateFrom] = useState('');
  const [invoiceDateTo, setInvoiceDateTo] = useState('');
  const [isInvoiceFiltersOpen, setIsInvoiceFiltersOpen] = useState(false);

  // Invoice detail state
  const [selectedInvoice, setSelectedInvoice] = useState(null);
  const [invoiceMember, setInvoiceMember] = useState(null);
  // Member load of the open invoice. The PDF and WhatsApp actions wait for it.
  const invoiceMemberRequest = useRef(null);
  const [loadingInvoiceMember, setLoadingInvoiceMember] = useState(false);
  const [paymentHistory, setPaymentHistory] = useState([]);
  const [loadingPaymentHistory, setLoadingPaymentHistory] = useState(false);
  const [pdfContext, setPdfContext] = useState(null);
  const gymSettings = useGymSettings(gymId, lastSyncedAt);
  const listPrefix = invoicePrefixOf(pdfContext?.gymSettings) ?? invoicePrefixOf(gymSettings);
  const [generatingPdf, setGeneratingPdf] = useState(false);
  const [pdfError, setPdfError] = useState(null);
  const [sharingWhatsApp, setSharingWhatsApp] = useState(false);
  const [deletingInvoiceId, setDeletingInvoiceId] = useState(null);

  // Payment form state inside Invoice detail modal
  const [initialPayAmount, setInitialPayAmount] = useState('');
  const [payAmount, setPayAmount] = useState('');
  const [payMode, setPayMode] = useState('CASH');
  const [payNotes, setPayNotes] = useState('');
  const [payDiscount, setPayDiscount] = useState('');
  const [isSubmittingPayment, setIsSubmittingPayment] = useState(false);

  // -------------------------------------------------------------
  // EXPENSES STATE
  // -------------------------------------------------------------
  const [expenses, setExpenses] = useState([]);
  const [expenseCategories, setExpenseCategories] = useState(DEFAULT_EXPENSE_CATEGORIES);
  const [loadingExpenses, setLoadingExpenses] = useState(canViewExpenses);
  const [loadingMoreExpenses, setLoadingMoreExpenses] = useState(false);
  const [expensePage, setExpensePage] = useState(1);
  const [expenseTotal, setExpenseTotal] = useState(0);
  const [expenseHasMore, setExpenseHasMore] = useState(false);
  const [showingCachedExpenses, setShowingCachedExpenses] = useState(false);
  const [expensesLoaded, setExpensesLoaded] = useState(false);
  const [expensesForbidden, setExpensesForbidden] = useState(!canViewExpenses);
  const [expenseSearch, setExpenseSearch] = useState('');
  const [expenseCategoryFilter, setExpenseCategoryFilter] = useState('ALL');
  const [isAddExpenseModalOpen, setIsAddExpenseModalOpen] = useState(false);

  // Expense Detail / Receipt Viewer state
  const [selectedExpense, setSelectedExpense] = useState(null);
  const [receiptPreviewUri, setReceiptPreviewUri] = useState(null);
  const [loadingReceipt, setLoadingReceipt] = useState(false);
  const [receiptError, setReceiptError] = useState('');
  const [uploadingDetailReceipt, setUploadingDetailReceipt] = useState(false);
  const [deletingExpenseId, setDeletingExpenseId] = useState(null);

  // Add Expense form state
  const createEmptyExpense = () => ({
    category: 'Other',
    amount: '',
    paymentMode: 'CASH',
    description: '',
    date: getTodayDateString(),
    reference: '',
    notes: '',
  });
  const [expenseForm, setExpenseForm] = useState(createEmptyExpense);
  const [pickedReceipt, setPickedReceipt] = useState(null); // { uri, fileName, mimeType } | null
  const [isSubmittingExpense, setIsSubmittingExpense] = useState(false);
  const [expenseErrors, setExpenseErrors] = useState({});

  const isExpenseDirty =
    !!(
      pickedReceipt ||
      expenseForm.amount ||
      expenseForm.description.trim() ||
      expenseForm.reference.trim() ||
      expenseForm.notes.trim()
    ) ||
    expenseForm.category !== 'Other' ||
    expenseForm.paymentMode !== 'CASH' ||
    expenseForm.date !== getTodayDateString();

  const setExpenseField = (field, value) => {
    setExpenseForm((prev) => ({ ...prev, [field]: value }));
    setExpenseErrors((e) => (e[field] ? { ...e, [field]: undefined } : e));
  };

  const closeExpenseModal = () => {
    setIsAddExpenseModalOpen(false);
    setExpenseForm(createEmptyExpense());
    setPickedReceipt(null);
    setExpenseErrors({});
  };

  // -------------------------------------------------------------
  // DATA FETCHING
  // -------------------------------------------------------------
  const fetchExpenseCategories = useCallback(async () => {
    if (!canViewExpenses) return;
    try {
      const res = await api.get('/api/expenses/categories');
      if (res.ok && Array.isArray(res.data) && res.data.length > 0) {
        setExpenseCategories(res.data);
        saveExpenseCategoriesCache(res.data, gymId);
        return;
      }
    } catch (_) {}
    const cached = await loadExpenseCategoriesCache(gymId);
    if (cached && cached.length > 0) {
      setExpenseCategories(cached);
    }
  }, [canViewExpenses, gymId]);

  const fetchInvoices = useCallback(
    async (pageNum = 1, shouldAppend = false, options = {}) => {
      const silent = Boolean(options?.silent);
      const isPage1Load = pageNum === 1 && !shouldAppend;
      if (!canViewInvoices) {
        setInvoicesForbidden(true);
        setInvoices([]);
        setLoadingInvoices(false);
        return;
      }
      // A silent reload must not cancel a normal load that is still running.
      if (silent && visibleInvoiceLoadRef.current) return;
      const reqId = isPage1Load ? ++invoicePage1ReqRef.current : 0;
      if (isPage1Load && !silent) visibleInvoiceLoadRef.current = reqId;
      const page1Gen = invoicePage1ReqRef.current;
      try {
        if (isPage1Load) {
          if (!silent) {
            setLoadingInvoices(true);
          }
        } else {
          setLoadingMoreInvoices(true);
        }
        const res = await api.get(`/api/invoices/?page=${pageNum}&page_size=${INVOICE_PAGE_SIZE}`);
        // Also drop a "load more" answer when page 1 was loaded again.
        if (invoicePage1ReqRef.current !== page1Gen) return;
        if (res.status === 403) {
          setInvoicesForbidden(true);
          setInvoices([]);
          setInvoiceHasMore(false);
          return;
        }
        if (res.ok && res.data) {
          setInvoicesForbidden(false);
          setShowingCachedInvoices(false);
          const list = Array.isArray(res.data) ? res.data : res.data.data || [];
          const total = typeof res.data.total === 'number' ? res.data.total : list.length;
          const totalPages =
            typeof res.data.totalPages === 'number'
              ? res.data.totalPages
              : Math.max(1, Math.ceil(total / INVOICE_PAGE_SIZE));

          let nextList = list;
          setInvoices((prev) => {
            nextList = shouldAppend ? mergeUniqueById(prev, list) : list;
            saveInvoicesCache({ list: nextList, total, totalPages, page: pageNum }, gymId);
            return nextList;
          });
          setInvoicePage(pageNum);
          setInvoiceHasMore(
            Array.isArray(res.data)
              ? list.length === INVOICE_PAGE_SIZE
              : pageNum < totalPages && list.length > 0
          );
        } else if (res.status === 0 && isPage1Load) {
          if (!silent) {
            const cached = await loadInvoicesCache(gymId);
            if (invoicePage1ReqRef.current !== reqId) return;
            if (cached) {
              setInvoices(cached.list);
              setInvoiceHasMore(false);
              setShowingCachedInvoices(true);
            } else {
              setInvoices([]);
            }
          }
        } else if (res.status !== 0 && !shouldAppend) {
          if (!silent) {
            setInvoices([]);
          }
        }
      } catch {
        if (isPage1Load && invoicePage1ReqRef.current !== reqId) return;
        if (!silent) {
          if (isPage1Load) {
            const cached = await loadInvoicesCache(gymId);
            if (invoicePage1ReqRef.current !== reqId) return;
            if (cached) {
              setInvoices(cached.list);
              setShowingCachedInvoices(true);
            }
          }
          showToast('Failed to load invoices', 'error');
        }
      } finally {
        if (reqId && visibleInvoiceLoadRef.current === reqId) visibleInvoiceLoadRef.current = 0;
        if (!isPage1Load || invoicePage1ReqRef.current === reqId) {
          setLoadingInvoices(false);
          setLoadingMoreInvoices(false);
        }
      }
    },
    [showToast, canViewInvoices, gymId]
  );

  const fetchExpenses = useCallback(
    async (pageNum = 1, shouldAppend = false) => {
      if (!canViewExpenses) {
        setExpensesForbidden(true);
        setExpenses([]);
        setLoadingExpenses(false);
        return;
      }
      try {
        if (pageNum === 1 && !shouldAppend) {
          setLoadingExpenses(true);
        } else {
          setLoadingMoreExpenses(true);
        }
        const res = await api.get(`/api/expenses?page=${pageNum}&page_size=${EXPENSE_PAGE_SIZE}`);
        if (res.status === 403) {
          setExpensesForbidden(true);
          setExpenses([]);
          setExpenseHasMore(false);
          return;
        }
        if (res.ok && res.data) {
          setExpensesForbidden(false);
          setExpensesLoaded(true);
          setShowingCachedExpenses(false);
          const list = Array.isArray(res.data) ? res.data : res.data.data || [];
          const total = typeof res.data.total === 'number' ? res.data.total : list.length;
          const totalPages =
            typeof res.data.totalPages === 'number'
              ? res.data.totalPages
              : Math.max(1, Math.ceil(total / EXPENSE_PAGE_SIZE));

          setExpenses((prev) => {
            const nextList = shouldAppend ? mergeUniqueById(prev, list) : list;
            saveExpensesCache({ list: nextList, total, totalPages, page: pageNum }, gymId);
            return nextList;
          });
          setExpenseTotal(total);
          setExpensePage(pageNum);
          setExpenseHasMore(
            Array.isArray(res.data)
              ? list.length === EXPENSE_PAGE_SIZE
              : pageNum < totalPages && list.length > 0
          );
        } else if (res.status === 0 && pageNum === 1 && !shouldAppend) {
          const cached = await loadExpensesCache(gymId);
          if (cached) {
            setExpenses(cached.list);
            setExpenseTotal(cached.total);
            setExpenseHasMore(false);
            setExpensesLoaded(true);
            setShowingCachedExpenses(true);
          } else {
            setExpenses([]);
          }
        } else if (res.status !== 0 && !shouldAppend) {
          setExpenses([]);
        }
      } catch {
        if (pageNum === 1 && !shouldAppend) {
          const cached = await loadExpensesCache(gymId);
          if (cached) {
            setExpenses(cached.list);
            setExpenseTotal(cached.total);
            setExpensesLoaded(true);
            setShowingCachedExpenses(true);
          }
        }
        showToast('Failed to load expenses', 'error');
      } finally {
        setLoadingExpenses(false);
        setLoadingMoreExpenses(false);
      }
    },
    [showToast, canViewExpenses, gymId]
  );

  const loadData = useCallback(async () => {
    await Promise.all([
      fetchInvoices(1, false),
      fetchExpenses(1, false),
      fetchExpenseCategories(),
    ]);
    if (canViewInvoices) {
      fetchInvoicePdfContext({ gymId })
        .then((ctx) => setPdfContext(ctx))
        .catch(() => {});
    }
  }, [fetchInvoices, fetchExpenses, fetchExpenseCategories, canViewInvoices, gymId]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  useEffect(() => {
    if (!navigation?.addListener) return undefined;
    const unsubscribe = navigation.addListener('focus', () => {
      // Skip the first focus because loadData already loads page 1 on mount.
      if (!hasFocusedInvoicesRef.current) {
        hasFocusedInvoicesRef.current = true;
        return;
      }
      fetchInvoices(1, false, { silent: true });
    });
    return unsubscribe;
  }, [navigation, fetchInvoices]);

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

  const openInvoiceById = useCallback(
    async (invoiceId) => {
      const targetId = String(invoiceId);
      const reqId = ++openInvoiceByIdReqRef.current;
      const findLoaded = () =>
        invoicesRef.current.find((inv) => String(inv.id || inv._id) === targetId);
      try {
        const res = await api.get(`/api/invoices/${encodeURIComponent(targetId)}`);
        if (!isMountedRef.current || openInvoiceByIdReqRef.current !== reqId) return;
        if (res.ok && res.data) {
          openInvoiceDetailRef.current?.(res.data);
          return;
        }
        const fallback = findLoaded();
        if (fallback) {
          openInvoiceDetailRef.current?.(fallback);
        } else {
          showToast(
            api.extractErrorMessage(res.data, res.error || 'Failed to load invoice'),
            'error'
          );
        }
      } catch {
        if (!isMountedRef.current || openInvoiceByIdReqRef.current !== reqId) return;
        const fallback = findLoaded();
        if (fallback) {
          openInvoiceDetailRef.current?.(fallback);
        } else {
          showToast('Failed to load invoice', 'error');
        }
      }
    },
    [showToast]
  );

  useEffect(() => {
    const requestedTab = route?.params?.tab;
    const requestedAction = route?.params?.action;
    const requestedSearch = route?.params?.search;
    const requestedInvoiceId = route?.params?.invoiceId;
    if (!requestedTab && !requestedAction && !requestedSearch && !requestedInvoiceId) return;

    if (requestedSearch) {
      if (requestedTab === 'expenses') setExpenseSearch(String(requestedSearch));
      else setInvoiceSearch(String(requestedSearch));
    }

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

    if (requestedInvoiceId && canViewInvoices) {
      setActiveTab('invoices');
      openInvoiceById(requestedInvoiceId);
    }

    navigation?.setParams?.({ tab: undefined, action: undefined, search: undefined, invoiceId: undefined });
  }, [
    route?.params?.search,
    route?.params?.tab,
    route?.params?.action,
    route?.params?.invoiceId,
    userRole,
    canViewInvoices,
    canViewExpenses,
    canCreateExpense,
    expensesLoaded,
    expensesForbidden,
    openInvoiceById,
    navigation,
  ]);

  const onRefresh = async () => {
    setRefreshing(true);
    await loadData();
    setRefreshing(false);
  };

  const loadMoreInvoices = () => {
    if (!loadingInvoices && !loadingMoreInvoices && invoiceHasMore && isOnline) {
      fetchInvoices(invoicePage + 1, true);
    }
  };

  const loadMoreExpenses = () => {
    if (!loadingExpenses && !loadingMoreExpenses && expenseHasMore && isOnline) {
      fetchExpenses(expensePage + 1, true);
    }
  };

  // -------------------------------------------------------------
  // INVOICE HELPERS, OUTBOX OVERLAY & FILTERING
  // -------------------------------------------------------------
  const getInvoiceBalance = (inv) => {
    if (inv?.balance !== undefined && inv?.balance !== null) {
      return Math.max(0, Number(inv.balance) || 0);
    }
    const total = Number(inv?.total) || 0;
    const paid = Number(inv?.paidAmount) || 0;
    return Math.max(0, total - paid);
  };

  const queuedPayments = useMemo(() => computePendingPayments(outboxItems), [outboxItems]);
  const getPayableBalance = (inv) =>
    Math.max(0, getInvoiceBalance(inv) - (queuedPayments[inv?.id] || 0));

  const pendingDeleteInvoiceIds = useMemo(() => {
    const ids = new Set();
    for (const item of outboxItems || []) {
      if (item.entity_type === 'invoice_delete' && item.status !== OUTBOX_STATUS.DONE) {
        const id = extractEntityIdFromDeletePath(item.path, '/api/invoices');
        if (id) ids.add(String(id));
      }
    }
    return ids;
  }, [outboxItems]);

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
          subTotal: Number(body.subTotal ?? body.total) || 0,
          tax: Number(body.tax) || 0,
          discount: Number(body.discount) || 0,
          total: Number(body.total) || 0,
          paidAmount: Number(body.paidAmount ?? body.total) || 0,
          status: body.status || 'PAID',
          paymentMode: body.paymentMode || 'CASH',
          invoiceDate: body.invoiceDate || item.created_at,
          createdAt: item.created_at,
          items: body.items || [],
          invoiceType: body.invoiceType || 'Protein',
        };
      });
  }, [outboxItems]);

  const allInvoices = useMemo(() => {
    const visibleServer = invoices.filter(
      (inv) => !pendingDeleteInvoiceIds.has(String(inv.id || inv._id))
    );
    return [...pendingInvoices, ...visibleServer];
  }, [pendingInvoices, invoices, pendingDeleteInvoiceIds]);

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
    return { label: 'Pending', type: 'danger', key: 'PENDING' };
  };

  const activeInvoiceFilterCount = useMemo(() => {
    let count = 0;
    if (invoiceTypeFilter !== 'ALL') count += 1;
    if (invoicePaymentModeFilter !== 'ALL') count += 1;
    if (invoiceDateFrom) count += 1;
    if (invoiceDateTo) count += 1;
    return count;
  }, [invoiceTypeFilter, invoicePaymentModeFilter, invoiceDateFrom, invoiceDateTo]);

  const hasAnyInvoiceFilter =
    invoiceStatusFilter !== 'ALL' ||
    activeInvoiceFilterCount > 0 ||
    Boolean(invoiceSearch.trim());

  const resetInvoiceFilters = () => {
    setInvoiceStatusFilter('ALL');
    setInvoiceTypeFilter('ALL');
    setInvoicePaymentModeFilter('ALL');
    setInvoiceDateFrom('');
    setInvoiceDateTo('');
    setInvoiceSearch('');
  };

  const filteredInvoices = useMemo(() => {
    return allInvoices.filter((inv) => {
      const st = getInvoiceStatus(inv);
      if (invoiceStatusFilter !== 'ALL' && st.key !== invoiceStatusFilter) {
        return false;
      }

      if (invoiceTypeFilter !== 'ALL') {
        if (detectInvoiceType(inv) !== invoiceTypeFilter) return false;
      }

      if (invoicePaymentModeFilter !== 'ALL') {
        if ((inv.paymentMode || '').toUpperCase() !== invoicePaymentModeFilter.toUpperCase()) {
          return false;
        }
      }

      if (invoiceDateFrom || invoiceDateTo) {
        const invYmd = extractYmd(inv.invoiceDate || inv.createdAt);
        if (!invYmd) return false;
        if (invoiceDateFrom && invYmd < invoiceDateFrom) return false;
        if (invoiceDateTo && invYmd > invoiceDateTo) return false;
      }

      if (invoiceSearch.trim()) {
        const query = invoiceSearch.trim().toLowerCase();
        const prefix = (listPrefix || '').toLowerCase();
        const withoutHash = query.startsWith('#') ? query.slice(1) : query;
        const idQuery = withoutHash.startsWith(prefix)
          ? withoutHash.slice(prefix.length)
          : withoutHash;
        const custName = (inv.customerName || '').toLowerCase();
        const custPhone = (inv.customerPhone || '').toLowerCase();
        const invId = (inv.id || '').toLowerCase();
        const billNumber = (inv.receiptNumber || inv.invoiceNumber || '').toLowerCase();
        const reason = (inv.editReason || '').toLowerCase();

        const matches =
          custName.includes(query) ||
          custPhone.includes(query) ||
          invId.includes(query) ||
          billNumber.includes(query) ||
          reason.includes(query) ||
          (Boolean(idQuery) && invId.startsWith(idQuery));

        if (!matches) return false;
      }

      return true;
    });
  }, [
    allInvoices,
    invoiceStatusFilter,
    invoiceTypeFilter,
    invoicePaymentModeFilter,
    invoiceDateFrom,
    invoiceDateTo,
    invoiceSearch,
    listPrefix,
  ]);

  const invoiceCounts = useMemo(() => {
    let paid = 0;
    let partial = 0;
    let pending = 0;
    allInvoices.forEach((inv) => {
      const st = getInvoiceStatus(inv);
      if (st.key === 'PAID') paid++;
      else if (st.key === 'PARTIAL') partial++;
      else pending++;
    });
    return { all: allInvoices.length, paid, partial, pending };
  }, [allInvoices]);

  const isPayDirty =
    !!selectedInvoice &&
    getPayableBalance(selectedInvoice) > 0 &&
    !!(payAmount !== initialPayAmount || payNotes || payDiscount);

  const closeInvoiceModal = () => {
    invoiceMemberRequest.current = null;
    setSelectedInvoice(null);
    setInvoiceMember(null);
    setLoadingInvoiceMember(false);
    setPaymentHistory([]);
    setLoadingPaymentHistory(false);
    setInitialPayAmount('');
    setPayAmount('');
    setPayMode('CASH');
    setPayNotes('');
    setPayDiscount('');
    setPdfError(null);
  };

  const loadInvoiceDetailExtras = useCallback(
    async (invoice) => {
      if (!invoice || invoice._isPendingSync) return;

      // 1. Member details (if member invoice)
      if (invoice.memberId) {
        setLoadingInvoiceMember(true);
        const request = (async () => {
          try {
            const res = await api.get(`/api/members/${invoice.memberId}`);
            if (res.ok && res.data) return res.data;
          } catch (_) {}
          const cachedMembers = await loadMembersCache({ gymId, userId });
          return (
            cachedMembers?.list?.find(
              (m) => String(m.id || m._id) === String(invoice.memberId)
            ) || null
          );
        })().catch(() => null);
        invoiceMemberRequest.current = request;
        const loadedMember = await request;
        // The user opened another invoice during the load. Ignore this result.
        if (invoiceMemberRequest.current !== request) return;
        setInvoiceMember(loadedMember);
        setLoadingInvoiceMember(false);
      } else {
        invoiceMemberRequest.current = null;
        setInvoiceMember(null);
      }

      // 2. Payment history
      setLoadingPaymentHistory(true);
      let loadedHistory = null;
      try {
        const histRes = await api.get(`/api/invoices/${invoice.id}/payment-history`);
        if (histRes.ok && Array.isArray(histRes.data)) {
          loadedHistory = histRes.data;
          saveInvoicePaymentHistoryCache(invoice.id, histRes.data, gymId);
        }
      } catch (_) {}

      if (!loadedHistory) {
        const cachedHist = await loadInvoicePaymentHistoryCache(invoice.id, gymId);
        if (cachedHist) {
          loadedHistory = cachedHist;
        } else if (Array.isArray(invoice.paymentLogs)) {
          loadedHistory = invoice.paymentLogs;
        } else {
          loadedHistory = [];
        }
      }
      setPaymentHistory(loadedHistory);
      setLoadingPaymentHistory(false);
    },
    [gymId, userId]
  );

  const handleOpenInvoiceDetail = (invoice) => {
    // A late "Open bill" answer must not replace this window.
    openInvoiceByIdReqRef.current += 1;
    setSelectedInvoice(invoice);
    setInvoiceMember(null);
    setPaymentHistory(Array.isArray(invoice.paymentLogs) ? invoice.paymentLogs : []);
    const balance = getPayableBalance(invoice);
    const initialAmt = balance > 0 ? String(balance) : '';
    setInitialPayAmount(initialAmt);
    setPayAmount(initialAmt);
    setPayMode(invoice.paymentMode || 'CASH');
    setPayNotes('');
    setPayDiscount('');
    loadInvoiceDetailExtras(invoice);
  };
  openInvoiceDetailRef.current = handleOpenInvoiceDetail;

  const pendingPaymentsForSelectedInvoice = useMemo(() => {
    if (!selectedInvoice?.id) return [];
    return (outboxItems || [])
      .filter(
        (item) =>
          item.entity_type === 'invoice_payment' &&
          item.status !== OUTBOX_STATUS.DONE &&
          String(item.path || '').includes(`/api/invoices/${selectedInvoice.id}/pay`)
      )
      .map((item) => ({
        id: `outbox-${item.id}`,
        amount: Number(item.parsedBody?.amount) || 0,
        discount: Number(item.parsedBody?.discount) || 0,
        paymentMode: item.parsedBody?.paymentMode || 'CASH',
        notes: item.parsedBody?.notes || '',
        createdAt: item.created_at,
        _isPendingSync: true,
      }));
  }, [outboxItems, selectedInvoice?.id]);

  // Collect Payment action
  const handleCollectPayment = async () => {
    if (!selectedInvoice) return;
    const payable = getPayableBalance(selectedInvoice);
    const check = checkDuePayment({
      due: payable,
      amountText: payAmount,
      discountText: payDiscount,
    });
    const amountNum = check.amount;
    const discountNum = check.discount;

    if (check.error) {
      showToast(check.error, 'error');
      return;
    }
    if (amountNum > payable) {
      showToast('Amount exceeds balance', 'error');
      return;
    }

    setIsSubmittingPayment(true);
    try {
      const res = await api.post(
        `/api/invoices/${selectedInvoice.id}/pay`,
        {
          amount: amountNum,
          paymentMode: payMode.toUpperCase(),
          notes: payNotes.trim() || undefined,
          ...(discountNum > 0 ? { discount: discountNum } : {}),
        },
        {
          label: `Payment ₹${amountNum}${discountNum > 0 ? ` + discount ₹${discountNum}` : ''} – ${
            selectedInvoice.customerName || 'invoice'
          }`,
          entityType: 'invoice_payment',
        }
      );

      if (res.ok) {
        showToast(
          res.queued ? 'Saved offline, will sync' : 'Payment recorded successfully!',
          'success'
        );
        if (res.queued) {
          closeInvoiceModal();
        } else {
          const singleRes = await api.get(`/api/invoices/${selectedInvoice.id}`);
          if (singleRes.ok && singleRes.data) {
            setSelectedInvoice(singleRes.data);
            const nextBal = getPayableBalance(singleRes.data);
            const nextInit = nextBal > 0 ? String(nextBal) : '';
            setInitialPayAmount(nextInit);
            setPayAmount(nextInit);
            setPayNotes('');
            setPayDiscount('');
            loadInvoiceDetailExtras(singleRes.data);
          } else {
            closeInvoiceModal();
          }
          await fetchInvoices(1, false);
        }
      } else {
        showToast(api.extractErrorMessage(res.data, res.error || 'Failed to record payment'), 'error');
      }
    } catch {
      showToast('Network error while processing payment', 'error');
    } finally {
      setIsSubmittingPayment(false);
    }
  };

  const confirmDeleteInvoice = (invoice) => {
    if (!invoice || invoice._isPendingSync) return;
    Alert.alert(
      'Delete Invoice',
      'Delete this invoice? This action cannot be undone.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: async () => {
            setDeletingInvoiceId(invoice.id);
            try {
              const res = await api.delete(`/api/invoices/${invoice.id}`, {
                label: `Delete invoice: ${invoice.customerName || invoice.id}`,
                entityType: 'invoice_delete',
              });
              if (res.ok || res.status === 204) {
                if (!res.queued) {
                  setInvoices((prev) => prev.filter((i) => i.id !== invoice.id));
                  removeInvoiceFromCache(invoice.id, gymId).catch(() => {});
                }
                if (selectedInvoice?.id === invoice.id) {
                  closeInvoiceModal();
                }
                showToast(
                  res.queued ? 'Delete queued offline, will sync' : 'Invoice deleted',
                  'success'
                );
              } else {
                showToast(api.extractErrorMessage(res.data, res.error || 'Failed to delete invoice'), 'error');
              }
            } catch {
              showToast('Failed to delete invoice', 'error');
            } finally {
              setDeletingInvoiceId(null);
            }
          },
        },
      ]
    );
  };

  const ensurePdfContext = async (branchId = null) => {
    if (!branchId && invoicePrefixOf(pdfContext?.gymSettings) !== null) return pdfContext;
    const ctx = await fetchInvoicePdfContext({ branchId, gymId });
    if (!branchId) setPdfContext(ctx);
    return ctx;
  };

  const handlePrintOrSharePdf = async () => {
    if (!selectedInvoice) return;
    setGeneratingPdf(true);
    setPdfError(null);
    try {
      const member = invoiceMember || (await invoiceMemberRequest.current);
      const ctx = await ensurePdfContext(selectedInvoice.branchId || null);
      const uri = await generateInvoicePdf(
        {
          ...selectedInvoice,
          createdBy:
            selectedInvoice.createdBy || selectedInvoice.latestInvoiceCreatedBy || null,
          gstPercent: selectedInvoice.gstPercent ?? null,
          gstAmount: selectedInvoice.gstAmount ?? null,
        },
        {
          member,
          branchDetails: ctx.branchDetails,
          gymSettings: ctx.gymSettings,
          termsPoints: ctx.termsPoints,
          gymId,
          gymName: gymInfo?.gymName,
        }
      );
      await shareInvoicePdf(uri, {
        dialogTitle: `Invoice - ${selectedInvoice.customerName || member?.Name || 'Customer'}`,
      });
    } catch (err) {
      const msg = err?.message || 'Failed to generate PDF';
      setPdfError(msg);
      showToast(msg, 'error');
    } finally {
      setGeneratingPdf(false);
    }
  };

  const handleWhatsAppShare = async () => {
    if (!selectedInvoice) return;
    const invType = detectInvoiceType(selectedInvoice);
    const total = Number(selectedInvoice.total) || 0;
    const paidAmount =
      selectedInvoice.paidAmount !== undefined ? Number(selectedInvoice.paidAmount) || 0 : total;
    const balance = getInvoiceBalance(selectedInvoice);

    setSharingWhatsApp(true);
    try {
      // Without a number, WhatsApp shows its contact list for the image.
      // Without a number and without the image, an error shows.
      const member = invoiceMember || (await invoiceMemberRequest.current);
      const phone = member?.Whatsapp || member?.Mobile || selectedInvoice.customerPhone;
      const ctx = await ensurePdfContext(selectedInvoice.branchId || null);
      const templateType = TYPE_TO_TEMPLATE_MAP[invType] || 'Admission';
      const template = await fetchWhatsAppTemplate(templateType, { gymId });
      const invoicePayload = {
        ...selectedInvoice,
        createdBy: selectedInvoice.createdBy || selectedInvoice.latestInvoiceCreatedBy || null,
        gstPercent: selectedInvoice.gstPercent ?? null,
        gstAmount: selectedInvoice.gstAmount ?? null,
        customerName: selectedInvoice.customerName || member?.Name,
        customerPhone: member?.Mobile || selectedInvoice.customerPhone,
        customerWhatsapp: phone,
        customerAddress: member?.Address || selectedInvoice.customerAddress,
        gender: member?.Gender,
        age: member?.Age,
        Aadhaar: member?.Aadhaar,
        clientNumber: member?.MembershipReceiptnumber,
        gymName: ctx.branchDetails?.gymName || gymInfo?.gymName || 'EZTRACK Gym',
        total,
        paidAmount,
        balance,
        paymentMode: selectedInvoice.paymentMode || 'CASH',
        branchName: ctx.branchDetails?.gymName || '',
        billType:
          selectedInvoice.invoiceType ||
          member?.Billtype ||
          (invType !== 'general' ? TYPE_TO_TEMPLATE_MAP[invType] : undefined),
        planType: member?.PlanType || '',
        planPeriod: member?.PlanPeriod || '',
        dateOfJoining: member?.DateOfJoining,
        dateOfReJoin: member?.DateOfReJoin,
        dateOfRenewal:
          invType === 'renewal'
            ? selectedInvoice.invoiceDate || member?.LastPaymentDate
            : undefined,
        expiryDate:
          member?.MembershipExpiryDate || member?.admission_expiry_date || '',
        nextDueDate: member?.NextDuedate,
        renewalReceiptNumber: member?.RenewalReceiptNumber,
        receiptNumber:
          selectedInvoice.receiptNumber || member?.MembershipReceiptnumber || '',
      };
      const renderedMsg = template
        ? renderTemplate(template, {
            ...invoicePayload,
            receiptNumber: invoiceReceiptNumber(invoicePayload, ctx.gymSettings),
            gymPhone: ctx.branchDetails?.phone || ctx.branchDetails?.whatsapp || '',
          })
        : '';
      const pdfUri = await generateInvoicePdf(invoicePayload, {
        member,
        branchDetails: ctx.branchDetails,
        gymSettings: ctx.gymSettings,
        termsPoints: ctx.termsPoints,
        gymId,
        gymName: gymInfo?.gymName,
      }).catch(() => null);

      // Put the bill image and the message in WhatsApp. Without the image, only the text.
      const result = await sendInvoiceOnWhatsApp({ phone, pdfUri, message: renderedMsg, invoiceData: invoicePayload });
      if (result.imageAdded === false) showToast(NO_IMAGE_TEXT, 'warning', 8000);
    } catch (err) {
      showToast(err?.message || 'Failed to share via WhatsApp', 'error');
    } finally {
      setSharingWhatsApp(false);
    }
  };

  // -------------------------------------------------------------
  // EXPENSE HELPERS, OUTBOX OVERLAY & METRICS
  // -------------------------------------------------------------
  const pendingDeleteExpenseIds = useMemo(() => {
    const ids = new Set();
    for (const item of outboxItems || []) {
      if (item.entity_type === 'expense_delete' && item.status !== OUTBOX_STATUS.DONE) {
        const id = extractEntityIdFromDeletePath(item.path, '/api/expenses');
        if (id) ids.add(String(id));
      }
    }
    return ids;
  }, [outboxItems]);

  const pendingExpenseReceiptByGroup = useMemo(() => {
    const map = {};
    for (const item of outboxItems || []) {
      if (
        item.entity_type === 'expense_receipt_upload' &&
        item.status !== OUTBOX_STATUS.DONE &&
        item.group_id &&
        item.parsedBody?.fileUri
      ) {
        map[item.group_id] = item.parsedBody.fileUri;
      }
    }
    return map;
  }, [outboxItems]);

  const pendingExpenseReceiptById = useMemo(() => {
    const map = {};
    for (const item of outboxItems || []) {
      if (
        item.entity_type === 'expense_receipt_upload' &&
        item.status !== OUTBOX_STATUS.DONE &&
        item.parsedBody?.fileUri
      ) {
        const expId = extractExpenseIdFromReceiptPath(item.path);
        if (expId && expId !== '{id}') {
          map[String(expId)] = item.parsedBody.fileUri;
        }
      }
    }
    return map;
  }, [outboxItems]);

  const pendingExpenses = useMemo(() => {
    return (outboxItems || [])
      .filter((item) => item.entity_type === 'expense' && item.status !== OUTBOX_STATUS.DONE)
      .map((item) => {
        const body = item.parsedBody || {};
        const localReceipt = item.group_id ? pendingExpenseReceiptByGroup[item.group_id] : null;
        return {
          id: `outbox-${item.id}`,
          _outboxId: item.id,
          _outboxGroupId: item.group_id || null,
          _isPendingSync: true,
          _syncStatus: item.status,
          _syncError: item.last_error,
          category: body.category || 'Expense',
          amount: Number(body.amount) || 0,
          paymentMode: body.paymentMode || 'CASH',
          description: body.description || '',
          date: body.date || item.created_at,
          reference: body.reference || null,
          notes: body.notes || null,
          hasReceipt: Boolean(localReceipt),
          _localReceiptUri: localReceipt || null,
        };
      });
  }, [outboxItems, pendingExpenseReceiptByGroup]);

  const visibleServerExpenses = useMemo(() => {
    return expenses
      .filter((exp) => !pendingDeleteExpenseIds.has(String(exp.id || exp._id)))
      .map((exp) => {
        const key = String(exp.id || exp._id);
        const pendingReceiptUri = pendingExpenseReceiptById[key];
        if (!pendingReceiptUri) return exp;
        return {
          ...exp,
          hasReceipt: true,
          _localReceiptUri: pendingReceiptUri,
          _hasPendingReceipt: true,
        };
      });
  }, [expenses, pendingDeleteExpenseIds, pendingExpenseReceiptById]);

  const allExpenses = useMemo(() => {
    return [...pendingExpenses, ...visibleServerExpenses];
  }, [pendingExpenses, visibleServerExpenses]);

  const expenseMetrics = useMemo(() => {
    const todayStr = getTodayDateString();
    const currentMonthPrefix = todayStr.slice(0, 7);

    let totalAll = 0;
    let totalMonth = 0;
    let todayTotal = 0;
    let countMonth = 0;

    allExpenses.forEach((item) => {
      const amt = Number(item.amount) || 0;
      totalAll += amt;
      const dateStr = item.date ? String(item.date).slice(0, 10) : '';
      if (dateStr === todayStr) todayTotal += amt;
      if (dateStr.startsWith(currentMonthPrefix)) {
        totalMonth += amt;
        countMonth++;
      }
    });

    const totalCount = Math.max(allExpenses.length, expenseTotal || 0);
    const average = allExpenses.length > 0 ? Math.round(totalAll / allExpenses.length) : 0;

    return {
      totalAll,
      totalMonth,
      todayTotal,
      countMonth,
      count: allExpenses.length,
      totalCount,
      average,
    };
  }, [allExpenses, expenseTotal]);

  const filteredExpenses = useMemo(() => {
    return allExpenses.filter((exp) => {
      if (
        expenseCategoryFilter !== 'ALL' &&
        (exp.category || '').toLowerCase() !== expenseCategoryFilter.toLowerCase()
      ) {
        return false;
      }

      if (expenseSearch.trim()) {
        const query = expenseSearch.trim().toLowerCase();
        const desc = (exp.description || '').toLowerCase();
        const cat = (exp.category || '').toLowerCase();
        const ref = (exp.reference || '').toLowerCase();
        const notes = (exp.notes || '').toLowerCase();
        if (
          !desc.includes(query) &&
          !cat.includes(query) &&
          !ref.includes(query) &&
          !notes.includes(query)
        ) {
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
    let persistedReceiptUri = null;
    try {
      const payload = {
        category: expenseForm.category,
        amount: amountNum,
        paymentMode: expenseForm.paymentMode.toUpperCase(),
        description: expenseForm.description.trim(),
        date: expenseForm.date || getTodayDateString(),
        reference: expenseForm.reference.trim() || undefined,
        notes: expenseForm.notes.trim() || undefined,
      };

      if (pickedReceipt?.uri) {
        persistedReceiptUri = await persistUploadFile(
          pickedReceipt.uri,
          pickedReceipt.fileName || 'receipt.jpg',
          pickedReceipt.mimeType || 'image/jpeg'
        );

        const res = await api.postGroup([
          {
            method: 'POST',
            path: '/api/expenses',
            body: payload,
            entityType: 'expense',
            label: `Expense: ${payload.category} (₹${payload.amount})`,
          },
          {
            method: 'POST',
            path: '/api/expenses/{id}/receipt',
            requestType: 'multipart',
            entityType: 'expense_receipt_upload',
            label: `Upload receipt: ${payload.description || payload.category}`,
            body: {
              __type: 'multipart',
              fileUri: persistedReceiptUri,
              fileName: pickedReceipt.fileName || 'receipt.jpg',
              mimeType: pickedReceipt.mimeType || 'image/jpeg',
              fieldName: 'file',
              pathTemplate: '/api/expenses/{id}/receipt',
              expenseDescription: payload.description,
            },
          },
        ]);

        if (res.ok) {
          showToast(
            res.queued ? 'Saved offline, will sync' : 'Expense and receipt saved!',
            'success'
          );
          closeExpenseModal();
          if (!res.queued) {
            await fetchExpenses(1, false);
          }
        } else if (res.failedStepIndex === 1) {
          await deleteLocalUploadFile(persistedReceiptUri);
          showToast(
            `Expense saved, but receipt upload failed: ${res.error || 'upload error'}`,
            'warning'
          );
          closeExpenseModal();
          await fetchExpenses(1, false);
        } else {
          await deleteLocalUploadFile(persistedReceiptUri);
          showToast(api.extractErrorMessage(res.data, res.error || 'Failed to add expense'), 'error');
        }
      } else {
        const res = await api.post('/api/expenses', payload, {
          label: `Expense: ${payload.category} (₹${payload.amount})`,
          entityType: 'expense',
        });
        if (res.ok) {
          showToast(
            res.queued ? 'Saved offline, will sync' : 'Expense added successfully',
            'success'
          );
          closeExpenseModal();
          if (!res.queued) {
            await fetchExpenses(1, false);
          }
        } else {
          showToast(api.extractErrorMessage(res.data, res.error || 'Failed to add expense'), 'error');
        }
      }
    } catch {
      if (persistedReceiptUri) {
        await deleteLocalUploadFile(persistedReceiptUri);
      }
      showToast('Network error while adding expense', 'error');
    } finally {
      setIsSubmittingExpense(false);
    }
  };

  const confirmDeleteExpense = (expense) => {
    if (!expense || expense._isPendingSync) return;
    Alert.alert(
      'Delete Expense',
      'Are you sure you want to delete this expense? This action cannot be undone.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: async () => {
            setDeletingExpenseId(expense.id);
            try {
              const res = await api.delete(`/api/expenses/${expense.id}`, {
                label: `Delete expense: ${expense.description || expense.category || 'Expense'}`,
                entityType: 'expense_delete',
              });
              if (res.ok || res.status === 204) {
                if (!res.queued) {
                  setExpenses((prev) => prev.filter((e) => e.id !== expense.id));
                  removeExpenseFromCache(expense.id, gymId).catch(() => {});
                }
                if (selectedExpense?.id === expense.id) {
                  closeExpenseDetailModal();
                }
                showToast(
                  res.queued ? 'Delete queued offline, will sync' : 'Expense deleted',
                  'success'
                );
              } else {
                showToast(api.extractErrorMessage(res.data, res.error || 'Failed to delete expense'), 'error');
              }
            } catch {
              showToast('Failed to delete expense', 'error');
            } finally {
              setDeletingExpenseId(null);
            }
          },
        },
      ]
    );
  };

  // Expense Detail / Receipt Viewer
  const closeExpenseDetailModal = () => {
    setSelectedExpense(null);
    setReceiptPreviewUri(null);
    setLoadingReceipt(false);
    setReceiptError('');
  };

  const loadExpenseReceipt = useCallback(async (expense) => {
    if (!expense) return;
    if (expense._localReceiptUri) {
      setReceiptPreviewUri(expense._localReceiptUri);
      setReceiptError('');
      setLoadingReceipt(false);
      return;
    }
    if (!expense.hasReceipt && !expense.receiptUrl) {
      setReceiptPreviewUri(null);
      setReceiptError('');
      setLoadingReceipt(false);
      return;
    }

    setLoadingReceipt(true);
    setReceiptError('');
    try {
      const cacheDir = FileSystem.cacheDirectory || '';
      const localPath = cacheDir ? `${cacheDir}expense_receipt_${expense.id}.jpg` : null;

      if (localPath) {
        const existingInfo = await FileSystem.getInfoAsync(localPath);
        if (existingInfo?.exists && !isOnline) {
          setReceiptPreviewUri(localPath);
          setLoadingReceipt(false);
          return;
        }
      }

      if (!isOnline) {
        setReceiptError('Offline — receipt image not cached locally yet');
        setLoadingReceipt(false);
        return;
      }

      const fullUrl = buildFullUrl(`/api/expenses/${expense.id}/receipt`);
      let token = await getAccessToken();
      const targetUri = localPath || `${FileSystem.documentDirectory}expense_receipt_${expense.id}.jpg`;

      let downloadRes = await FileSystem.downloadAsync(fullUrl, targetUri, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });

      if (downloadRes?.status === 401) {
        const refreshed = await attemptRefresh();
        if (refreshed) {
          token = await getAccessToken();
          downloadRes = await FileSystem.downloadAsync(fullUrl, targetUri, {
            headers: token ? { Authorization: `Bearer ${token}` } : {},
          });
        }
      }

      if (downloadRes && downloadRes.status >= 200 && downloadRes.status < 300) {
        // Append cache-buster timestamp on image URI so replaced receipts reload immediately
        setReceiptPreviewUri(`${downloadRes.uri}?t=${Date.now()}`);
      } else {
        setReceiptError('Could not load receipt image');
      }
    } catch {
      setReceiptError('Could not load receipt image');
    } finally {
      setLoadingReceipt(false);
    }
  }, [isOnline]);

  const handleOpenExpenseDetail = (expense) => {
    setSelectedExpense(expense);
    setReceiptPreviewUri(null);
    setReceiptError('');
    loadExpenseReceipt(expense);
  };

  const handleUploadReceiptForExistingExpense = async (asset) => {
    if (!asset?.uri || !selectedExpense || selectedExpense._isPendingSync) return;
    setUploadingDetailReceipt(true);
    let persistedUri = null;
    try {
      persistedUri = await persistUploadFile(
        asset.uri,
        asset.fileName || 'receipt.jpg',
        asset.mimeType || 'image/jpeg'
      );

      const res = await api.postGroup([
        {
          method: 'POST',
          path: `/api/expenses/${selectedExpense.id}/receipt`,
          requestType: 'multipart',
          entityType: 'expense_receipt_upload',
          label: `Upload receipt: ${selectedExpense.description || selectedExpense.category}`,
          body: {
            __type: 'multipart',
            fileUri: persistedUri,
            fileName: asset.fileName || 'receipt.jpg',
            mimeType: asset.mimeType || 'image/jpeg',
            fieldName: 'file',
            expenseDescription: selectedExpense.description || selectedExpense.category,
          },
        },
      ]);

      if (res.ok) {
        if (res.queued) {
          setSelectedExpense((prev) =>
            prev
              ? {
                  ...prev,
                  hasReceipt: true,
                  _localReceiptUri: persistedUri,
                  _hasPendingReceipt: true,
                }
              : prev
          );
          setReceiptPreviewUri(persistedUri);
          setReceiptError('');
          showToast('Receipt saved offline, will sync', 'success');
        } else {
          await deleteLocalUploadFile(persistedUri);
          const updated = {
            ...selectedExpense,
            hasReceipt: true,
            receiptUrl: res.data?.receiptUrl || selectedExpense.receiptUrl || 'uploaded',
            _localReceiptUri: undefined,
            _hasPendingReceipt: false,
          };
          setSelectedExpense(updated);
          setExpenses((prev) =>
            prev.map((e) => (e.id === selectedExpense.id ? { ...e, hasReceipt: true } : e))
          );
          // Delete old cached image file so loadExpenseReceipt fetches the newly uploaded receipt
          try {
            const cachePath = FileSystem.cacheDirectory
              ? `${FileSystem.cacheDirectory}expense_receipt_${selectedExpense.id}.jpg`
              : null;
            if (cachePath) await FileSystem.deleteAsync(cachePath, { idempotent: true });
          } catch (_) {}
          setReceiptPreviewUri(asset.uri);
          setReceiptError('');
          showToast('Receipt uploaded successfully', 'success');
        }
      } else {
        await deleteLocalUploadFile(persistedUri);
        showToast(api.extractErrorMessage(res.data, res.error || 'Failed to upload receipt'), 'error');
      }
    } catch {
      if (persistedUri) {
        await deleteLocalUploadFile(persistedUri);
      }
      showToast('Failed to upload receipt', 'error');
    } finally {
      setUploadingDetailReceipt(false);
    }
  };

  // -------------------------------------------------------------
  // RENDER HELPERS
  // -------------------------------------------------------------
  const renderDetailField = (label, value, testID) => {
    if (value === null || value === undefined || value === '') return null;
    return (
      <View
        key={label}
        style={[styles.detailGridItem, { backgroundColor: theme.colors.surfaceElevated }]}
      >
        <Text style={[styles.detailGridLabel, { color: theme.colors.textDim }]}>{label}</Text>
        <Text testID={testID} style={[styles.detailGridValue, { color: theme.colors.text }]}>
          {String(value)}
        </Text>
      </View>
    );
  };

  const renderInvoiceItem = ({ item }) => {
    const statusInfo = getInvoiceStatus(item);
    const balance = getInvoiceBalance(item);
    const total = Number(item.total) || 0;
    const paid = Number(item.paidAmount) || 0;
    const itemId = String(item.id || item._id);
    const shortId = itemId.slice(0, 8).toUpperCase();
    const invoicePrefix = listPrefix || '';
    const displayNum = item._isPendingSync
      ? 'Pending sync'
      : item.receiptNumber
      ? `#${item.receiptNumber}`
      : `#${invoicePrefix}${shortId}`;

    const invType = detectInvoiceType(item);
    const typeMeta = INVOICE_TYPE_META[invType] || INVOICE_TYPE_META.general;
    const itemsCount = Array.isArray(item.items) ? item.items.length : 0;

    return (
      <TouchableOpacity
        testID={`invoice-card-${itemId}`}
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
              <Text style={styles.typeEmoji}>{typeMeta.emoji}</Text>
            </View>
            <View style={{ flexShrink: 1 }}>
              <View style={styles.titleChipRow}>
                <Text style={[styles.invoiceNumber, { color: theme.colors.text }]}>
                  {displayNum}
                </Text>
                <View
                  testID={`invoice-type-chip-${itemId}`}
                  style={[styles.typeChip, { backgroundColor: typeMeta.bg }]}
                >
                  <Text style={[styles.typeChipText, { color: typeMeta.text }]} numberOfLines={1}>
                    {typeMeta.label}
                  </Text>
                </View>
              </View>
              <Text style={[styles.invoiceDate, { color: theme.colors.textMuted }]}>
                {formatDate(item.invoiceDate || item.createdAt)}
                {itemsCount > 0 ? ` • ${itemsCount} item${itemsCount !== 1 ? 's' : ''}` : ''}
              </Text>
            </View>
          </View>

          <View style={styles.cardHeaderRight}>
            <Badge label={statusInfo.label} type={statusInfo.type} size="sm" />
            {!item._isPendingSync && canDeleteRecords && (
              <TouchableOpacity
                testID={`invoice-delete-btn-${itemId}`}
                onPress={() => confirmDeleteInvoice(item)}
                disabled={deletingInvoiceId === item.id}
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                style={styles.cardDeleteBtn}
                accessibilityLabel="Delete invoice"
              >
                <Ionicons name="trash-outline" size={16} color={colors.danger} />
              </TouchableOpacity>
            )}
          </View>
        </View>

        <View style={styles.customerRow}>
          <Ionicons
            name="person-outline"
            size={14}
            color={theme.colors.textDim}
            style={{ marginRight: 6 }}
          />
          <Text style={[styles.customerName, { color: theme.colors.text }]} numberOfLines={1}>
            {item.customerName || 'Walk-in Customer'}
          </Text>
          {item.customerPhone ? (
            <Text style={[styles.customerPhone, { color: theme.colors.textDim }]}>
              • {item.customerPhone}
            </Text>
          ) : null}
        </View>

        {item.editReason && !item.editReason.includes('|') ? (
          <Text style={[styles.editReasonSub, { color: theme.colors.textDim }]} numberOfLines={1}>
            {item.editReason}
          </Text>
        ) : null}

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
            <Ionicons
              name="card-outline"
              size={12}
              color={theme.colors.textMuted}
              style={{ marginRight: 4 }}
            />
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
    const itemId = String(item.id || item._id);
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
        testID={`expense-card-${itemId}`}
        activeOpacity={0.8}
        onPress={() => handleOpenExpenseDetail(item)}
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
          <View style={styles.expenseHeaderRight}>
            <View style={{ alignItems: 'flex-end', gap: 4 }}>
              <Text style={[styles.expenseAmount, { color: colors.danger }]}>
                -{formatCurrency(amount)}
              </Text>
              {item._isPendingSync && (
                <Badge label={pendingBadgeLabel} type={pendingBadgeType} size="sm" />
              )}
            </View>
            {!item._isPendingSync && canDeleteRecords && (
              <TouchableOpacity
                testID={`expense-delete-btn-${itemId}`}
                onPress={() => confirmDeleteExpense(item)}
                disabled={deletingExpenseId === item.id}
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                style={styles.cardDeleteBtn}
                accessibilityLabel="Delete expense"
              >
                <Ionicons name="trash-outline" size={16} color={colors.danger} />
              </TouchableOpacity>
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
          {item.reference ? (
            <View style={[styles.pillBadge, { backgroundColor: theme.colors.surfaceElevated }]}>
              <Text style={[styles.pillBadgeText, { color: theme.colors.textMuted }]}>
                Ref: {item.reference}
              </Text>
            </View>
          ) : null}
          {(item.hasReceipt || item._localReceiptUri) ? (
            <View
              testID={`expense-receipt-badge-${itemId}`}
              style={[styles.pillBadge, { backgroundColor: colors.primaryMuted, flexDirection: 'row', alignItems: 'center', gap: 4 }]}
            >
              <Ionicons name="image-outline" size={11} color={colors.primary} />
              <Text style={[styles.pillBadgeText, { color: colors.primary }]}>
                {item._hasPendingReceipt ? 'Receipt (Sync)' : 'Receipt'}
              </Text>
            </View>
          ) : null}
          {item.notes ? (
            <Text style={[styles.expenseNotes, { color: theme.colors.textDim }]} numberOfLines={1}>
              Note: {item.notes}
            </Text>
          ) : null}
        </View>
      </TouchableOpacity>
    );
  };

  const expenseCategoryOptions = useMemo(
    () => expenseCategories.map((c) => ({ label: c, value: c })),
    [expenseCategories]
  );

  const selectedInvoiceType = selectedInvoice ? detectInvoiceType(selectedInvoice) : 'general';
  const selectedInvoiceTypeMeta =
    INVOICE_TYPE_META[selectedInvoiceType] || INVOICE_TYPE_META.general;
  const combinedPaymentHistory = useMemo(
    () => [...pendingPaymentsForSelectedInvoice, ...paymentHistory],
    [pendingPaymentsForSelectedInvoice, paymentHistory]
  );

  const showInvoicesTab = canViewInvoices && !invoicesForbidden;
  const showExpensesTab = canViewExpenses && !expensesForbidden;
  const financeScreenDenied = !canViewInvoices && !canViewExpenses;

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <Header
        title="Finance"
        onOpenDrawer={() => setIsDrawerOpen(true)}
      />

      {/* Segmented Tab Bar */}
      {!financeScreenDenied && (showInvoicesTab || showExpensesTab) && (
        <View
          style={[
            styles.segmentContainer,
            { backgroundColor: theme.colors.surface, borderBottomColor: theme.colors.border },
          ]}
        >
          {showInvoicesTab && (
            <TouchableOpacity
              testID="finance-tab-invoices"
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
              testID="finance-tab-expenses"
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
                {expensesLoaded || pendingExpenses.length > 0
                  ? `Expenses (${allExpenses.length})`
                  : 'Expenses'}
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
          {/* Search bar + Filter toggle */}
          <View style={styles.searchWrapper}>
            <View style={styles.searchFilterRow}>
              <View style={{ flex: 1 }}>
                <Input
                  testID="invoices-search-input"
                  value={invoiceSearch}
                  onChangeText={setInvoiceSearch}
                  placeholder="Search by customer name or receipt #..."
                  leftIcon={<Ionicons name="search" size={18} color={theme.colors.textDim} />}
                  rightIcon={
                    invoiceSearch ? (
                      <TouchableOpacity
                        testID="invoices-search-clear-btn"
                        onPress={() => setInvoiceSearch('')}
                      >
                        <Ionicons name="close-circle" size={18} color={theme.colors.textDim} />
                      </TouchableOpacity>
                    ) : null
                  }
                  containerStyle={{ marginBottom: 0 }}
                />
              </View>
              <TouchableOpacity
                testID="invoices-filters-toggle-btn"
                onPress={() => setIsInvoiceFiltersOpen((v) => !v)}
                style={[
                  styles.filtersToggleBtn,
                  {
                    backgroundColor:
                      isInvoiceFiltersOpen || activeInvoiceFilterCount > 0
                        ? colors.primaryMuted
                        : theme.colors.surfaceElevated,
                    borderColor:
                      isInvoiceFiltersOpen || activeInvoiceFilterCount > 0
                        ? colors.primary
                        : theme.colors.border,
                  },
                ]}
              >
                <Ionicons
                  name="options-outline"
                  size={18}
                  color={
                    isInvoiceFiltersOpen || activeInvoiceFilterCount > 0
                      ? colors.primary
                      : theme.colors.textMuted
                  }
                />
                {activeInvoiceFilterCount > 0 && (
                  <View style={styles.filterBadge}>
                    <Text style={styles.filterBadgeText}>{activeInvoiceFilterCount}</Text>
                  </View>
                )}
              </TouchableOpacity>
            </View>
          </View>

          {/* Expandable Filters: Type, Payment Mode, Date Range */}
          {isInvoiceFiltersOpen && (
            <View
              style={[
                styles.advancedFiltersBox,
                { backgroundColor: theme.colors.card, borderColor: theme.colors.border },
              ]}
            >
              <View style={styles.twoColRow}>
                <View style={{ flex: 1 }}>
                  <SelectField
                    testID="invoice-filter-type"
                    label="Invoice Type"
                    value={invoiceTypeFilter}
                    options={INVOICE_TYPE_OPTIONS}
                    onChange={setInvoiceTypeFilter}
                    containerStyle={{ marginBottom: 10 }}
                  />
                </View>
                <View style={{ flex: 1 }}>
                  <SelectField
                    testID="invoice-filter-payment-mode"
                    label="Payment Mode"
                    value={invoicePaymentModeFilter}
                    options={INVOICE_PAYMENT_MODE_OPTIONS}
                    onChange={setInvoicePaymentModeFilter}
                    containerStyle={{ marginBottom: 10 }}
                  />
                </View>
              </View>

              <View style={styles.twoColRow}>
                <View style={{ flex: 1 }}>
                  <DateField
                    testID="invoice-filter-date-from"
                    label="From Date"
                    value={invoiceDateFrom}
                    onChange={setInvoiceDateFrom}
                    placeholder="Start date"
                    containerStyle={{ marginBottom: 8 }}
                  />
                </View>
                <View style={{ flex: 1 }}>
                  <DateField
                    testID="invoice-filter-date-to"
                    label="To Date"
                    value={invoiceDateTo}
                    onChange={setInvoiceDateTo}
                    placeholder="End date"
                    containerStyle={{ marginBottom: 8 }}
                  />
                </View>
              </View>

              {hasAnyInvoiceFilter && (
                <TouchableOpacity
                  testID="invoices-reset-filters-btn"
                  onPress={resetInvoiceFilters}
                  style={styles.resetFiltersBtn}
                >
                  <Ionicons name="refresh-outline" size={14} color={colors.primary} />
                  <Text style={[styles.resetFiltersText, { color: colors.primary }]}>
                    Reset All Filters
                  </Text>
                </TouchableOpacity>
              )}
            </View>
          )}

          {/* Status Filter Pills */}
          <View style={styles.filterPillsRow}>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.filterScroll}
            >
              {[
                { key: 'ALL', label: `All (${invoiceCounts.all})` },
                { key: 'PAID', label: `Paid (${invoiceCounts.paid})` },
                { key: 'PARTIAL', label: `Partial (${invoiceCounts.partial})` },
                { key: 'PENDING', label: `Pending (${invoiceCounts.pending})` },
              ].map((pill) => {
                const isSelected = invoiceStatusFilter === pill.key;
                return (
                  <TouchableOpacity
                    key={pill.key}
                    testID={`invoice-status-filter-${pill.key.toLowerCase()}`}
                    onPress={() => setInvoiceStatusFilter(pill.key)}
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

          {showingCachedInvoices && (
            <Text
              testID="invoices-cached-note"
              style={[styles.cachedBanner, { color: theme.colors.textDim }]}
            >
              Offline — showing cached invoices
            </Text>
          )}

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
              onEndReached={loadMoreInvoices}
              onEndReachedThreshold={0.3}
              refreshControl={
                <RefreshControl
                  refreshing={refreshing}
                  onRefresh={onRefresh}
                  tintColor={colors.primary}
                  colors={[colors.primary]}
                />
              }
              ListFooterComponent={
                invoiceHasMore ? (
                  <View style={styles.paginationFooter}>
                    <Button
                      testID="invoices-load-more-btn"
                      title={loadingMoreInvoices ? 'Loading...' : 'Load More Invoices'}
                      variant="outline"
                      size="sm"
                      loading={loadingMoreInvoices}
                      onPress={loadMoreInvoices}
                    />
                  </View>
                ) : null
              }
              ListEmptyComponent={
                <View style={styles.emptyContainer}>
                  <Ionicons name="document-text-outline" size={54} color={theme.colors.textDim} />
                  <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>
                    No invoices found
                  </Text>
                  <Text style={[styles.emptySub, { color: theme.colors.textMuted }]}>
                    {hasAnyInvoiceFilter
                      ? 'Try adjusting your search query or filters'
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
          {/* 4 Summary Metric Cards (Total, This Month, Count, Average) */}
          <View style={styles.metricsGrid}>
            <View style={styles.metricsRow}>
              <View
                testID="expense-summary-total"
                style={[
                  styles.metricCard,
                  { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
                ]}
              >
                <View style={styles.metricTop}>
                  <View style={[styles.metricIconWrap, { backgroundColor: `${colors.danger}18` }]}>
                    <Ionicons name="cash-outline" size={15} color={colors.danger} />
                  </View>
                  <Text style={[styles.metricLabel, { color: theme.colors.textMuted }]}>
                    Total Expenses
                  </Text>
                </View>
                <Text style={[styles.metricValue, { color: colors.danger }]} numberOfLines={1}>
                  {formatCurrency(expenseMetrics.totalAll)}
                </Text>
                <Text style={[styles.metricSub, { color: theme.colors.textDim }]}>
                  Today: {formatCurrency(expenseMetrics.todayTotal)}
                </Text>
              </View>

              <View
                testID="expense-summary-month"
                style={[
                  styles.metricCard,
                  { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
                ]}
              >
                <View style={styles.metricTop}>
                  <View style={[styles.metricIconWrap, { backgroundColor: `${colors.warning}18` }]}>
                    <Ionicons name="calendar-outline" size={15} color={colors.warning} />
                  </View>
                  <Text style={[styles.metricLabel, { color: theme.colors.textMuted }]}>
                    This Month
                  </Text>
                </View>
                <Text style={[styles.metricValue, { color: colors.warning }]} numberOfLines={1}>
                  {formatCurrency(expenseMetrics.totalMonth)}
                </Text>
                <Text style={[styles.metricSub, { color: theme.colors.textDim }]}>
                  {expenseMetrics.countMonth} this month
                </Text>
              </View>
            </View>

            <View style={styles.metricsRow}>
              <View
                testID="expense-summary-count"
                style={[
                  styles.metricCard,
                  { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
                ]}
              >
                <View style={styles.metricTop}>
                  <View style={[styles.metricIconWrap, { backgroundColor: `${colors.primary}18` }]}>
                    <Ionicons name="layers-outline" size={15} color={colors.primary} />
                  </View>
                  <Text style={[styles.metricLabel, { color: theme.colors.textMuted }]}>
                    Expense Count
                  </Text>
                </View>
                <Text style={[styles.metricValue, { color: theme.colors.text }]} numberOfLines={1}>
                  {expenseMetrics.totalCount}
                </Text>
                <Text style={[styles.metricSub, { color: theme.colors.textDim }]}>
                  {expenseMetrics.count} loaded
                </Text>
              </View>

              <View
                testID="expense-summary-average"
                style={[
                  styles.metricCard,
                  { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
                ]}
              >
                <View style={styles.metricTop}>
                  <View style={[styles.metricIconWrap, { backgroundColor: `${colors.info}18` }]}>
                    <Ionicons name="analytics-outline" size={15} color={colors.info} />
                  </View>
                  <Text style={[styles.metricLabel, { color: theme.colors.textMuted }]}>
                    Average
                  </Text>
                </View>
                <Text style={[styles.metricValue, { color: colors.info }]} numberOfLines={1}>
                  {formatCurrency(expenseMetrics.average)}
                </Text>
                <Text style={[styles.metricSub, { color: theme.colors.textDim }]}>
                  Per transaction
                </Text>
              </View>
            </View>
          </View>

          {/* Search bar & Add Button */}
          <View style={styles.expenseActionRow}>
            <View style={{ flex: 1, marginRight: canCreateExpense ? 10 : 0 }}>
              <Input
                testID="expenses-search-input"
                value={expenseSearch}
                onChangeText={setExpenseSearch}
                placeholder="Search expenses..."
                leftIcon={<Ionicons name="search" size={18} color={theme.colors.textDim} />}
                rightIcon={
                  expenseSearch ? (
                    <TouchableOpacity
                      testID="expenses-search-clear-btn"
                      onPress={() => setExpenseSearch('')}
                    >
                      <Ionicons name="close-circle" size={18} color={theme.colors.textDim} />
                    </TouchableOpacity>
                  ) : null
                }
                containerStyle={{ marginBottom: 0 }}
              />
            </View>
            {canCreateExpense && (
              <Button
                testID="expenses-add-btn"
                title="Add Expense"
                icon={<Ionicons name="add" size={18} color={colors.white} style={{ marginRight: 4 }} />}
                onPress={() => setIsAddExpenseModalOpen(true)}
                size="md"
              />
            )}
          </View>

          {/* Dynamic Category Filter Pills */}
          <View style={styles.filterPillsRow}>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.filterScroll}
            >
              {['ALL', ...expenseCategories].map((cat) => {
                const isSelected = expenseCategoryFilter.toLowerCase() === cat.toLowerCase();
                return (
                  <TouchableOpacity
                    key={cat}
                    testID={`expense-category-filter-${cat.toLowerCase().replace(/[^a-z0-9]/g, '-')}`}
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

          {showingCachedExpenses && (
            <Text
              testID="expenses-cached-note"
              style={[styles.cachedBanner, { color: theme.colors.textDim }]}
            >
              Offline — showing cached expenses
            </Text>
          )}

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
              onEndReached={loadMoreExpenses}
              onEndReachedThreshold={0.3}
              refreshControl={
                <RefreshControl
                  refreshing={refreshing}
                  onRefresh={onRefresh}
                  tintColor={colors.primary}
                  colors={[colors.primary]}
                />
              }
              ListFooterComponent={
                expenseHasMore ? (
                  <View style={styles.paginationFooter}>
                    <Button
                      testID="expenses-load-more-btn"
                      title={loadingMoreExpenses ? 'Loading...' : 'Load More Expenses'}
                      variant="outline"
                      size="sm"
                      loading={loadingMoreExpenses}
                      onPress={loadMoreExpenses}
                    />
                  </View>
                ) : null
              }
              ListEmptyComponent={
                <View style={styles.emptyContainer}>
                  <Ionicons name="wallet-outline" size={54} color={theme.colors.textDim} />
                  <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>
                    No expenses recorded
                  </Text>
                  <Text style={[styles.emptySub, { color: theme.colors.textMuted }]}>
                    {canCreateExpense
                      ? 'Tap "Add Expense" to log gym rent, utilities, maintenance, or staff salaries.'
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
            : 'Invoice Details'
        }
        subtitle={selectedInvoice?.customerName || invoiceMember?.Name || 'Walk-in Customer'}
      >
        {selectedInvoice && (
          <View style={styles.modalBody}>
            {/* Type Chip + Status Row */}
            <View style={styles.detailHeaderRow}>
              <View
                testID="invoice-detail-type-chip"
                style={[styles.typeChipLg, { backgroundColor: selectedInvoiceTypeMeta.bg }]}
              >
                <Text style={[styles.typeChipLgText, { color: selectedInvoiceTypeMeta.text }]}>
                  {selectedInvoiceTypeMeta.label}
                </Text>
              </View>
              <Badge
                label={getInvoiceStatus(selectedInvoice).label}
                type={getInvoiceStatus(selectedInvoice).type}
                size="md"
              />
            </View>

            {/* Customer / Avatar Card */}
            <View style={[styles.customerBanner, { backgroundColor: theme.colors.surfaceElevated }]}>
              {invoiceMember?.imageUrl ? (
                <Image
                  source={{ uri: invoiceMember.imageUrl }}
                  style={styles.memberAvatar}
                  resizeMode="cover"
                />
              ) : (
                <View style={[styles.memberAvatarPlaceholder, { backgroundColor: colors.primaryMuted }]}>
                  <Ionicons name="person" size={22} color={colors.primary} />
                </View>
              )}
              <View style={{ flex: 1 }}>
                <Text style={[styles.customerBannerName, { color: theme.colors.text }]}>
                  {selectedInvoice.customerName || invoiceMember?.Name || '—'}
                </Text>
                <Text style={[styles.customerBannerSub, { color: theme.colors.textMuted }]}>
                  {formatDateTime(selectedInvoice.invoiceDate || selectedInvoice.createdAt)}
                </Text>
                {selectedInvoice.customerPhone && !invoiceMember ? (
                  <Text style={[styles.customerBannerSub, { color: theme.colors.textDim }]}>
                    Phone: {selectedInvoice.customerPhone}
                  </Text>
                ) : null}
              </View>
            </View>

            {/* Member Details (when member invoice) */}
            {selectedInvoice.memberId ? (
              loadingInvoiceMember ? (
                <View style={styles.inlineLoader}>
                  <ActivityIndicator size="small" color={colors.primary} />
                  <Text style={[styles.inlineLoaderText, { color: theme.colors.textMuted }]}>
                    Loading member details...
                  </Text>
                </View>
              ) : invoiceMember ? (
                <View style={{ marginBottom: 16 }}>
                  <Text style={[styles.sectionHeading, { color: theme.colors.text }]}>
                    Personal Information
                  </Text>
                  <View style={styles.detailGrid}>
                    {renderDetailField('Full Name', invoiceMember.Name)}
                    {renderDetailField('Client ID', invoiceMember.MembershipReceiptnumber)}
                    {renderDetailField('Gender', formatGender(invoiceMember.Gender))}
                    {renderDetailField('Age', invoiceMember.Age ? `${invoiceMember.Age} yrs` : null)}
                    {renderDetailField(
                      'Height / Weight',
                      invoiceMember.height || invoiceMember.weight
                        ? `${invoiceMember.height || '—'} ft / ${invoiceMember.weight || '—'} kg`
                        : null
                    )}
                    {renderDetailField('Mobile', invoiceMember.Mobile)}
                    {renderDetailField('WhatsApp', invoiceMember.Whatsapp)}
                    {renderDetailField('Aadhaar', invoiceMember.Aadhaar)}
                    {renderDetailField('Address', invoiceMember.Address)}
                    {renderDetailField('Remark', invoiceMember.Remark)}
                  </View>

                  <Text style={[styles.sectionHeading, { color: theme.colors.text, marginTop: 12 }]}>
                    Membership Plan
                  </Text>
                  <View style={styles.detailGrid}>
                    {renderDetailField('Plan Type', invoiceMember.PlanType)}
                    {renderDetailField('Duration', invoiceMember.PlanPeriod)}
                    {renderDetailField('Join Date', invoiceMember.DateOfJoining)}
                    {(selectedInvoiceType === 're-admission' || selectedInvoiceType === 'renewal') &&
                      renderDetailField(
                        selectedInvoiceType === 'renewal' ? 'Renewed On' : 'Re-Join Date',
                        invoiceMember.DateOfReJoin || invoiceMember.LastPaymentDate
                      )}
                    {renderDetailField('Last Payment Date', invoiceMember.LastPaymentDate)}
                    {renderDetailField('Expiry Date', invoiceMember.MembershipExpiryDate)}
                    {renderDetailField('Next Due Date', invoiceMember.NextDuedate)}
                    {renderDetailField('Renewal Receipt #', invoiceMember.RenewalReceiptNumber)}
                    {renderDetailField('Membership Status', invoiceMember.computed_status)}
                  </View>
                </View>
              ) : (
                <Text style={[styles.mutedNote, { color: theme.colors.textDim }]}>
                  Could not load member details.
                </Text>
              )
            ) : null}

            {/* Payment Summary Card */}
            <Text style={[styles.sectionHeading, { color: theme.colors.text }]}>
              Payment Summary
            </Text>
            <View style={[styles.modalCard, { backgroundColor: theme.colors.surfaceElevated }]}>
              {selectedInvoice.subTotal !== undefined &&
                selectedInvoice.subTotal !== null &&
                Number(selectedInvoice.subTotal) !== Number(selectedInvoice.total) && (
                  <View style={styles.modalCardRow}>
                    <Text style={[styles.modalLabel, { color: theme.colors.textMuted }]}>Subtotal</Text>
                    <Text
                      testID="invoice-detail-subtotal"
                      style={[styles.modalValue, { color: theme.colors.text }]}
                    >
                      {formatCurrency(selectedInvoice.subTotal)}
                    </Text>
                  </View>
                )}

              {Number(selectedInvoice.tax) > 0 && (
                <View style={styles.modalCardRow}>
                  <Text style={[styles.modalLabel, { color: theme.colors.textMuted }]}>Tax</Text>
                  <Text
                    testID="invoice-detail-tax"
                    style={[styles.modalValue, { color: theme.colors.text }]}
                  >
                    {formatCurrency(selectedInvoice.tax)}
                  </Text>
                </View>
              )}

              {Number(selectedInvoice.discount) > 0 && (
                <View style={styles.modalCardRow}>
                  <Text style={[styles.modalLabel, { color: theme.colors.textMuted }]}>Discount</Text>
                  <Text
                    testID="invoice-detail-discount"
                    style={[styles.modalValue, { color: colors.success }]}
                  >
                    -{formatCurrency(selectedInvoice.discount)}
                  </Text>
                </View>
              )}

              <View style={styles.modalCardRow}>
                <Text style={[styles.modalLabel, { color: theme.colors.textMuted }]}>Total Amount</Text>
                <Text style={[styles.modalValueBold, { color: theme.colors.text }]}>
                  {formatCurrency(selectedInvoice.total)}
                </Text>
              </View>

              {includedGst(selectedInvoice, selectedInvoice.total) && (
                <View style={styles.modalCardRow}>
                  <Text style={[styles.modalLabel, { color: theme.colors.textMuted }]}>
                    {includedGst(selectedInvoice, selectedInvoice.total).label}
                  </Text>
                  <Text
                    testID="invoice-detail-gst"
                    style={[styles.modalValue, { color: theme.colors.text }]}
                  >
                    {formatCurrency(includedGst(selectedInvoice, selectedInvoice.total).amount)}
                  </Text>
                </View>
              )}

              <View style={styles.modalCardRow}>
                <Text style={[styles.modalLabel, { color: theme.colors.textMuted }]}>Payment Mode</Text>
                <Text
                  testID="invoice-detail-payment-mode"
                  style={[styles.modalValue, { color: theme.colors.text }]}
                >
                  {selectedInvoice.paymentMode || '—'}
                </Text>
              </View>

              <View style={styles.modalCardRow}>
                <Text style={[styles.modalLabel, { color: theme.colors.textMuted }]}>Amount Paid</Text>
                <Text style={[styles.modalValueBold, { color: colors.success }]}>
                  {formatCurrency(selectedInvoice.paidAmount ?? selectedInvoice.total)}
                </Text>
              </View>

              <View style={[styles.modalCardRow, { borderBottomWidth: 0 }]}>
                <Text style={[styles.modalLabel, { color: theme.colors.textMuted }]}>
                  Outstanding Balance
                </Text>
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

              {getInvoiceStatus(selectedInvoice).key === 'PARTIAL' && (
                <View style={[styles.partialNotice, { backgroundColor: colors.warningBg }]}>
                  <Ionicons name="time-outline" size={14} color={colors.warning} />
                  <Text style={[styles.partialNoticeText, { color: colors.warning }]}>
                    Partial payment — {formatCurrency(getInvoiceBalance(selectedInvoice))} still due
                  </Text>
                </View>
              )}
            </View>

            {/* Line Items Breakdown */}
            <Text style={[styles.sectionHeading, { color: theme.colors.text }]}>
              Bill Items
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

            {/* Payment History */}
            <Text style={[styles.sectionHeading, { color: theme.colors.text }]}>
              Payment History
            </Text>
            {loadingPaymentHistory ? (
              <View style={styles.inlineLoader}>
                <ActivityIndicator size="small" color={colors.primary} />
                <Text style={[styles.inlineLoaderText, { color: theme.colors.textMuted }]}>
                  Loading payment history...
                </Text>
              </View>
            ) : combinedPaymentHistory.length > 0 ? (
              <View style={{ gap: 8, marginBottom: 16 }}>
                {combinedPaymentHistory.map((pl, idx) => (
                  <View
                    key={pl.id || idx}
                    testID={`payment-history-row-${idx}`}
                    style={[
                      styles.historyRow,
                      {
                        backgroundColor: theme.colors.surfaceElevated,
                        borderColor: pl._isPendingSync ? 'rgba(245, 158, 11, 0.4)' : theme.colors.border,
                      },
                    ]}
                  >
                    <View style={{ flex: 1 }}>
                      <Text style={[styles.historyTitle, { color: theme.colors.text }]}>
                        {pl._isPendingSync ? 'Pending Sync Payment' : 'Logged Payment'} •{' '}
                        {pl.paymentMode || 'CASH'}
                      </Text>
                      <Text style={[styles.historySub, { color: theme.colors.textDim }]}>
                        {formatDateTime(pl.createdAt || pl.date)}
                        {pl.recordedBy ? ` • by ${pl.recordedBy}` : ''}
                      </Text>
                      {pl.notes ? (
                        <Text style={[styles.historyNotes, { color: theme.colors.textMuted }]}>
                          {pl.notes}
                        </Text>
                      ) : null}
                    </View>
                    <Text style={[styles.historyAmount, { color: colors.success }]}>
                      +{formatCurrency(pl.amount)}
                      {pl.discount > 0 ? `\nDiscount ${formatCurrency(pl.discount)}` : ''}
                    </Text>
                  </View>
                ))}
              </View>
            ) : (
              <Text style={[styles.mutedNote, { color: theme.colors.textDim }]}>
                No payment transactions recorded yet.
              </Text>
            )}

            {/* Collect Payment Form (if balance > 0) */}
            {getPayableBalance(selectedInvoice) > 0 ? (
              <View style={styles.collectPaymentBox}>
                <View style={styles.collectHeader}>
                  <Ionicons
                    name="card-outline"
                    size={18}
                    color={colors.primary}
                    style={{ marginRight: 6 }}
                  />
                  <Text style={[styles.sectionHeading, { color: theme.colors.text, marginBottom: 0 }]}>
                    Collect Payment / Pay Balance
                  </Text>
                </View>

                <Input
                  testID="invoice-pay-amount-input"
                  label="Payment Amount (₹)"
                  value={payAmount}
                  onChangeText={setPayAmount}
                  placeholder={`Max: ${getPayableBalance(selectedInvoice)}`}
                  keyboardType="numeric"
                  required
                />

                <View style={styles.quickChipsRow}>
                  <TouchableOpacity
                    testID="invoice-pay-full-chip"
                    onPress={() =>
                      setPayAmount(
                        String(
                          roundMoney(
                            Math.max(
                              0,
                              getPayableBalance(selectedInvoice) - (parseFloat(payDiscount) || 0)
                            )
                          )
                        )
                      )
                    }
                    style={[styles.quickChip, { backgroundColor: colors.primaryMuted }]}
                  >
                    <Text style={[styles.quickChipText, { color: colors.primary }]}>
                      Full Balance ({formatCurrency(getPayableBalance(selectedInvoice))})
                    </Text>
                  </TouchableOpacity>
                  {getPayableBalance(selectedInvoice) > 100 && (
                    <TouchableOpacity
                      testID="invoice-pay-half-chip"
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

                <Input
                  testID="pay-discount-input"
                  label="Discount (₹)"
                  value={payDiscount}
                  onChangeText={setPayDiscount}
                  placeholder="0"
                  keyboardType="numeric"
                />
                <MoneySummary
                  testID="pay-money-summary"
                  rows={duePaymentRows(
                    checkDuePayment({
                      due: getPayableBalance(selectedInvoice),
                      amountText: payAmount,
                      discountText: payDiscount,
                    })
                  )}
                />

                <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>Payment Mode</Text>
                <View style={styles.modeRow}>
                  {PAYMENT_MODES.map((mode) => {
                    const isSel = payMode === mode;
                    return (
                      <TouchableOpacity
                        key={mode}
                        testID={`invoice-pay-mode-${mode.toLowerCase()}`}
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
                  testID="invoice-pay-notes-input"
                  label="Notes (Optional)"
                  value={payNotes}
                  onChangeText={setPayNotes}
                  placeholder="e.g. Part payment via GPay"
                  containerStyle={{ marginTop: 8 }}
                />

                <Button
                  testID="invoice-confirm-payment-btn"
                  title="Confirm Payment"
                  onPress={handleCollectPayment}
                  loading={isSubmittingPayment}
                  style={{ marginTop: 12 }}
                />
              </View>
            ) : (
              <View style={[styles.fullyPaidBadge, { backgroundColor: colors.successBg }]}>
                <Ionicons
                  name="checkmark-circle"
                  size={20}
                  color={colors.success}
                  style={{ marginRight: 6 }}
                />
                <Text style={[styles.fullyPaidText, { color: colors.success }]}>
                  This invoice is fully settled.
                </Text>
              </View>
            )}

            {/* Print/Share PDF & WhatsApp Buttons */}
            {generatingPdf && (
              <View testID="invoice-pdf-loading-indicator" style={styles.inlineLoader}>
                <ActivityIndicator size="small" color={colors.primary} />
                <Text style={[styles.inlineLoaderText, { color: theme.colors.textMuted }]}>
                  Generating PDF...
                </Text>
              </View>
            )}
            {pdfError ? (
              <Text
                testID="invoice-pdf-error"
                style={{ color: colors.danger, fontSize: 13, fontWeight: '600', marginBottom: 8 }}
              >
                {pdfError}
              </Text>
            ) : null}
            {/* Round icon buttons: download/share PDF, WhatsApp, delete, close */}
            <View style={styles.iconActionsRow}>
              <TouchableOpacity
                testID="invoice-detail-pdf-btn"
                accessibilityRole="button"
                accessibilityLabel="Download or share PDF"
                disabled={generatingPdf}
                onPress={handlePrintOrSharePdf}
                style={[styles.iconCircleBtn, { borderColor: theme.colors.cardBorder, backgroundColor: theme.colors.card }]}
              >
                {generatingPdf ? (
                  <ActivityIndicator size="small" color={theme.colors.text} />
                ) : (
                  <Ionicons name="download-outline" size={22} color={theme.colors.text} />
                )}
              </TouchableOpacity>
              <TouchableOpacity
                testID="invoice-detail-whatsapp-btn"
                accessibilityRole="button"
                accessibilityLabel="Send on WhatsApp"
                disabled={sharingWhatsApp}
                onPress={handleWhatsAppShare}
                style={[styles.iconCircleBtn, { backgroundColor: '#25D366', borderColor: '#25D366' }]}
              >
                {sharingWhatsApp ? (
                  <ActivityIndicator size="small" color={colors.white} />
                ) : (
                  <Ionicons name="logo-whatsapp" size={22} color={colors.white} />
                )}
              </TouchableOpacity>
              {canDeleteRecords && (
                <TouchableOpacity
                  testID="invoice-detail-delete-btn"
                  accessibilityRole="button"
                  accessibilityLabel="Delete invoice"
                  disabled={deletingInvoiceId === selectedInvoice.id}
                  onPress={() => confirmDeleteInvoice(selectedInvoice)}
                  style={[styles.iconCircleBtn, { backgroundColor: colors.danger, borderColor: colors.danger }]}
                >
                  {deletingInvoiceId === selectedInvoice.id ? (
                    <ActivityIndicator size="small" color={colors.white} />
                  ) : (
                    <Ionicons name="trash-outline" size={22} color={colors.white} />
                  )}
                </TouchableOpacity>
              )}
              <TouchableOpacity
                testID="invoice-detail-close-btn"
                accessibilityRole="button"
                accessibilityLabel="Close"
                onPress={() => confirmCloseModal(isPayDirty, closeInvoiceModal)}
                style={[styles.iconCircleBtn, { borderColor: theme.colors.cardBorder, backgroundColor: theme.colors.card }]}
              >
                <Ionicons name="close" size={22} color={theme.colors.text} />
              </TouchableOpacity>
            </View>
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
          <SelectField
            testID="expense-category-select"
            label="Category"
            value={expenseForm.category}
            options={expenseCategoryOptions}
            onChange={(val) => setExpenseField('category', val)}
            required
          />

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
          />

          <DateField
            testID="expense-date-field"
            label="Date"
            value={expenseForm.date}
            onChange={(val) => setExpenseField('date', val)}
            required
          />

          {/* Payment Mode Selector */}
          <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>Payment Mode</Text>
          <View style={styles.modeRow}>
            {PAYMENT_MODES.map((mode) => {
              const isSel = expenseForm.paymentMode === mode;
              return (
                <TouchableOpacity
                  key={mode}
                  testID={`expense-payment-mode-${mode.toLowerCase()}`}
                  onPress={() => setExpenseField('paymentMode', mode)}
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
            testID="expense-reference-input"
            label="Reference / Invoice No"
            value={expenseForm.reference}
            onChangeText={(txt) => setExpenseField('reference', txt.slice(0, 50))}
            placeholder="Optional reference (max 50 chars)"
            containerStyle={{ marginTop: 6 }}
          />

          <Input
            testID="expense-notes-input"
            label="Notes (Optional)"
            value={expenseForm.notes}
            onChangeText={(txt) => setExpenseField('notes', txt.slice(0, 200))}
            placeholder="Additional notes..."
            multiline
            numberOfLines={2}
          />

          <PhotoPicker
            testID="expense-receipt-picker"
            label="Receipt Image (Optional)"
            value={pickedReceipt?.uri || null}
            onChange={setPickedReceipt}
            onRemove={() => setPickedReceipt(null)}
          />

          <View style={styles.modalActionsRow}>
            <Button
              testID="expense-cancel-btn"
              title="Cancel"
              variant="outline"
              onPress={() => confirmCloseModal(isExpenseDirty, closeExpenseModal)}
              style={{ flex: 1, marginRight: 8 }}
            />
            <Button
              testID="expense-save-btn"
              title="Save Expense"
              onPress={handleCreateExpense}
              loading={isSubmittingExpense}
              style={{ flex: 1.4 }}
            />
          </View>
        </View>
      </Modal>

      {/* ------------------------------------------------------------- */}
      {/* EXPENSE DETAIL & RECEIPT MODAL */}
      {/* ------------------------------------------------------------- */}
      <Modal
        visible={!!selectedExpense}
        onClose={closeExpenseDetailModal}
        isDirty={false}
        title={selectedExpense?.category || 'Expense Details'}
        subtitle={selectedExpense ? formatDate(selectedExpense.date) : ''}
      >
        {selectedExpense && (
          <View style={styles.modalBody}>
            {selectedExpense._isPendingSync && (
              <View style={[styles.partialNotice, { backgroundColor: colors.warningBg, marginBottom: 12 }]}>
                <Ionicons name="cloud-upload-outline" size={16} color={colors.warning} />
                <Text style={[styles.partialNoticeText, { color: colors.warning, flex: 1 }]}>
                  Waiting to sync to server
                </Text>
                <TouchableOpacity
                  testID="expense-detail-sync-queue-btn"
                  onPress={() => {
                    closeExpenseDetailModal();
                    navigation?.navigate?.('SyncStatus');
                  }}
                >
                  <Text style={{ color: colors.primary, fontWeight: '700', fontSize: 12 }}>
                    Sync Queue
                  </Text>
                </TouchableOpacity>
              </View>
            )}

            <View style={[styles.modalCard, { backgroundColor: theme.colors.surfaceElevated }]}>
              <View style={styles.modalCardRow}>
                <Text style={[styles.modalLabel, { color: theme.colors.textMuted }]}>Amount</Text>
                <Text style={[styles.modalValueBold, { color: colors.danger }]}>
                  -{formatCurrency(selectedExpense.amount)}
                </Text>
              </View>
              <View style={styles.modalCardRow}>
                <Text style={[styles.modalLabel, { color: theme.colors.textMuted }]}>Category</Text>
                <Text style={[styles.modalValue, { color: theme.colors.text }]}>
                  {selectedExpense.category || 'Other'}
                </Text>
              </View>
              <View style={styles.modalCardRow}>
                <Text style={[styles.modalLabel, { color: theme.colors.textMuted }]}>Date</Text>
                <Text style={[styles.modalValue, { color: theme.colors.text }]}>
                  {formatDate(selectedExpense.date)}
                </Text>
              </View>
              <View style={styles.modalCardRow}>
                <Text style={[styles.modalLabel, { color: theme.colors.textMuted }]}>Payment Mode</Text>
                <Text style={[styles.modalValue, { color: theme.colors.text }]}>
                  {selectedExpense.paymentMode || 'CASH'}
                </Text>
              </View>
              {selectedExpense.description ? (
                <View style={styles.modalCardRow}>
                  <Text style={[styles.modalLabel, { color: theme.colors.textMuted }]}>
                    Description
                  </Text>
                  <Text
                    style={[styles.modalValue, { color: theme.colors.text, flex: 1, textAlign: 'right', marginLeft: 12 }]}
                  >
                    {selectedExpense.description}
                  </Text>
                </View>
              ) : null}
              {selectedExpense.reference ? (
                <View style={styles.modalCardRow}>
                  <Text style={[styles.modalLabel, { color: theme.colors.textMuted }]}>Reference</Text>
                  <Text
                    testID="expense-detail-reference"
                    style={[styles.modalValue, { color: theme.colors.text }]}
                  >
                    {selectedExpense.reference}
                  </Text>
                </View>
              ) : null}
              {selectedExpense.notes ? (
                <View style={[styles.modalCardRow, { borderBottomWidth: 0 }]}>
                  <Text style={[styles.modalLabel, { color: theme.colors.textMuted }]}>Notes</Text>
                  <Text
                    style={[styles.modalValue, { color: theme.colors.text, flex: 1, textAlign: 'right', marginLeft: 12 }]}
                  >
                    {selectedExpense.notes}
                  </Text>
                </View>
              ) : null}
            </View>

            {/* Receipt Viewer & Upload */}
            <Text style={[styles.sectionHeading, { color: theme.colors.text }]}>
              Receipt Image
            </Text>
            {loadingReceipt ? (
              <View style={styles.inlineLoader}>
                <ActivityIndicator size="small" color={colors.primary} />
                <Text style={[styles.inlineLoaderText, { color: theme.colors.textMuted }]}>
                  Loading receipt...
                </Text>
              </View>
            ) : receiptPreviewUri ? (
              <View
                style={[
                  styles.receiptPreviewContainer,
                  { backgroundColor: theme.colors.surfaceElevated, borderColor: theme.colors.border },
                ]}
              >
                <Image
                  testID="expense-detail-receipt-image"
                  source={{ uri: receiptPreviewUri }}
                  style={styles.receiptPreviewImage}
                  resizeMode="contain"
                />
                {selectedExpense._hasPendingReceipt && (
                  <Text style={[styles.mutedNote, { color: colors.warning, marginTop: 6, marginBottom: 0 }]}>
                    Receipt queued offline — will upload on sync
                  </Text>
                )}
              </View>
            ) : receiptError ? (
              <Text style={[styles.mutedNote, { color: theme.colors.textDim }]}>
                {receiptError}
              </Text>
            ) : (
              <Text style={[styles.mutedNote, { color: theme.colors.textDim }]}>
                No receipt attached to this expense.
              </Text>
            )}

            {!selectedExpense._isPendingSync && canCreateExpense && (
              <PhotoPicker
                testID="expense-detail-receipt-picker"
                label={
                  selectedExpense.hasReceipt || receiptPreviewUri
                    ? 'Replace Receipt Image'
                    : 'Attach Receipt Image'
                }
                value={null}
                loading={uploadingDetailReceipt}
                onChange={handleUploadReceiptForExistingExpense}
              />
            )}

            <View style={styles.modalActionsRow}>
              {!selectedExpense._isPendingSync && canDeleteRecords && (
                <Button
                  testID="expense-detail-delete-btn"
                  title="Delete"
                  variant="danger"
                  loading={deletingExpenseId === selectedExpense.id}
                  onPress={() => confirmDeleteExpense(selectedExpense)}
                  icon={<Ionicons name="trash-outline" size={16} color={colors.white} />}
                  style={{ flex: 1, marginRight: 8 }}
                />
              )}
              <Button
                testID="expense-detail-close-btn"
                title="Close"
                variant="outline"
                onPress={closeExpenseDetailModal}
                style={{ flex: 1 }}
              />
            </View>
          </View>
        )}
      </Modal>

      {activeTab === 'expenses' && showExpensesTab && canCreateExpense && (
        <TouchableOpacity
          testID="finance-add-expense-header-btn"
          onPress={() => setIsAddExpenseModalOpen(true)}
          style={styles.fabAddBtn}
          activeOpacity={0.85}
          accessibilityLabel="Add Expense"
        >
          <Ionicons name="add" size={26} color={colors.white} />
        </TouchableOpacity>
      )}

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
    paddingBottom: 8,
  },
  searchFilterRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  filtersToggleBtn: {
    width: 46,
    height: 46,
    borderRadius: 12,
    borderWidth: 1.2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  filterBadge: {
    position: 'absolute',
    top: -4,
    right: -4,
    minWidth: 17,
    height: 17,
    borderRadius: 9,
    backgroundColor: colors.primary,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 4,
  },
  filterBadgeText: {
    color: colors.white,
    fontSize: 10,
    fontWeight: '700',
  },
  advancedFiltersBox: {
    marginHorizontal: 16,
    marginBottom: 8,
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
  },
  twoColRow: {
    flexDirection: 'row',
    gap: 10,
  },
  resetFiltersBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingTop: 4,
  },
  resetFiltersText: {
    fontSize: 12,
    fontWeight: '700',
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
  cachedBanner: {
    fontSize: 11,
    textAlign: 'center',
    marginBottom: 4,
  },
  listPadding: {
    paddingHorizontal: 16,
    paddingBottom: 32,
    paddingTop: 4,
  },
  paginationFooter: {
    paddingVertical: 12,
    alignItems: 'center',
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
    flex: 1,
    marginRight: 8,
  },
  cardHeaderRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  cardDeleteBtn: {
    padding: 6,
    borderRadius: 8,
    backgroundColor: colors.dangerBg,
  },
  iconCircle: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: colors.primaryMuted,
    alignItems: 'center',
    justifyContent: 'center',
  },
  typeEmoji: {
    fontSize: 17,
  },
  titleChipRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  invoiceNumber: {
    fontSize: 15,
    fontWeight: '700',
  },
  typeChip: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
  },
  typeChipText: {
    fontSize: 10,
    fontWeight: '700',
  },
  typeChipLg: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
  },
  typeChipLgText: {
    fontSize: 12,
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
  editReasonSub: {
    fontSize: 11,
    marginTop: 3,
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
  expenseHeaderRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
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
    flexWrap: 'wrap',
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
  // Metrics Grid
  metricsGrid: {
    paddingHorizontal: 16,
    paddingTop: 12,
    gap: 10,
  },
  metricsRow: {
    flexDirection: 'row',
    gap: 10,
  },
  metricCard: {
    flex: 1,
    borderRadius: 14,
    borderWidth: 1,
    padding: 11,
  },
  metricTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  metricIconWrap: {
    width: 24,
    height: 24,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  metricLabel: {
    fontSize: 11,
    fontWeight: '600',
  },
  metricValue: {
    fontSize: 17,
    fontWeight: '800',
    marginTop: 5,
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
  detailHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 12,
  },
  customerBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 12,
    borderRadius: 12,
    marginBottom: 16,
  },
  memberAvatar: {
    width: 48,
    height: 48,
    borderRadius: 12,
  },
  memberAvatarPlaceholder: {
    width: 48,
    height: 48,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  customerBannerName: {
    fontSize: 16,
    fontWeight: '700',
  },
  customerBannerSub: {
    fontSize: 12,
    marginTop: 2,
  },
  detailGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  detailGridItem: {
    width: '48%',
    borderRadius: 10,
    padding: 10,
  },
  detailGridLabel: {
    fontSize: 10,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.4,
  },
  detailGridValue: {
    fontSize: 13,
    fontWeight: '600',
    marginTop: 3,
  },
  inlineLoader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 14,
    gap: 8,
  },
  inlineLoaderText: {
    fontSize: 13,
  },
  mutedNote: {
    fontSize: 12,
    fontStyle: 'italic',
    marginBottom: 14,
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
  partialNotice: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    padding: 10,
    borderRadius: 8,
    marginTop: 8,
  },
  partialNoticeText: {
    fontSize: 12,
    fontWeight: '600',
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
  historyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 10,
    borderRadius: 10,
    borderWidth: 1,
  },
  historyTitle: {
    fontSize: 13,
    fontWeight: '600',
  },
  historySub: {
    fontSize: 11,
    marginTop: 2,
  },
  historyNotes: {
    fontSize: 11,
    marginTop: 2,
  },
  historyAmount: {
    fontSize: 14,
    fontWeight: '700',
    marginLeft: 10,
  },
  collectPaymentBox: {
    marginTop: 4,
    marginBottom: 12,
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
  iconActionsRow: {
    flexDirection: 'row',
    justifyContent: 'center',
    gap: 18,
    marginTop: 12,
  },
  iconCircleBtn: {
    width: 52,
    height: 52,
    borderRadius: 26,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  shareActionsRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 8,
  },
  modalActionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 12,
  },
  receiptPreviewContainer: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 10,
    marginBottom: 16,
    alignItems: 'center',
  },
  receiptPreviewImage: {
    width: '100%',
    height: 240,
    borderRadius: 8,
  },
});
