import React, { useState, useEffect, useCallback, useRef } from 'react';
import { View, Alert, BackHandler, Platform, StyleSheet } from 'react-native';
import { useTheme } from '../../context/ThemeContext';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { useSync } from '../../context/SyncContext';
import { api, isDeviceOnline } from '../../services/api';
import { generateUuid } from '../../services/outbox';
import Header from '../../components/Header';
import MobileDrawer from '../../components/MobileDrawer';
import AccessDenied from '../../components/AccessDenied';
import KhataCustomerList from './KhataCustomerList';
import KhataCustomerDetail from './KhataCustomerDetail';
import { CustomerFormModal, EntryFormModal } from './KhataModals';
import {
  extractServerError,
  filterCachedCustomers,
  loadKhataCache,
  mergeUniqueById,
  saveKhataCache,
  todayIso,
} from './khataHelpers';

const OFFLINE_WRITE_MSG = 'You need internet for this.';
const UNCONFIRMED_WRITE_MSG = 'Not confirmed. Check the list before you try again.';
const EMPTY_CUSTOMER_FORM = () => ({ name: '', phone: '', notes: '' });
const EMPTY_ENTRY_FORM = (entryType = 'GAVE') => ({
  entryType,
  amount: '',
  entryDate: todayIso(),
  paymentMode: 'CASH',
  note: '',
});

export default function KhataScreen({ navigation }) {
  const { theme } = useTheme();
  const { userRole, gymId } = useAuth();
  const { showToast } = useToast();
  const { isOnline } = useSync();

  const canViewKhata = userRole === 'OWNER' || userRole === 'MANAGER';
  const isOwner = userRole === 'OWNER';

  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [forbidden, setForbidden] = useState(!canViewKhata);
  const [forbiddenDetail, setForbiddenDetail] = useState('');

  // List state
  const [loading, setLoading] = useState(canViewKhata);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [listError, setListError] = useState('');
  const [showingCache, setShowingCache] = useState(false);
  const [hasLoadedList, setHasLoadedList] = useState(false);
  const [customers, setCustomers] = useState([]);
  const [totals, setTotals] = useState({ youWillGet: '0.00', youWillGive: '0.00' });
  const [totalCount, setTotalCount] = useState(0);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [searchInput, setSearchInput] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const [filter, setFilter] = useState('all');

  // Detail state
  const [selectedCustomer, setSelectedCustomer] = useState(null);
  const [activeTab, setActiveTab] = useState('entries');
  const [entries, setEntries] = useState([]);
  const [entriesLoading, setEntriesLoading] = useState(false);
  const [entriesLoadingMore, setEntriesLoadingMore] = useState(false);
  const [entriesError, setEntriesError] = useState('');
  const [entriesPage, setEntriesPage] = useState(1);
  const [entriesHasMore, setEntriesHasMore] = useState(false);

  const [sales, setSales] = useState([]);
  const [salesLoading, setSalesLoading] = useState(false);
  const [salesLoadingMore, setSalesLoadingMore] = useState(false);
  const [salesError, setSalesError] = useState('');
  const [salesPage, setSalesPage] = useState(1);
  const [salesHasMore, setSalesHasMore] = useState(false);

  // Customer modal state
  const [customerModalOpen, setCustomerModalOpen] = useState(false);
  const [editingCustomer, setEditingCustomer] = useState(null);
  const [customerForm, setCustomerForm] = useState(EMPTY_CUSTOMER_FORM);
  const [customerFormSnapshot, setCustomerFormSnapshot] = useState(EMPTY_CUSTOMER_FORM);
  const [customerFormError, setCustomerFormError] = useState('');
  const [savingCustomer, setSavingCustomer] = useState(false);

  // Entry modal state
  const [entryModalOpen, setEntryModalOpen] = useState(false);
  const [editingEntry, setEditingEntry] = useState(null);
  const [entryForm, setEntryForm] = useState(() => EMPTY_ENTRY_FORM('GAVE'));
  const [entryFormSnapshot, setEntryFormSnapshot] = useState(() => EMPTY_ENTRY_FORM('GAVE'));
  const [entryFormError, setEntryFormError] = useState('');
  const [savingEntry, setSavingEntry] = useState(false);

  // Guards for stale responses, double taps, and idempotency keys
  const openCustomerIdRef = useRef(null);
  const listReqIdRef = useRef(0);
  const detailReqIdRef = useRef(0);
  const entriesReqIdRef = useRef(0);
  const salesReqIdRef = useRef(0);
  const customerIdemKeyRef = useRef('');
  const entryIdemKeyRef = useRef('');
  const savingCustomerRef = useRef(false);
  const savingEntryRef = useRef(false);
  const deletingRef = useRef(false);

  useEffect(() => {
    setForbidden(!canViewKhata);
  }, [canViewKhata]);

  useEffect(() => {
    const timer = setTimeout(() => {
      setSearchTerm(searchInput.trim());
    }, 250);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const applyCachedList = useCallback(
    async (targetFilter, targetSearch) => {
      const cached = await loadKhataCache(gymId);
      if (!cached) return false;
      const filtered = filterCachedCustomers(cached.data, targetFilter, targetSearch);
      setCustomers(filtered);
      setTotals(cached.totals || { youWillGet: '0.00', youWillGive: '0.00' });
      setTotalCount(filtered.length);
      setHasMore(false);
      setShowingCache(true);
      setListError('');
      return true;
    },
    [gymId]
  );

  const fetchCustomers = useCallback(
    async (targetPage = 1, shouldAppend = false) => {
      if (!canViewKhata) {
        setForbidden(true);
        setLoading(false);
        setRefreshing(false);
        return;
      }

      const reqId = ++listReqIdRef.current;
      if (targetPage === 1 && !shouldAppend) {
        setListError('');
      }

      try {
        if (shouldAppend) setLoadingMore(true);

        const qs = new URLSearchParams({
          filter,
          page: String(targetPage),
          page_size: '30',
        });
        if (searchTerm) qs.set('search', searchTerm);

        const res = await api.get(`/api/khata/customers?${qs.toString()}`, {
          skipOfflineQueue: true,
        });
        if (listReqIdRef.current !== reqId) return;

        if (res.status === 401) return;
        if (res.status === 403) {
          setForbidden(true);
          setForbiddenDetail(extractServerError(res, ''));
          setCustomers([]);
          return;
        }

        if (res.status === 0) {
          if (targetPage === 1 && !shouldAppend) {
            const loaded = await applyCachedList(filter, searchTerm);
            if (listReqIdRef.current !== reqId) return;
            if (!loaded) {
              setHasMore(false);
              setListError(OFFLINE_WRITE_MSG);
            }
          }
          return;
        }

        if (!res.ok) {
          const msg = extractServerError(res, 'Could not load Khata customers.');
          if (targetPage === 1 && !shouldAppend) {
            setHasMore(false);
            setListError(msg);
          } else {
            showToast(msg, 'error');
          }
          return;
        }

        setForbidden(false);
        setShowingCache(false);
        setHasLoadedList(true);
        setListError('');

        const body = res.data || {};
        const rows = Array.isArray(body.data) ? body.data : [];
        const nextTotals = {
          youWillGet: body.youWillGet ?? '0.00',
          youWillGive: body.youWillGive ?? '0.00',
        };
        const totalPages = Math.max(1, body.totalPages ?? 1);

        setCustomers((prev) => (shouldAppend ? mergeUniqueById(prev, rows) : rows));
        setTotals(nextTotals);
        setTotalCount(body.total ?? rows.length);
        setPage(targetPage);
        setHasMore(targetPage < totalPages && rows.length > 0);

        if (targetPage === 1 && !shouldAppend && filter === 'all' && !searchTerm) {
          saveKhataCache({ data: rows, totals: nextTotals, total: body.total ?? rows.length }, gymId);
        }
      } catch (_) {
        if (listReqIdRef.current !== reqId) return;
        if (targetPage === 1 && !shouldAppend) {
          const loaded = await applyCachedList(filter, searchTerm);
          if (!loaded) {
            setHasMore(false);
            setListError('Could not load Khata customers.');
          }
        }
      } finally {
        if (listReqIdRef.current === reqId) {
          setLoading(false);
          setRefreshing(false);
          setLoadingMore(false);
        }
      }
    },
    [canViewKhata, filter, searchTerm, gymId, applyCachedList, showToast]
  );

  useEffect(() => {
    setLoading(true);
    fetchCustomers(1, false);
  }, [fetchCustomers]);

  const fetchCustomerDetail = useCallback(async (customerId) => {
    // Stop when another customer is open so we do not bump detailReqIdRef.
    if (openCustomerIdRef.current !== customerId) return;
    const reqId = ++detailReqIdRef.current;
    try {
      const res = await api.get(`/api/khata/customers/${customerId}`, {
        skipOfflineQueue: true,
      });
      if (openCustomerIdRef.current !== customerId || detailReqIdRef.current !== reqId) return;
      if (res.ok && res.data) {
        setSelectedCustomer(res.data);
      }
    } catch (_) {
      // Keep current customer view if background refresh fails.
    }
  }, []);

  const fetchEntries = useCallback(
    async (customerId, targetPage = 1, shouldAppend = false) => {
      // Stop when another customer is open so we do not bump entriesReqIdRef.
      if (openCustomerIdRef.current !== customerId) return;
      const reqId = ++entriesReqIdRef.current;
      if (shouldAppend) setEntriesLoadingMore(true);
      else setEntriesLoading(true);
      setEntriesError('');

      try {
        const res = await api.get(
          `/api/khata/customers/${customerId}/entries?page=${targetPage}&page_size=30`,
          { skipOfflineQueue: true }
        );
        if (openCustomerIdRef.current !== customerId || entriesReqIdRef.current !== reqId) return;
        if (res.status === 401) return;

        if (!res.ok) {
          const msg =
            res.status === 0
              ? OFFLINE_WRITE_MSG
              : extractServerError(res, 'Could not load entries.');
          if (shouldAppend) showToast(msg, 'error');
          else setEntriesError(msg);
          return;
        }

        const body = res.data || {};
        const rows = Array.isArray(body.data) ? body.data : [];
        const totalPages = Math.max(1, body.totalPages ?? 1);
        setEntries((prev) => (shouldAppend ? mergeUniqueById(prev, rows) : rows));
        setEntriesPage(body.page ?? targetPage);
        setEntriesHasMore((body.page ?? targetPage) < totalPages && rows.length > 0);
      } catch (_) {
        if (openCustomerIdRef.current !== customerId || entriesReqIdRef.current !== reqId) return;
        if (!shouldAppend) setEntriesError('Could not load entries.');
      } finally {
        if (openCustomerIdRef.current === customerId && entriesReqIdRef.current === reqId) {
          setEntriesLoading(false);
          setEntriesLoadingMore(false);
        }
      }
    },
    [showToast]
  );

  const fetchSales = useCallback(
    async (customerId, targetPage = 1, shouldAppend = false) => {
      const reqId = ++salesReqIdRef.current;
      if (shouldAppend) setSalesLoadingMore(true);
      else setSalesLoading(true);
      setSalesError('');

      try {
        const res = await api.get(
          `/api/khata/customers/${customerId}/sales?page=${targetPage}&page_size=20`,
          { skipOfflineQueue: true }
        );
        if (openCustomerIdRef.current !== customerId || salesReqIdRef.current !== reqId) return;
        if (res.status === 401) return;

        if (!res.ok) {
          const msg =
            res.status === 0
              ? OFFLINE_WRITE_MSG
              : extractServerError(res, 'Could not load old sales.');
          if (shouldAppend) showToast(msg, 'error');
          else setSalesError(msg);
          return;
        }

        const body = res.data || {};
        const rows = Array.isArray(body.data) ? body.data : [];
        const totalPages = Math.max(1, body.totalPages ?? 1);
        setSales((prev) => (shouldAppend ? mergeUniqueById(prev, rows) : rows));
        setSalesPage(body.page ?? targetPage);
        setSalesHasMore((body.page ?? targetPage) < totalPages && rows.length > 0);
      } catch (_) {
        if (openCustomerIdRef.current !== customerId || salesReqIdRef.current !== reqId) return;
        if (!shouldAppend) setSalesError('Could not load old sales.');
      } finally {
        if (openCustomerIdRef.current === customerId && salesReqIdRef.current === reqId) {
          setSalesLoading(false);
          setSalesLoadingMore(false);
        }
      }
    },
    [showToast]
  );

  const openCustomerDetail = (customer) => {
    openCustomerIdRef.current = customer.id;
    setSelectedCustomer(customer);
    setActiveTab('entries');
    setEntries([]);
    setSales([]);
    setEntriesError('');
    setSalesError('');
    setEntriesPage(1);
    setSalesPage(1);
    setEntriesHasMore(false);
    setSalesHasMore(false);
    fetchCustomerDetail(customer.id);
    fetchEntries(customer.id, 1, false);
    fetchSales(customer.id, 1, false);
  };

  const closeCustomerDetail = useCallback(() => {
    openCustomerIdRef.current = null;
    setSelectedCustomer(null);
    setEntryModalOpen(false);
    setEditingEntry(null);
    setEntryFormError('');
  }, []);

  const ensureOnline = useCallback(async () => {
    const online = await isDeviceOnline();
    if (!online || !isOnline) {
      showToast(OFFLINE_WRITE_MSG, 'error');
      return false;
    }
    return true;
  }, [isOnline, showToast]);

  const closeCustomerModal = useCallback(() => {
    if (savingCustomerRef.current) return;
    setCustomerModalOpen(false);
    setEditingCustomer(null);
    setCustomerFormError('');
  }, []);

  const closeEntryModal = useCallback(() => {
    if (savingEntryRef.current) return;
    setEntryModalOpen(false);
    setEditingEntry(null);
    setEntryFormError('');
  }, []);

  // Android hardware back: form -> detail/list, detail -> list
  useEffect(() => {
    if (Platform.OS !== 'android') return undefined;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (entryModalOpen) {
        closeEntryModal();
        return true;
      }
      if (customerModalOpen) {
        closeCustomerModal();
        return true;
      }
      if (selectedCustomer) {
        closeCustomerDetail();
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [
    entryModalOpen,
    customerModalOpen,
    selectedCustomer,
    closeEntryModal,
    closeCustomerModal,
    closeCustomerDetail,
  ]);

  const openAddCustomer = async () => {
    if (!(await ensureOnline())) return;
    customerIdemKeyRef.current = generateUuid();
    const blank = EMPTY_CUSTOMER_FORM();
    setEditingCustomer(null);
    setCustomerForm(blank);
    setCustomerFormSnapshot(blank);
    setCustomerFormError('');
    setCustomerModalOpen(true);
  };

  const openEditCustomer = async (customer) => {
    if (!(await ensureOnline())) return;
    customerIdemKeyRef.current = '';
    const snap = {
      name: customer.name || '',
      phone: customer.phone || '',
      notes: customer.notes || '',
    };
    setEditingCustomer(customer);
    setCustomerForm(snap);
    setCustomerFormSnapshot(snap);
    setCustomerFormError('');
    setCustomerModalOpen(true);
  };

  const updateCustomerForm = (patch) => {
    const changed = Object.keys(patch).some((key) => customerForm[key] !== patch[key]);
    setCustomerForm((prev) => ({ ...prev, ...patch }));
    // Keep the same idempotency key while the typed data stays the same.
    if (!editingCustomer && changed) {
      customerIdemKeyRef.current = generateUuid();
    }
    setCustomerFormError('');
  };

  const handleSaveCustomer = async () => {
    if (savingCustomerRef.current) return;
    if (!customerForm.name.trim()) {
      setCustomerFormError('Customer name is required');
      showToast('Customer name is required', 'error');
      return;
    }
    if (!(await ensureOnline())) {
      setCustomerFormError(OFFLINE_WRITE_MSG);
      return;
    }

    savingCustomerRef.current = true;
    setSavingCustomer(true);
    setCustomerFormError('');
    try {
      const payload = {
        name: customerForm.name.trim(),
        phone: customerForm.phone.trim() || null,
        notes: customerForm.notes.trim() || null,
      };
      if (!editingCustomer && !customerIdemKeyRef.current) {
        customerIdemKeyRef.current = generateUuid();
      }
      const res = editingCustomer
        ? await api.put(`/api/khata/customers/${editingCustomer.id}`, payload, {
            skipOfflineQueue: true,
          })
        : await api.post('/api/khata/customers', payload, {
            skipOfflineQueue: true,
            headers: { 'Idempotency-Key': customerIdemKeyRef.current },
          });

      if (res.status === 401) return;
      if (res.status === 0) {
        setCustomerFormError(UNCONFIRMED_WRITE_MSG);
        showToast(UNCONFIRMED_WRITE_MSG, 'error');
        if (openCustomerIdRef.current) {
          fetchCustomerDetail(openCustomerIdRef.current);
          fetchEntries(openCustomerIdRef.current, 1, false);
        }
        fetchCustomers(1, false);
        return;
      }
      if (!res.ok) {
        const msg = extractServerError(res, 'Could not save customer');
        setCustomerFormError(msg);
        showToast(msg, 'error');
        if (
          !editingCustomer &&
          res.status === 409 &&
          msg.toLowerCase().includes('retry with a new key')
        ) {
          customerIdemKeyRef.current = generateUuid();
        }
        return;
      }

      if (!editingCustomer) {
        customerIdemKeyRef.current = generateUuid();
      }
      showToast(editingCustomer ? 'Customer updated' : 'Customer added', 'success');
      const editedId = editingCustomer?.id;
      // Clear saving before closing so closeCustomerModal lets success close the form.
      savingCustomerRef.current = false;
      setSavingCustomer(false);
      closeCustomerModal();
      if (editedId && openCustomerIdRef.current === editedId && res.data) {
        setSelectedCustomer(res.data);
      }
      fetchCustomers(1, false);
    } catch (_) {
      showToast('Could not save customer', 'error');
    } finally {
      savingCustomerRef.current = false;
      setSavingCustomer(false);
    }
  };

  const handleDeleteCustomer = async (customer) => {
    if (deletingRef.current) return;
    if (!(await ensureOnline())) return;

    Alert.alert(
      'Delete customer',
      `Delete ${customer.name}? Only settled customers with zero balance can be deleted.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: async () => {
            if (deletingRef.current) return;
            if (!(await ensureOnline())) return;
            deletingRef.current = true;
            try {
              const res = await api.delete(`/api/khata/customers/${customer.id}`, {
                skipOfflineQueue: true,
              });
              if (res.status === 401) return;
              if (res.status === 0) {
                showToast(OFFLINE_WRITE_MSG, 'error');
                return;
              }
              if (!res.ok) {
                showToast(extractServerError(res, 'Could not delete customer'), 'error');
                return;
              }
              showToast('Customer deleted', 'success');
              if (openCustomerIdRef.current === customer.id) {
                closeCustomerDetail();
              }
              fetchCustomers(1, false);
            } catch (_) {
              showToast('Could not delete customer', 'error');
            } finally {
              deletingRef.current = false;
            }
          },
        },
      ]
    );
  };

  const openNewEntry = async (entryType) => {
    if (!(await ensureOnline())) return;
    entryIdemKeyRef.current = generateUuid();
    const blank = EMPTY_ENTRY_FORM(entryType);
    setEditingEntry(null);
    setEntryForm(blank);
    setEntryFormSnapshot(blank);
    setEntryFormError('');
    setEntryModalOpen(true);
  };

  const openEditEntry = async (entry) => {
    if (!(await ensureOnline())) return;
    entryIdemKeyRef.current = '';
    const snap = {
      entryType: entry.entryType,
      amount: String(entry.amount),
      entryDate: String(entry.entryDate).slice(0, 10),
      paymentMode: entry.paymentMode || '',
      note: entry.note || '',
    };
    setEditingEntry(entry);
    setEntryForm(snap);
    setEntryFormSnapshot(snap);
    setEntryFormError('');
    setEntryModalOpen(true);
  };

  const updateEntryForm = (patch) => {
    const changed = Object.keys(patch).some((key) => entryForm[key] !== patch[key]);
    setEntryForm((prev) => ({ ...prev, ...patch }));
    // Keep the same idempotency key while the typed data stays the same.
    if (!editingEntry && changed) {
      entryIdemKeyRef.current = generateUuid();
    }
    setEntryFormError('');
  };

  const handleSaveEntry = async () => {
    if (savingEntryRef.current || !selectedCustomer) return;
    const customerId = selectedCustomer.id;
    // Remove commas and spaces before checking and sending the amount.
    const cleanAmount = String(entryForm.amount ?? '').replace(/[\s,]+/g, '');
    const numAmt = Number(cleanAmount);
    if (!cleanAmount || !Number.isFinite(numAmt) || numAmt <= 0) {
      setEntryFormError('Enter an amount above 0');
      showToast('Enter an amount above 0', 'error');
      return;
    }
    if (entryForm.entryDate && entryForm.entryDate > todayIso()) {
      setEntryFormError('Date cannot be in the future');
      showToast('Date cannot be in the future', 'error');
      return;
    }
    if (!(await ensureOnline())) {
      setEntryFormError(OFFLINE_WRITE_MSG);
      return;
    }

    savingEntryRef.current = true;
    setSavingEntry(true);
    setEntryFormError('');
    try {
      const payload = {
        entryType: entryForm.entryType,
        amount: cleanAmount,
        entryDate: entryForm.entryDate || todayIso(),
        paymentMode: entryForm.paymentMode || null,
        note: entryForm.note.trim() || null,
      };
      if (!editingEntry && !entryIdemKeyRef.current) {
        entryIdemKeyRef.current = generateUuid();
      }
      const res = editingEntry
        ? await api.put(`/api/khata/entries/${editingEntry.id}`, payload, {
            skipOfflineQueue: true,
          })
        : await api.post(`/api/khata/customers/${customerId}/entries`, payload, {
            skipOfflineQueue: true,
            headers: { 'Idempotency-Key': entryIdemKeyRef.current },
          });

      if (res.status === 401) return;
      if (res.status === 0) {
        setEntryFormError(UNCONFIRMED_WRITE_MSG);
        showToast(UNCONFIRMED_WRITE_MSG, 'error');
        fetchCustomerDetail(customerId);
        fetchEntries(customerId, 1, false);
        fetchCustomers(1, false);
        return;
      }
      if (!res.ok) {
        const msg = extractServerError(res, 'Could not save entry');
        setEntryFormError(msg);
        showToast(msg, 'error');
        if (
          !editingEntry &&
          res.status === 409 &&
          msg.toLowerCase().includes('retry with a new key')
        ) {
          entryIdemKeyRef.current = generateUuid();
        }
        return;
      }

      if (!editingEntry) {
        entryIdemKeyRef.current = generateUuid();
      }
      showToast(editingEntry ? 'Entry updated' : 'Entry saved', 'success');
      // Clear saving before closing so closeEntryModal lets success close the form.
      savingEntryRef.current = false;
      setSavingEntry(false);
      closeEntryModal();
      Promise.all([
        fetchCustomerDetail(customerId),
        fetchEntries(customerId, 1, false),
        fetchCustomers(1, false),
      ]);
    } catch (_) {
      showToast('Could not save entry', 'error');
    } finally {
      savingEntryRef.current = false;
      setSavingEntry(false);
    }
  };

  const handleDeleteEntry = async (entry) => {
    if (deletingRef.current || !selectedCustomer) return;
    if (!(await ensureOnline())) return;
    const customerId = selectedCustomer.id;

    Alert.alert(
      'Delete entry',
      'Delete this entry? This will update the customer balance.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: async () => {
            if (deletingRef.current) return;
            if (!(await ensureOnline())) return;
            deletingRef.current = true;
            try {
              const res = await api.delete(`/api/khata/entries/${entry.id}`, {
                skipOfflineQueue: true,
              });
              if (res.status === 401) return;
              if (res.status === 0) {
                showToast(OFFLINE_WRITE_MSG, 'error');
                return;
              }
              if (!res.ok) {
                showToast(extractServerError(res, 'Could not delete entry'), 'error');
                return;
              }
              showToast('Entry deleted', 'success');
              await Promise.all([
                fetchCustomerDetail(customerId),
                fetchEntries(customerId, 1, false),
                fetchCustomers(1, false),
              ]);
            } catch (_) {
              showToast('Could not delete entry', 'error');
            } finally {
              deletingRef.current = false;
            }
          },
        },
      ]
    );
  };

  const isCustomerDirty =
    customerModalOpen && JSON.stringify(customerForm) !== JSON.stringify(customerFormSnapshot);
  const isEntryDirty =
    entryModalOpen && JSON.stringify(entryForm) !== JSON.stringify(entryFormSnapshot);

  return (
    <View
      testID="khata-screen"
      style={[styles.container, { backgroundColor: theme.colors.background }]}
    >
      <Header title="Khata" onOpenDrawer={() => setIsDrawerOpen(true)} />

      <MobileDrawer
        isOpen={isDrawerOpen}
        onClose={() => setIsDrawerOpen(false)}
        navigation={navigation}
        currentRoute="Khata"
      />

      {forbidden ? (
        <AccessDenied
          detail={forbiddenDetail || 'Khata is only available to managers and owners.'}
        />
      ) : selectedCustomer ? (
        <KhataCustomerDetail
          customer={selectedCustomer}
          activeTab={activeTab}
          onChangeTab={setActiveTab}
          onBack={closeCustomerDetail}
          onEditCustomer={openEditCustomer}
          onDeleteCustomer={handleDeleteCustomer}
          onNewEntry={openNewEntry}
          onEditEntry={openEditEntry}
          onDeleteEntry={handleDeleteEntry}
          entries={entries}
          entriesLoading={entriesLoading}
          entriesLoadingMore={entriesLoadingMore}
          entriesError={entriesError}
          entriesHasMore={entriesHasMore}
          refreshing={refreshing}
          onRefresh={async () => {
            const cid = selectedCustomer.id;
            setRefreshing(true);
            await Promise.all([
              fetchCustomerDetail(cid),
              activeTab === 'entries'
                ? fetchEntries(cid, 1, false)
                : fetchSales(cid, 1, false),
              fetchCustomers(1, false),
            ]);
            setRefreshing(false);
          }}
          onLoadMoreEntries={() => {
            if (entriesHasMore && !entriesLoading && !entriesLoadingMore) {
              fetchEntries(selectedCustomer.id, entriesPage + 1, true);
            }
          }}
          onRetryEntries={() => fetchEntries(selectedCustomer.id, 1, false)}
          sales={sales}
          salesLoading={salesLoading}
          salesLoadingMore={salesLoadingMore}
          salesError={salesError}
          salesHasMore={salesHasMore}
          onLoadMoreSales={() => {
            if (salesHasMore && !salesLoading && !salesLoadingMore) {
              fetchSales(selectedCustomer.id, salesPage + 1, true);
            }
          }}
          onRetrySales={() => fetchSales(selectedCustomer.id, 1, false)}
        />
      ) : (
        <KhataCustomerList
          customers={customers}
          totals={totals}
          totalCount={totalCount}
          loading={loading}
          refreshing={refreshing}
          loadingMore={loadingMore}
          hasMore={hasMore}
          listError={listError}
          showingCache={showingCache}
          hasLoadedList={hasLoadedList}
          searchInput={searchInput}
          filter={filter}
          isOwner={isOwner}
          isOnline={isOnline}
          onChangeSearch={setSearchInput}
          onChangeFilter={setFilter}
          onAddCustomer={openAddCustomer}
          onSelectCustomer={openCustomerDetail}
          onRefresh={() => {
            setRefreshing(true);
            fetchCustomers(1, false);
          }}
          onLoadMore={() => fetchCustomers(page + 1, true)}
          onRetry={() => {
            setLoading(true);
            fetchCustomers(1, false);
          }}
        />
      )}

      <CustomerFormModal
        visible={customerModalOpen}
        editingCustomer={editingCustomer}
        form={customerForm}
        formError={customerFormError}
        saving={savingCustomer}
        isDirty={isCustomerDirty}
        onChange={updateCustomerForm}
        onSubmit={handleSaveCustomer}
        onClose={closeCustomerModal}
      />

      <EntryFormModal
        visible={entryModalOpen}
        editingEntry={editingEntry}
        form={entryForm}
        formError={entryFormError}
        saving={savingEntry}
        isDirty={isEntryDirty}
        onChange={updateEntryForm}
        onSubmit={handleSaveEntry}
        onClose={closeEntryModal}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
});
