"use client";
import React, { useState, useEffect, useCallback, useRef } from 'react';
import { api } from '@/lib/api';
import { useToast } from '@/context/ToastContext';
import {
    BookOpen,
    Plus,
    Search,
    Phone,
    ArrowLeft,
    ArrowUpRight,
    ArrowDownLeft,
    Edit,
    Trash2,
    X,
    Receipt,
    AlertCircle,
    ChevronLeft,
    ChevronRight,
    RefreshCw,
} from 'lucide-react';
import ConfirmModal from './components/ConfirmModal';
import { DueDiscount, checkDueDiscount, toMoney } from './components/DiscountFields';

const cardStyle =
    'bg-surface-light dark:bg-surface-dark p-4 sm:p-6 rounded-xl border border-zinc-200 dark:border-zinc-800 shadow-sm';
const inputStyle =
    'w-full px-3 py-2 rounded-lg bg-zinc-100 dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-primary text-sm';

function todayIso() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function makeIdempotencyKey() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
    }
    return `khata-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
}

function formatRupees(value) {
    if (value === null || value === undefined || value === '') return '0';
    const str = String(value).trim();
    const neg = str.startsWith('-');
    const clean = neg ? str.slice(1) : str;
    const [intRaw, decRaw = ''] = clean.split('.');
    const intNum = Number(intRaw || '0');
    const intText = Number.isFinite(intNum) ? intNum.toLocaleString('en-IN') : intRaw;
    const decDigits = decRaw.slice(0, 2);
    const hasCents = Number(decDigits || '0') > 0;
    const sign = neg ? '-' : '';
    return hasCents ? `${sign}${intText}.${decDigits.padEnd(2, '0')}` : `${sign}${intText}`;
}

function absValueString(value) {
    const str = String(value ?? '0').trim();
    return str.startsWith('-') ? str.slice(1) : str;
}

function balanceSign(value) {
    const num = Number(value || 0);
    if (num > 0) return 1;
    if (num < 0) return -1;
    return 0;
}

function formatDateDisplay(value) {
    if (!value) return 'No entries';
    const parts = String(value).slice(0, 10).split('-');
    if (parts.length === 3) {
        const d = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
        if (!Number.isNaN(d.getTime())) {
            return d.toLocaleDateString('en-IN', {
                day: '2-digit',
                month: 'short',
                year: 'numeric',
            });
        }
    }
    return String(value);
}

const FILTER_OPTIONS = [
    { key: 'all', label: 'All' },
    { key: 'get', label: 'You will get' },
    { key: 'give', label: 'You will give' },
    { key: 'settled', label: 'Settled' },
];

const CATEGORY_OPTIONS = [
    { key: 'all', label: 'All' },
    { key: 'supplement', label: 'Supplement' },
    { key: 'member', label: 'Member' },
];

const categoryLabel = (value) => (value === 'MEMBER' ? 'Member' : 'Supplement');

const isBillEntry = (entry) => entry.source === 'BILL' || entry.source === 'BILL_PAYMENT';

function billMessage(bills) {
    return bills
        .map((bill) => {
            const parts = [];
            if (Number(bill.amount) > 0) parts.push(`₹${formatRupees(bill.amount)} paid`);
            if (Number(bill.discount) > 0) parts.push(`₹${formatRupees(bill.discount)} discount`);
            return `${parts.join(', ')} on bill ${bill.billLabel}`;
        })
        .join('. ');
}

function CategoryFilter({ value, onChange }) {
    return (
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Category">
            {CATEGORY_OPTIONS.map((opt) => {
                const active = value === opt.key;
                return (
                    <button
                        key={opt.key}
                        type="button"
                        onClick={() => onChange(opt.key)}
                        data-testid={`khata-category-${opt.key}`}
                        aria-pressed={active}
                        className={`px-4 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${
                            active
                                ? 'border-primary bg-primary/10 text-primary'
                                : 'border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300'
                        }`}
                    >
                        {opt.label}
                    </button>
                );
            })}
        </div>
    );
}

export default function Khata({ onOpenBill }) {
    const { showToast } = useToast();

    // List state
    const [loading, setLoading] = useState(true);
    const [listError, setListError] = useState('');
    const [customers, setCustomers] = useState([]);
    const [totals, setTotals] = useState({ youWillGet: '0.00', youWillGive: '0.00' });
    const [searchInput, setSearchInput] = useState('');
    const [searchTerm, setSearchTerm] = useState('');
    const [filter, setFilter] = useState('all');
    const [category, setCategory] = useState('all');
    const [page, setPage] = useState(1);
    const [totalPages, setTotalPages] = useState(1);
    const [totalCount, setTotalCount] = useState(0);

    // Detail state
    const [selectedCustomer, setSelectedCustomer] = useState(null);
    const [activeTab, setActiveTab] = useState('entries');

    const [entries, setEntries] = useState([]);
    const [entriesLoading, setEntriesLoading] = useState(false);
    const [entriesError, setEntriesError] = useState('');
    const [entriesPage, setEntriesPage] = useState(1);
    const [entriesTotalPages, setEntriesTotalPages] = useState(1);

    const [sales, setSales] = useState([]);
    const [salesLoading, setSalesLoading] = useState(false);
    const [salesError, setSalesError] = useState('');
    const [salesPage, setSalesPage] = useState(1);
    const [salesTotalPages, setSalesTotalPages] = useState(1);

    // Customer modal (create or edit)
    const [customerModal, setCustomerModal] = useState({ open: false, editing: null });
    const [customerForm, setCustomerForm] = useState({ name: '', phone: '', notes: '' });
    const [customerFormError, setCustomerFormError] = useState('');
    const [savingCustomer, setSavingCustomer] = useState(false);

    // Entry form (create or edit)
    const [entryFormOpen, setEntryFormOpen] = useState(false);
    const [editingEntry, setEditingEntry] = useState(null);
    const [entryForm, setEntryForm] = useState({
        entryType: 'GAVE',
        amount: '',
        entryDate: todayIso(),
        paymentMode: 'CASH',
        note: '',
        category: 'SUPPLEMENT',
        discount: '',
    });
    const [entryFormError, setEntryFormError] = useState('');
    const [savingEntry, setSavingEntry] = useState(false);

    // Confirm modal
    const [confirmModal, setConfirmModal] = useState({
        isOpen: false,
        title: '',
        message: '',
        action: null,
    });

    // Request guards and idempotency keys
    const openCustomerIdRef = useRef(null);
    const listReqIdRef = useRef(0);
    const detailReqIdRef = useRef(0);
    const entriesReqIdRef = useRef(0);
    const salesReqIdRef = useRef(0);
    const customerIdemKeyRef = useRef('');
    const entryIdemKeyRef = useRef('');
    const confirmRunningRef = useRef(false);

    // Keep the confirm dialog open while delete runs or after an error.
    const closeConfirmModal = useCallback(() => {
        if (confirmRunningRef.current) return;
        setConfirmModal({ isOpen: false, title: '', message: '', action: null });
    }, []);

    const handleConfirmAction = async () => {
        if (!confirmModal.action || confirmRunningRef.current) return;
        confirmRunningRef.current = true;
        try {
            const shouldClose = await confirmModal.action();
            if (shouldClose) {
                setConfirmModal({ isOpen: false, title: '', message: '', action: null });
            }
        } finally {
            confirmRunningRef.current = false;
        }
    };

    // Debounce search input
    useEffect(() => {
        const timer = setTimeout(() => {
            setSearchTerm(searchInput.trim());
            setPage(1);
        }, 250);
        return () => clearTimeout(timer);
    }, [searchInput]);

    const listParamsRef = useRef({});
    listParamsRef.current = { filter, page, searchTerm, category };
    const categoryRef = useRef(category);
    categoryRef.current = category;

    const fetchCustomers = useCallback(async () => {
        const { filter, page, searchTerm, category } = listParamsRef.current;
        const reqId = ++listReqIdRef.current;
        setListError('');
        try {
            const params = new URLSearchParams({
                filter,
                category,
                page: String(page),
                page_size: '30',
            });
            if (searchTerm) params.set('search', searchTerm);

            const res = await api.get(`/api/khata/customers?${params.toString()}`);
            if (listReqIdRef.current !== reqId) return;
            if (!res.ok) {
                const msg = api.extractErrorMessage(res.data, 'Failed to load customers');
                setListError(msg);
                return;
            }
            const body = res.data || {};
            const rows = Array.isArray(body.data) ? body.data : [];
            if (rows.length === 0 && page > 1) {
                setPage((p) => Math.max(1, p - 1));
                return;
            }
            setCustomers(rows);
            setTotals({
                youWillGet: body.youWillGet ?? '0.00',
                youWillGive: body.youWillGive ?? '0.00',
            });
            setTotalCount(body.total ?? 0);
            setTotalPages(Math.max(1, body.totalPages ?? 1));
        } catch {
            if (listReqIdRef.current !== reqId) return;
            setListError('Could not load Khata customers.');
        } finally {
            if (listReqIdRef.current === reqId) {
                setLoading(false);
            }
        }
    }, []);

    useEffect(() => {
        fetchCustomers();
    }, [fetchCustomers, filter, page, searchTerm, category]);

    const fetchCustomerDetail = useCallback(async (customerId) => {
        const reqId = ++detailReqIdRef.current;
        try {
            const res = await api.get(`/api/khata/customers/${customerId}`);
            if (openCustomerIdRef.current !== customerId || detailReqIdRef.current !== reqId) return;
            if (res.ok && res.data) {
                setSelectedCustomer(res.data);
            }
        } catch {
            // Keep existing customer details if refresh fails.
        }
    }, []);

    const fetchEntries = useCallback(async (customerId, targetPage = 1) => {
        const reqId = ++entriesReqIdRef.current;
        setEntriesLoading(true);
        setEntriesError('');
        try {
            const res = await api.get(
                `/api/khata/customers/${customerId}/entries?page=${targetPage}&page_size=30&category=${categoryRef.current}`
            );
            if (openCustomerIdRef.current !== customerId || entriesReqIdRef.current !== reqId) return;
            if (!res.ok) {
                setEntriesError(api.extractErrorMessage(res.data, 'Failed to load entries'));
                return;
            }
            const body = res.data || {};
            const rows = Array.isArray(body.data) ? body.data : [];
            if (rows.length === 0 && targetPage > 1) {
                return fetchEntries(customerId, targetPage - 1);
            }
            setEntries(rows);
            setEntriesPage(body.page ?? targetPage);
            setEntriesTotalPages(Math.max(1, body.totalPages ?? 1));
        } catch {
            if (openCustomerIdRef.current !== customerId || entriesReqIdRef.current !== reqId) return;
            setEntriesError('Could not load entries.');
        } finally {
            if (openCustomerIdRef.current === customerId && entriesReqIdRef.current === reqId) {
                setEntriesLoading(false);
            }
        }
    }, []);

    const fetchSales = useCallback(async (customerId, targetPage = 1) => {
        const reqId = ++salesReqIdRef.current;
        setSalesLoading(true);
        setSalesError('');
        try {
            const res = await api.get(
                `/api/khata/customers/${customerId}/sales?page=${targetPage}&page_size=20`
            );
            if (openCustomerIdRef.current !== customerId || salesReqIdRef.current !== reqId) return;
            if (!res.ok) {
                setSalesError(api.extractErrorMessage(res.data, 'Failed to load old sales'));
                return;
            }
            const body = res.data || {};
            setSales(Array.isArray(body.data) ? body.data : []);
            setSalesPage(body.page ?? targetPage);
            setSalesTotalPages(Math.max(1, body.totalPages ?? 1));
        } catch {
            if (openCustomerIdRef.current !== customerId || salesReqIdRef.current !== reqId) return;
            setSalesError('Could not load old sales.');
        } finally {
            if (openCustomerIdRef.current === customerId && salesReqIdRef.current === reqId) {
                setSalesLoading(false);
            }
        }
    }, []);

    const openCustomerDetail = (customer) => {
        openCustomerIdRef.current = customer.id;
        setSelectedCustomer(customer);
        setActiveTab('entries');
        setEntryFormOpen(false);
        setEditingEntry(null);
        setEntryFormError('');
        setEntries([]);
        setSales([]);
        setEntriesError('');
        setSalesError('');
        setEntriesPage(1);
        setSalesPage(1);
        fetchCustomerDetail(customer.id);
        fetchEntries(customer.id, 1);
        fetchSales(customer.id, 1);
    };

    const closeCustomerDetail = () => {
        openCustomerIdRef.current = null;
        setSelectedCustomer(null);
        setEntryFormOpen(false);
        setEditingEntry(null);
        setEntryFormError('');
    };

    const changeCategory = (next) => {
        if (next === category) return;
        categoryRef.current = next;
        setCategory(next);
        setPage(1);
        if (openCustomerIdRef.current) {
            setEntries([]);
            fetchEntries(openCustomerIdRef.current, 1);
        }
    };

    const openAddCustomerModal = () => {
        customerIdemKeyRef.current = makeIdempotencyKey();
        setCustomerForm({ name: '', phone: '', notes: '' });
        setCustomerFormError('');
        setCustomerModal({ open: true, editing: null });
    };

    const openEditCustomerModal = (customer) => {
        customerIdemKeyRef.current = '';
        setCustomerForm({
            name: customer.name || '',
            phone: customer.phone || '',
            notes: customer.notes || '',
        });
        setCustomerFormError('');
        setCustomerModal({ open: true, editing: customer });
    };

    const updateCustomerForm = (patch) => {
        setCustomerForm((p) => ({ ...p, ...patch }));
        if (!customerModal.editing) {
            customerIdemKeyRef.current = makeIdempotencyKey();
        }
        setCustomerFormError('');
    };

    const handleSaveCustomer = async (e) => {
        e.preventDefault();
        if (!customerForm.name.trim()) {
            setCustomerFormError('Customer name is required');
            showToast('Customer name is required', 'error');
            return;
        }
        setCustomerFormError('');
        setSavingCustomer(true);
        try {
            const payload = {
                name: customerForm.name.trim(),
                phone: customerForm.phone.trim() || null,
                notes: customerForm.notes.trim() || null,
            };
            const editing = customerModal.editing;
            if (!editing && !customerIdemKeyRef.current) {
                customerIdemKeyRef.current = makeIdempotencyKey();
            }
            const res = editing
                ? await api.put(`/api/khata/customers/${editing.id}`, payload)
                : await api.post('/api/khata/customers', payload, {
                    'Idempotency-Key': customerIdemKeyRef.current,
                });

            if (!res.ok) {
                const msg = api.extractErrorMessage(res.data, 'Failed to save customer');
                if (res.status === 409 || res.status === 422) {
                    setCustomerFormError(msg);
                }
                showToast(msg, 'error');
                return;
            }
            if (!editing) {
                customerIdemKeyRef.current = makeIdempotencyKey();
            }
            showToast(editing ? 'Customer updated' : 'Customer added', 'success');
            setCustomerModal({ open: false, editing: null });
            if (editing && openCustomerIdRef.current === editing.id) {
                setSelectedCustomer(res.data);
            }
            fetchCustomers();
        } catch {
            showToast('Failed to save customer', 'error');
        } finally {
            setSavingCustomer(false);
        }
    };

    const handleDeleteCustomer = (customer) => {
        setConfirmModal({
            isOpen: true,
            title: 'Delete customer',
            message: `Delete ${customer.name}? Only settled customers with zero balance can be deleted.`,
            action: async () => {
                try {
                    const res = await api.delete(`/api/khata/customers/${customer.id}`);
                    if (!res.ok) {
                        showToast(
                            api.extractErrorMessage(res.data, 'Could not delete customer'),
                            'error'
                        );
                        return false;
                    }
                    showToast('Customer deleted', 'success');
                    closeCustomerDetail();
                    await fetchCustomers();
                    return true;
                } catch {
                    showToast('Could not delete customer', 'error');
                    return false;
                }
            },
        });
    };

    const openNewEntryForm = (entryType) => {
        entryIdemKeyRef.current = makeIdempotencyKey();
        setEditingEntry(null);
        let entryCategory = category === 'member' ? 'MEMBER' : 'SUPPLEMENT';
        if (entryType === 'GOT' && category === 'all') {
            // Use the category that has a due. If both have a due, the user must choose.
            const supplementDue = toMoney(selectedCustomer?.supplementBalance) > 0;
            const memberDue = toMoney(selectedCustomer?.memberBalance) > 0;
            if (memberDue) entryCategory = supplementDue ? '' : 'MEMBER';
        }
        setEntryForm({
            entryType,
            amount: '',
            entryDate: todayIso(),
            paymentMode: 'CASH',
            note: '',
            category: entryCategory,
            discount: '',
        });
        setEntryFormError('');
        setEntryFormOpen(true);
    };

    const openEditEntryForm = (entry) => {
        entryIdemKeyRef.current = '';
        setEditingEntry(entry);
        setEntryForm({
            entryType: entry.entryType,
            amount: String(entry.amount),
            entryDate: String(entry.entryDate).slice(0, 10),
            paymentMode: entry.paymentMode || '',
            note: entry.note || '',
            category: entry.category || 'SUPPLEMENT',
            discount: '',
        });
        setEntryFormError('');
        setEntryFormOpen(true);
    };

    const updateEntryForm = (patch) => {
        setEntryForm((p) => ({ ...p, ...patch }));
        if (!editingEntry) {
            entryIdemKeyRef.current = makeIdempotencyKey();
        }
        setEntryFormError('');
    };

    const handleSaveEntry = async (e) => {
        e.preventDefault();
        if (!selectedCustomer) return;
        const customerId = selectedCustomer.id;

        const numAmt = Number(entryForm.amount);
        const discount = !editingEntry && entryForm.entryType === 'GOT' ? toMoney(entryForm.discount) : 0;
        const zeroWithDiscount = discount > 0 && numAmt === 0;
        if (!zeroWithDiscount && (!entryForm.amount || !Number.isFinite(numAmt) || numAmt <= 0)) {
            setEntryFormError('Enter an amount above 0');
            showToast('Enter an amount above 0', 'error');
            return;
        }
        if (!entryForm.category) {
            setEntryFormError('Choose Supplement or Member');
            showToast('Choose Supplement or Member', 'error');
            return;
        }
        if (!editingEntry && entryForm.entryType === 'GOT') {
            const discountError = checkDueDiscount(entryDue, numAmt, entryForm.discount);
            if (discountError) {
                setEntryFormError(discountError);
                showToast(discountError, 'error');
                return;
            }
        }
        if (entryForm.entryDate && entryForm.entryDate > todayIso()) {
            setEntryFormError('Date cannot be in the future');
            showToast('Date cannot be in the future', 'error');
            return;
        }

        setEntryFormError('');
        setSavingEntry(true);
        try {
            const payload = {
                entryType: entryForm.entryType,
                amount: String(entryForm.amount || 0).trim(),
                entryDate: entryForm.entryDate || todayIso(),
                paymentMode: entryForm.paymentMode || null,
                note: entryForm.note.trim() || null,
                category: entryForm.category,
                ...(discount > 0 ? { discount: String(discount) } : {}),
            };
            if (!editingEntry && !entryIdemKeyRef.current) {
                entryIdemKeyRef.current = makeIdempotencyKey();
            }
            const res = editingEntry
                ? await api.put(`/api/khata/entries/${editingEntry.id}`, payload)
                : await api.post(`/api/khata/customers/${customerId}/entries`, payload, {
                    'Idempotency-Key': entryIdemKeyRef.current,
                });

            if (!res.ok) {
                const msg = api.extractErrorMessage(res.data, 'Failed to save entry');
                if (res.status === 409 || res.status === 422) {
                    setEntryFormError(msg);
                }
                showToast(msg, 'error');
                return;
            }
            if (!editingEntry) {
                entryIdemKeyRef.current = makeIdempotencyKey();
            }
            const bills = editingEntry ? [] : res.data?.appliedToBills || [];
            showToast(
                bills.length ? billMessage(bills) : editingEntry ? 'Entry updated' : 'Entry saved',
                'success'
            );
            setEntryFormOpen(false);
            setEditingEntry(null);
            await Promise.all([
                fetchCustomerDetail(customerId),
                fetchEntries(customerId, 1),
                fetchCustomers(),
            ]);
        } catch {
            showToast('Failed to save entry', 'error');
        } finally {
            setSavingEntry(false);
        }
    };

    const handleDeleteEntry = (entry) => {
        if (!selectedCustomer) return;
        const customerId = selectedCustomer.id;
        setConfirmModal({
            isOpen: true,
            title: 'Delete entry',
            message: 'Delete this entry? This will update the customer balance.',
            action: async () => {
                try {
                    const res = await api.delete(`/api/khata/entries/${entry.id}`);
                    if (!res.ok) {
                        showToast(
                            api.extractErrorMessage(res.data, 'Failed to delete entry'),
                            'error'
                        );
                        return false;
                    }
                    showToast('Entry deleted', 'success');
                    await Promise.all([
                        fetchCustomerDetail(customerId),
                        fetchEntries(customerId, entriesPage),
                        fetchCustomers(),
                    ]);
                    return true;
                } catch {
                    showToast('Failed to delete entry', 'error');
                    return false;
                }
            },
        });
    };

    // Due of the category that the entry form uses.
    const entryDue = Math.max(
        0,
        toMoney(
            entryForm.category === 'MEMBER'
                ? selectedCustomer?.memberBalance
                : selectedCustomer?.supplementBalance
        )
    );

    const shownBalance = (customer) =>
        category === 'all' ? customer.balance : customer[`${category}Balance`] ?? customer.balance;

    const hasBothTypes = (customer) =>
        (balanceSign(customer.supplementBalance) !== 0 && balanceSign(customer.memberBalance) !== 0) ||
        new Set(entries.map((entry) => entry.category)).size > 1;

    const renderBalanceBadge = (balance) => {
        const sign = balanceSign(balance);
        if (sign > 0) {
            return {
                amountClass: 'text-emerald-600 dark:text-emerald-400',
                label: 'You will get',
                text: `₹${formatRupees(balance)}`,
            };
        }
        if (sign < 0) {
            return {
                amountClass: 'text-rose-600 dark:text-rose-400',
                label: 'You will give',
                text: `₹${formatRupees(absValueString(balance))}`,
            };
        }
        return {
            amountClass: 'text-zinc-500 dark:text-zinc-400',
            label: 'Settled',
            text: '₹0',
        };
    };

    if (loading) {
        return (
            <div className="flex items-center justify-center h-64" data-testid="khata-loading">
                <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
            </div>
        );
    }

    return (
        <div className="mx-auto space-y-5 max-w-5xl">
            {/* Page Header */}
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-xl bg-primary/10 text-primary flex items-center justify-center shrink-0">
                        <BookOpen size={20} />
                    </div>
                    <div>
                        <h1 className="text-2xl font-bold text-zinc-900 dark:text-white">Khata</h1>
                        <p className="text-sm text-zinc-500">Track customer credit and payments</p>
                    </div>
                </div>
                {!selectedCustomer && (
                    <button
                        type="button"
                        onClick={openAddCustomerModal}
                        data-testid="khata-add-customer-btn"
                        aria-label="Add customer"
                        className="flex items-center gap-2 px-4 py-2 bg-primary text-white rounded-lg hover:bg-primary/90 transition-colors text-sm font-semibold"
                    >
                        <Plus size={16} /> Add customer
                    </button>
                )}
            </div>

            {/* Two Totals */}
            <div className="grid grid-cols-2 gap-3 sm:gap-4">
                <div className={cardStyle} data-testid="khata-total-get-card">
                    <p className="text-xs font-bold text-zinc-500 uppercase tracking-wider">You will get</p>
                    <p
                        className="text-xl sm:text-2xl font-bold text-emerald-600 dark:text-emerald-400 mt-1 break-all"
                        data-testid="khata-total-get"
                    >
                        ₹{formatRupees(totals.youWillGet)}
                    </p>
                </div>
                <div className={cardStyle} data-testid="khata-total-give-card">
                    <p className="text-xs font-bold text-zinc-500 uppercase tracking-wider">You will give</p>
                    <p
                        className="text-xl sm:text-2xl font-bold text-rose-600 dark:text-rose-400 mt-1 break-all"
                        data-testid="khata-total-give"
                    >
                        ₹{formatRupees(totals.youWillGive)}
                    </p>
                </div>
            </div>

            {/* Customer List View */}
            {!selectedCustomer && (
                <>
                    {/* Search + Filter Pills */}
                    <div className={`${cardStyle} space-y-3`}>
                        <div className="relative">
                            <Search
                                size={16}
                                className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400"
                            />
                            <input
                                type="text"
                                placeholder="Search by name or phone..."
                                value={searchInput}
                                onChange={(e) => setSearchInput(e.target.value)}
                                data-testid="khata-search-input"
                                aria-label="Search customers"
                                className="w-full pl-10 pr-4 py-2 rounded-lg bg-zinc-100 dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-primary text-sm"
                            />
                        </div>
                        <CategoryFilter value={category} onChange={changeCategory} />
                        <div className="flex flex-wrap items-center gap-2">
                            {FILTER_OPTIONS.map((opt) => {
                                const active = filter === opt.key;
                                return (
                                    <button
                                        key={opt.key}
                                        type="button"
                                        onClick={() => {
                                            setFilter(opt.key);
                                            setPage(1);
                                        }}
                                        data-testid={`khata-filter-${opt.key}`}
                                        aria-pressed={active}
                                        className={`px-3 py-1.5 rounded-full text-xs font-semibold transition-colors ${
                                            active
                                                ? 'bg-primary text-white'
                                                : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200 dark:hover:bg-zinc-700'
                                        }`}
                                    >
                                        {opt.label}
                                    </button>
                                );
                            })}
                            <span className="text-xs text-zinc-400 ml-auto">
                                {totalCount} customer{totalCount === 1 ? '' : 's'}
                            </span>
                        </div>
                    </div>

                    {/* List Error */}
                    {listError && (
                        <div className={`${cardStyle} flex flex-wrap items-center justify-between gap-3 border-rose-300 dark:border-rose-800`}>
                            <div className="flex items-center gap-2 text-rose-600 dark:text-rose-400 text-sm">
                                <AlertCircle size={18} />
                                <span>{listError}</span>
                            </div>
                            <button
                                type="button"
                                onClick={fetchCustomers}
                                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-zinc-100 dark:bg-zinc-800 text-sm font-medium hover:bg-zinc-200 dark:hover:bg-zinc-700"
                            >
                                <RefreshCw size={14} /> Retry
                            </button>
                        </div>
                    )}

                    {/* Customer Rows */}
                    {!listError && (
                        <div className={cardStyle}>
                            {customers.length === 0 ? (
                                <div className="text-center py-12 text-zinc-500" data-testid="khata-empty-list">
                                    <BookOpen size={36} className="mx-auto mb-3 opacity-30" />
                                    <p className="font-medium text-zinc-700 dark:text-zinc-300">
                                        No customers found
                                    </p>
                                    <p className="text-xs text-zinc-400 mt-1">
                                        Add a customer to start tracking credit entries.
                                    </p>
                                </div>
                            ) : (
                                <div className="divide-y divide-zinc-100 dark:divide-zinc-800">
                                    {customers.map((customer) => {
                                        const badge = renderBalanceBadge(customer.balance);
                                        return (
                                            <button
                                                key={customer.id}
                                                type="button"
                                                onClick={() => openCustomerDetail(customer)}
                                                data-testid={`khata-customer-row-${customer.id}`}
                                                className="w-full py-3.5 px-2 -mx-2 rounded-lg flex items-center justify-between gap-3 text-left hover:bg-zinc-50 dark:hover:bg-zinc-800/60 transition-colors"
                                            >
                                                <div className="min-w-0 flex-1">
                                                    <p className="font-semibold text-zinc-900 dark:text-white truncate">
                                                        {customer.name}
                                                    </p>
                                                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-zinc-500 mt-0.5">
                                                        {customer.phone && (
                                                            <span className="flex items-center gap-1">
                                                                <Phone size={12} /> {customer.phone}
                                                            </span>
                                                        )}
                                                        <span>
                                                            {customer.lastEntryDate
                                                                ? `Last: ${formatDateDisplay(customer.lastEntryDate)}`
                                                                : 'No entries'}
                                                        </span>
                                                    </div>
                                                </div>
                                                <div className="text-right shrink-0">
                                                    <p className={`font-bold text-sm sm:text-base ${badge.amountClass}`}>
                                                        {badge.text}
                                                    </p>
                                                    <p className="text-[11px] text-zinc-400">{badge.label}</p>
                                                </div>
                                            </button>
                                        );
                                    })}
                                </div>
                            )}

                            {totalPages > 1 && (
                                <div className="flex items-center justify-between mt-4 pt-4 border-t border-zinc-200 dark:border-zinc-800">
                                    <p className="text-xs text-zinc-500">
                                        Page {page} of {totalPages}
                                    </p>
                                    <div className="flex items-center gap-1">
                                        <button
                                            type="button"
                                            onClick={() => setPage((p) => Math.max(1, p - 1))}
                                            disabled={page <= 1}
                                            aria-label="Previous page"
                                            className="p-2 rounded hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40"
                                        >
                                            <ChevronLeft size={16} />
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                                            disabled={page >= totalPages}
                                            aria-label="Next page"
                                            className="p-2 rounded hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40"
                                        >
                                            <ChevronRight size={16} />
                                        </button>
                                    </div>
                                </div>
                            )}
                        </div>
                    )}
                </>
            )}

            {/* Customer Detail View */}
            {selectedCustomer && (
                <div className="space-y-4" data-testid="khata-detail-view">
                    <div className={cardStyle}>
                        <div className="flex flex-wrap items-start justify-between gap-3">
                            <div className="flex items-start gap-3 min-w-0">
                                <button
                                    type="button"
                                    onClick={closeCustomerDetail}
                                    data-testid="khata-back-btn"
                                    aria-label="Back to customers"
                                    className="p-2 rounded-lg bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-200 dark:hover:bg-zinc-700 shrink-0"
                                >
                                    <ArrowLeft size={18} />
                                </button>
                                <div className="min-w-0">
                                    <h2
                                        className="text-lg sm:text-xl font-bold text-zinc-900 dark:text-white truncate"
                                        data-testid="khata-detail-name"
                                    >
                                        {selectedCustomer.name}
                                    </h2>
                                    <p
                                        className="text-sm text-zinc-500 flex items-center gap-1.5 mt-0.5"
                                        data-testid="khata-detail-phone"
                                    >
                                        <Phone size={13} />
                                        {selectedCustomer.phone || 'No phone'}
                                    </p>
                                    {selectedCustomer.notes && (
                                        <p className="text-xs text-zinc-400 mt-1 break-words">
                                            {selectedCustomer.notes}
                                        </p>
                                    )}
                                </div>
                            </div>

                            <div className="flex items-center gap-2 ml-auto">
                                <button
                                    type="button"
                                    onClick={() => openEditCustomerModal(selectedCustomer)}
                                    data-testid="khata-edit-customer-btn"
                                    aria-label="Edit customer"
                                    className="p-2 rounded-lg border border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                                >
                                    <Edit size={16} />
                                </button>
                                <button
                                    type="button"
                                    onClick={() => handleDeleteCustomer(selectedCustomer)}
                                    data-testid="khata-delete-customer-btn"
                                    aria-label="Delete customer"
                                    className="p-2 rounded-lg border border-rose-200 dark:border-rose-800 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-900/20"
                                >
                                    <Trash2 size={16} />
                                </button>
                            </div>
                        </div>

                        {/* Customer Balance + Action Buttons */}
                        {(() => {
                            const badge = renderBalanceBadge(shownBalance(selectedCustomer));
                            return (
                                <div className="mt-4 pt-4 border-t border-zinc-100 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-4">
                                    <div>
                                        <p className="text-xs font-bold text-zinc-500 uppercase">
                                            Balance ({badge.label})
                                        </p>
                                        <p
                                            className={`text-2xl font-bold mt-0.5 ${badge.amountClass}`}
                                            data-testid="khata-detail-balance"
                                        >
                                            {badge.text}
                                        </p>
                                        {hasBothTypes(selectedCustomer) && (
                                            <div className="flex flex-wrap gap-x-3 text-xs text-zinc-500 mt-1">
                                                {['supplement', 'member'].map((key) => {
                                                    const part = renderBalanceBadge(selectedCustomer[`${key}Balance`]);
                                                    return (
                                                        <span key={key} data-testid={`khata-detail-balance-${key}`}>
                                                            {key === 'member' ? 'Member' : 'Supplement'}: {part.text} ({part.label})
                                                        </span>
                                                    );
                                                })}
                                            </div>
                                        )}
                                    </div>
                                    <div className="flex flex-wrap gap-2 w-full sm:w-auto">
                                        <button
                                            type="button"
                                            onClick={() => openNewEntryForm('GAVE')}
                                            data-testid="khata-gave-btn"
                                            aria-label="You gave"
                                            className="flex-1 sm:flex-initial flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-sm font-semibold transition-colors"
                                        >
                                            <ArrowUpRight size={16} /> You gave
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => openNewEntryForm('GOT')}
                                            data-testid="khata-got-btn"
                                            aria-label="You got"
                                            className="flex-1 sm:flex-initial flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold transition-colors"
                                        >
                                            <ArrowDownLeft size={16} /> You got
                                        </button>
                                    </div>
                                </div>
                            );
                        })()}
                    </div>

                    {/* Small Entry Form */}
                    {entryFormOpen && (
                        <form
                            onSubmit={handleSaveEntry}
                            data-testid="khata-entry-form"
                            className={`${cardStyle} space-y-4`}
                        >
                            <div className="flex items-center justify-between">
                                <h3 className="font-bold text-zinc-900 dark:text-white text-base">
                                    {editingEntry
                                        ? 'Edit entry'
                                        : entryForm.entryType === 'GAVE'
                                            ? 'You gave'
                                            : 'You got'}
                                </h3>
                                <button
                                    type="button"
                                    onClick={() => {
                                        setEntryFormOpen(false);
                                        setEditingEntry(null);
                                        setEntryFormError('');
                                    }}
                                    aria-label="Close entry form"
                                    className="p-1 text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-200"
                                >
                                    <X size={18} />
                                </button>
                            </div>

                            {entryFormError && (
                                <div
                                    role="alert"
                                    data-testid="khata-entry-form-error"
                                    className="flex items-center gap-2 p-2.5 rounded-lg bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800 text-rose-600 dark:text-rose-400 text-xs font-medium"
                                >
                                    <AlertCircle size={15} className="shrink-0" />
                                    <span>{entryFormError}</span>
                                </div>
                            )}

                            <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Entry category">
                                {['SUPPLEMENT', 'MEMBER'].map((key) => (
                                    <button
                                        key={key}
                                        type="button"
                                        onClick={() => updateEntryForm({ category: key })}
                                        data-testid={`khata-entry-category-${key.toLowerCase()}`}
                                        aria-pressed={entryForm.category === key}
                                        className={`px-4 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${
                                            entryForm.category === key
                                                ? 'border-primary bg-primary/10 text-primary'
                                                : 'border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300'
                                        }`}
                                    >
                                        {categoryLabel(key)}
                                    </button>
                                ))}
                            </div>

                            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                                <div>
                                    <label className="text-xs font-medium text-zinc-500 block mb-1">
                                        Amount (₹)
                                    </label>
                                    <input
                                        type="number"
                                        step="0.01"
                                        min={toMoney(entryForm.discount) > 0 ? '0' : '0.01'}
                                        required={!toMoney(entryForm.discount)}
                                        value={entryForm.amount}
                                        onChange={(e) =>
                                            updateEntryForm({ amount: e.target.value })
                                        }
                                        onWheel={(e) => e.target.blur()}
                                        placeholder="0.00"
                                        aria-label="Amount"
                                        data-testid="khata-entry-amount"
                                        className={inputStyle}
                                    />
                                </div>
                                <div>
                                    <label className="text-xs font-medium text-zinc-500 block mb-1">
                                        Date
                                    </label>
                                    <input
                                        type="date"
                                        max={todayIso()}
                                        value={entryForm.entryDate}
                                        onChange={(e) =>
                                            updateEntryForm({ entryDate: e.target.value })
                                        }
                                        aria-label="Entry date"
                                        data-testid="khata-entry-date"
                                        className={inputStyle}
                                    />
                                </div>
                                <div>
                                    <label className="text-xs font-medium text-zinc-500 block mb-1">
                                        Payment mode
                                    </label>
                                    <select
                                        value={entryForm.paymentMode}
                                        onChange={(e) =>
                                            updateEntryForm({ paymentMode: e.target.value })
                                        }
                                        aria-label="Payment mode"
                                        data-testid="khata-entry-payment-mode"
                                        className={inputStyle}
                                    >
                                        <option value="">None</option>
                                        <option value="CASH">Cash</option>
                                        <option value="UPI">UPI</option>
                                        <option value="CARD">Card</option>
                                        <option value="BANK">Bank</option>
                                        {entryForm.paymentMode &&
                                            !['CASH', 'UPI', 'CARD', 'BANK'].includes(
                                                entryForm.paymentMode
                                            ) && (
                                                <option value={entryForm.paymentMode}>
                                                    {entryForm.paymentMode}
                                                </option>
                                            )}
                                    </select>
                                </div>
                            </div>

                            <div>
                                <label className="text-xs font-medium text-zinc-500 block mb-1">
                                    Note (optional)
                                </label>
                                <input
                                    type="text"
                                    maxLength={300}
                                    value={entryForm.note}
                                    onChange={(e) =>
                                        updateEntryForm({ note: e.target.value })
                                    }
                                    placeholder="Add a short note..."
                                    aria-label="Note"
                                    data-testid="khata-entry-note"
                                    className={inputStyle}
                                />
                            </div>

                            {!editingEntry && entryForm.entryType === 'GOT' && !entryForm.category && (
                                <p className="text-xs text-zinc-500" data-testid="khata-entry-choose">
                                    This customer has two dues. Choose Supplement or Member.
                                </p>
                            )}

                            {!editingEntry && entryForm.entryType === 'GOT' && entryForm.category && (
                                <div className="max-w-sm">
                                    <DueDiscount
                                        due={entryDue}
                                        paid={entryForm.amount}
                                        discount={entryForm.discount}
                                        onChange={(value) => updateEntryForm({ discount: value })}
                                        testId="khata-entry-discount"
                                    />
                                </div>
                            )}

                            <div className="flex justify-end gap-2">
                                <button
                                    type="button"
                                    onClick={() => {
                                        setEntryFormOpen(false);
                                        setEditingEntry(null);
                                        setEntryFormError('');
                                    }}
                                    className="px-4 py-2 rounded-lg text-sm font-medium bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300"
                                >
                                    Cancel
                                </button>
                                <button
                                    type="submit"
                                    disabled={savingEntry}
                                    data-testid="khata-entry-submit"
                                    className="px-4 py-2 rounded-lg text-sm font-semibold bg-primary text-white hover:bg-primary/90 disabled:opacity-50"
                                >
                                    {savingEntry ? 'Saving...' : 'Save'}
                                </button>
                            </div>
                        </form>
                    )}

                    {activeTab === 'entries' && (
                        <CategoryFilter value={category} onChange={changeCategory} />
                    )}

                    {/* Tabs */}
                    <div className="flex gap-2 border-b border-zinc-200 dark:border-zinc-800">
                        <button
                            type="button"
                            onClick={() => setActiveTab('entries')}
                            data-testid="khata-tab-entries"
                            className={`px-4 py-2.5 text-sm font-semibold border-b-2 transition-colors ${
                                activeTab === 'entries'
                                    ? 'border-primary text-primary'
                                    : 'border-transparent text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
                            }`}
                        >
                            Entries
                        </button>
                        <button
                            type="button"
                            onClick={() => setActiveTab('sales')}
                            data-testid="khata-tab-sales"
                            className={`px-4 py-2.5 text-sm font-semibold border-b-2 transition-colors ${
                                activeTab === 'sales'
                                    ? 'border-primary text-primary'
                                    : 'border-transparent text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
                            }`}
                        >
                            Old sales
                        </button>
                    </div>

                    {/* Entries Tab */}
                    {activeTab === 'entries' && (
                        <div className={cardStyle}>
                            {entriesLoading ? (
                                <div className="flex justify-center py-10">
                                    <div className="animate-spin rounded-full h-6 w-6 border-b-2 border-primary" />
                                </div>
                            ) : entriesError ? (
                                <div className="flex items-center justify-between text-sm text-rose-500 py-4">
                                    <span>{entriesError}</span>
                                    <button
                                        type="button"
                                        onClick={() => fetchEntries(selectedCustomer.id, entriesPage)}
                                        className="px-3 py-1 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200"
                                    >
                                        Retry
                                    </button>
                                </div>
                            ) : entries.length === 0 ? (
                                <div className="text-center py-10 text-zinc-500" data-testid="khata-entries-empty">
                                    <p className="text-sm">No entries yet.</p>
                                </div>
                            ) : (
                                <div className="divide-y divide-zinc-100 dark:divide-zinc-800">
                                    {entries.map((entry) => {
                                        const isGave = entry.entryType === 'GAVE';
                                        const isOld = entry.source === 'OLD_RECORD';
                                        const isBill = isBillEntry(entry);
                                        return (
                                            <div
                                                key={entry.id}
                                                data-testid={`khata-entry-row-${entry.id}`}
                                                className="py-3 flex flex-wrap items-center justify-between gap-3"
                                            >
                                                <div className="min-w-0 flex-1">
                                                    <div className="flex flex-wrap items-center gap-2">
                                                        <span
                                                            className={`px-2 py-0.5 rounded-full text-xs font-bold ${
                                                                isGave
                                                                    ? 'bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-400'
                                                                    : 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400'
                                                            }`}
                                                        >
                                                            {isGave ? 'You gave' : 'You got'}
                                                        </span>
                                                        <span className="text-xs text-zinc-500">
                                                            {formatDateDisplay(entry.entryDate)}
                                                        </span>
                                                        {entry.paymentMode && (
                                                            <span className="text-xs text-zinc-400">
                                                                • {entry.paymentMode}
                                                            </span>
                                                        )}
                                                        {entry.category && (
                                                            <span
                                                                data-testid="khata-entry-category"
                                                                className="text-xs text-zinc-400"
                                                            >
                                                                • {categoryLabel(entry.category)}
                                                            </span>
                                                        )}
                                                        {isBill && (
                                                            <span
                                                                data-testid="khata-bill-badge"
                                                                className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-primary/10 text-primary"
                                                            >
                                                                Bill
                                                            </span>
                                                        )}
                                                        {isOld && (
                                                            <span
                                                                data-testid="khata-old-record-badge"
                                                                className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300"
                                                            >
                                                                Old record
                                                            </span>
                                                        )}
                                                    </div>
                                                    {isBill && (
                                                        <p className="text-xs text-zinc-600 dark:text-zinc-300 mt-1 break-words">
                                                            {[entry.billLabel, entry.billType].filter(Boolean).join(' • ')}
                                                            {onOpenBill && entry.invoiceId ? (
                                                                <button
                                                                    type="button"
                                                                    onClick={() => onOpenBill(entry.invoiceId)}
                                                                    className="ml-2 text-primary underline"
                                                                >
                                                                    Change this bill in Finance
                                                                </button>
                                                            ) : (
                                                                <span className="ml-2 text-zinc-400">Change this bill in Finance</span>
                                                            )}
                                                        </p>
                                                    )}
                                                    {entry.note && (
                                                        <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1 break-words">
                                                            {entry.note}
                                                        </p>
                                                    )}
                                                </div>

                                                <div className="flex items-center gap-3 ml-auto">
                                                    <div className="text-right">
                                                        <p
                                                            className={`font-bold text-sm sm:text-base ${
                                                                isGave
                                                                    ? 'text-rose-600 dark:text-rose-400'
                                                                    : 'text-emerald-600 dark:text-emerald-400'
                                                            }`}
                                                        >
                                                            ₹{formatRupees(entry.amount)}
                                                        </p>
                                                        <p
                                                            className="text-[11px] text-zinc-400"
                                                            data-testid={`khata-entry-running-${entry.id}`}
                                                        >
                                                            Bal: ₹{formatRupees(entry.runningBalance)}
                                                        </p>
                                                    </div>

                                                    {!isOld && !isBill && (
                                                        <div className="flex items-center gap-1">
                                                            <button
                                                                type="button"
                                                                onClick={() => openEditEntryForm(entry)}
                                                                aria-label="Edit entry"
                                                                data-testid={`khata-edit-entry-${entry.id}`}
                                                                className="p-1.5 rounded-lg text-zinc-400 hover:text-primary hover:bg-zinc-100 dark:hover:bg-zinc-800"
                                                            >
                                                                <Edit size={15} />
                                                            </button>
                                                            <button
                                                                type="button"
                                                                onClick={() => handleDeleteEntry(entry)}
                                                                aria-label="Delete entry"
                                                                data-testid={`khata-delete-entry-${entry.id}`}
                                                                className="p-1.5 rounded-lg text-rose-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-900/20"
                                                            >
                                                                <Trash2 size={15} />
                                                            </button>
                                                        </div>
                                                    )}
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>
                            )}

                            {entriesTotalPages > 1 && (
                                <div className="flex items-center justify-between mt-4 pt-4 border-t border-zinc-200 dark:border-zinc-800">
                                    <p className="text-xs text-zinc-500">
                                        Page {entriesPage} of {entriesTotalPages}
                                    </p>
                                    <div className="flex items-center gap-1">
                                        <button
                                            type="button"
                                            onClick={() => fetchEntries(selectedCustomer.id, entriesPage - 1)}
                                            disabled={entriesPage <= 1}
                                            className="p-2 rounded hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40"
                                        >
                                            <ChevronLeft size={16} />
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => fetchEntries(selectedCustomer.id, entriesPage + 1)}
                                            disabled={entriesPage >= entriesTotalPages}
                                            className="p-2 rounded hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40"
                                        >
                                            <ChevronRight size={16} />
                                        </button>
                                    </div>
                                </div>
                            )}
                        </div>
                    )}

                    {/* Old Sales Tab */}
                    {activeTab === 'sales' && (
                        <div className={cardStyle}>
                            {salesLoading ? (
                                <div className="flex justify-center py-10">
                                    <div className="animate-spin rounded-full h-6 w-6 border-b-2 border-primary" />
                                </div>
                            ) : salesError ? (
                                <div className="flex items-center justify-between text-sm text-rose-500 py-4">
                                    <span>{salesError}</span>
                                    <button
                                        type="button"
                                        onClick={() => fetchSales(selectedCustomer.id, salesPage)}
                                        className="px-3 py-1 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200"
                                    >
                                        Retry
                                    </button>
                                </div>
                            ) : sales.length === 0 ? (
                                <div className="text-center py-10 text-zinc-500" data-testid="khata-sales-empty">
                                    <Receipt size={32} className="mx-auto mb-2 opacity-30" />
                                    <p className="text-sm">No old sales for this customer.</p>
                                </div>
                            ) : (
                                <div className="space-y-4">
                                    {sales.map((sale) => (
                                        <div
                                            key={sale.id}
                                            data-testid={`khata-sale-row-${sale.id}`}
                                            className="p-4 rounded-xl bg-zinc-50 dark:bg-zinc-800/60 border border-zinc-200 dark:border-zinc-700 space-y-2"
                                        >
                                            <div className="flex flex-wrap items-center justify-between gap-2">
                                                <div className="flex flex-wrap items-center gap-2">
                                                    <span className="font-semibold text-sm text-zinc-900 dark:text-white">
                                                        {sale.billNumber ? `Bill #${sale.billNumber}` : 'Sale'}
                                                    </span>
                                                    <span
                                                        data-testid="khata-old-record-badge"
                                                        className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300"
                                                    >
                                                        Old record
                                                    </span>
                                                    {sale.itemMatchStatus === 'ambiguous' && (
                                                        <span
                                                            data-testid="khata-items-not-confirmed"
                                                            className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-300"
                                                        >
                                                            Items not confirmed
                                                        </span>
                                                    )}
                                                    <span className="text-xs text-zinc-500">
                                                        {formatDateDisplay(sale.saleDate)}
                                                    </span>
                                                </div>
                                                <div className="text-right">
                                                    <p className="font-bold text-sm text-zinc-900 dark:text-white">
                                                        Total: ₹{formatRupees(sale.total)}
                                                    </p>
                                                    <p className="text-xs text-zinc-500">
                                                        Paid: ₹{formatRupees(sale.received)}
                                                        {sale.paymentMode ? ` • ${sale.paymentMode}` : ''}
                                                    </p>
                                                </div>
                                            </div>

                                            {Array.isArray(sale.items) && sale.items.length > 0 && (
                                                <div className="pt-2 border-t border-zinc-200 dark:border-zinc-700 space-y-1">
                                                    {sale.items.map((item) => (
                                                        <div
                                                            key={item.id}
                                                            className="flex items-center justify-between gap-2 text-xs text-zinc-600 dark:text-zinc-300"
                                                        >
                                                            <span className="truncate">
                                                                {item.name} × {formatRupees(item.quantity)}
                                                            </span>
                                                            <span className="shrink-0 font-medium">
                                                                ₹{formatRupees(item.amount)}
                                                            </span>
                                                        </div>
                                                    ))}
                                                </div>
                                            )}
                                        </div>
                                    ))}
                                </div>
                            )}

                            {salesTotalPages > 1 && (
                                <div className="flex items-center justify-between mt-4 pt-4 border-t border-zinc-200 dark:border-zinc-800">
                                    <p className="text-xs text-zinc-500">
                                        Page {salesPage} of {salesTotalPages}
                                    </p>
                                    <div className="flex items-center gap-1">
                                        <button
                                            type="button"
                                            onClick={() => fetchSales(selectedCustomer.id, salesPage - 1)}
                                            disabled={salesPage <= 1}
                                            className="p-2 rounded hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40"
                                        >
                                            <ChevronLeft size={16} />
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => fetchSales(selectedCustomer.id, salesPage + 1)}
                                            disabled={salesPage >= salesTotalPages}
                                            className="p-2 rounded hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40"
                                        >
                                            <ChevronRight size={16} />
                                        </button>
                                    </div>
                                </div>
                            )}
                        </div>
                    )}
                </div>
            )}

            {/* Add/Edit Customer Modal */}
            {customerModal.open && (
                <div
                    className="fixed inset-0 bg-black/50 backdrop-blur-sm flex items-center justify-center z-50 p-4"
                    onClick={() => setCustomerModal({ open: false, editing: null })}
                >
                    <div
                        className="bg-surface-light dark:bg-surface-dark border border-zinc-200 dark:border-zinc-800 p-6 rounded-xl max-w-md w-full shadow-xl"
                        onClick={(e) => e.stopPropagation()}
                    >
                        <div className="flex justify-between items-center mb-4">
                            <h2 className="text-lg font-bold text-zinc-900 dark:text-white">
                                {customerModal.editing ? 'Edit customer' : 'Add customer'}
                            </h2>
                            <button
                                type="button"
                                onClick={() => setCustomerModal({ open: false, editing: null })}
                                aria-label="Close modal"
                                className="text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-200"
                            >
                                <X size={20} />
                            </button>
                        </div>

                        <form autoComplete="off" onSubmit={handleSaveCustomer} className="space-y-4">
                            {customerFormError && (
                                <div
                                    role="alert"
                                    data-testid="khata-customer-form-error"
                                    className="flex items-center gap-2 p-2.5 rounded-lg bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800 text-rose-600 dark:text-rose-400 text-xs font-medium"
                                >
                                    <AlertCircle size={15} className="shrink-0" />
                                    <span>{customerFormError}</span>
                                </div>
                            )}
                            <div>
                                <label className="text-sm font-medium text-zinc-700 dark:text-zinc-300 block mb-1">
                                    Name
                                </label>
                                <input
                                    type="text"
                                    required
                                    maxLength={120}
                                    value={customerForm.name}
                                    onChange={(e) =>
                                        updateCustomerForm({ name: e.target.value })
                                    }
                                    placeholder="Customer name"
                                    aria-label="Customer name"
                                    data-testid="khata-customer-name-input"
                                    className={inputStyle}
                                />
                            </div>
                            <div>
                                <label className="text-sm font-medium text-zinc-700 dark:text-zinc-300 block mb-1">
                                    Phone (optional)
                                </label>
                                <input
                                    type="tel"
                                    maxLength={30}
                                    value={customerForm.phone}
                                    onChange={(e) =>
                                        updateCustomerForm({ phone: e.target.value })
                                    }
                                    placeholder="10-digit phone number"
                                    aria-label="Customer phone"
                                    data-testid="khata-customer-phone-input"
                                    className={inputStyle}
                                />
                            </div>
                            <div>
                                <label className="text-sm font-medium text-zinc-700 dark:text-zinc-300 block mb-1">
                                    Notes (optional)
                                </label>
                                <textarea
                                    rows={2}
                                    maxLength={1000}
                                    value={customerForm.notes}
                                    onChange={(e) =>
                                        updateCustomerForm({ notes: e.target.value })
                                    }
                                    aria-label="Customer notes"
                                    data-testid="khata-customer-notes-input"
                                    className={inputStyle}
                                />
                            </div>
                            <button
                                type="submit"
                                disabled={savingCustomer}
                                data-testid="khata-customer-submit"
                                className="w-full py-2.5 bg-primary text-white rounded-lg hover:bg-primary/90 transition-colors font-semibold text-sm disabled:opacity-50"
                            >
                                {savingCustomer
                                    ? 'Saving...'
                                    : customerModal.editing
                                        ? 'Save changes'
                                        : 'Add customer'}
                            </button>
                        </form>
                    </div>
                </div>
            )}

            <ConfirmModal
                isOpen={confirmModal.isOpen}
                title={confirmModal.title}
                message={confirmModal.message}
                onClose={closeConfirmModal}
                onConfirm={handleConfirmAction}
                confirmText="Delete"
                isDestructive={true}
            />
        </div>
    );
}
