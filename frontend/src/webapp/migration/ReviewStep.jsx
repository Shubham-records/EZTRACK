import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
    AlertCircle,
    AlertTriangle,
    CheckCircle,
    Loader2,
    Plus,
    Trash2,
    RefreshCw,
    ArrowLeft,
    BookOpen,
    Package,
} from 'lucide-react';
import { api } from '@/lib/api';
import { useToast } from '@/context/ToastContext';
import ConfirmModal from '../components/ConfirmModal';
import {
    formatRupees,
    formatDateDisplay,
    groupConflicts,
} from './formatters';

const cardStyle =
    'bg-surface-light dark:bg-surface-dark p-4 sm:p-6 rounded-xl border border-zinc-200 dark:border-zinc-800 shadow-sm';
const inputStyle =
    'w-full px-3 py-1.5 rounded-lg bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 text-zinc-900 dark:text-white text-xs sm:text-sm focus:outline-none focus:ring-2 focus:ring-primary';

const STEP_LABELS = [
    { key: 'customers', label: 'Customers' },
    { key: 'stock', label: 'Stock' },
    { key: 'sales', label: 'Sales report' },
    { key: 'transactions', label: 'Customer transactions' },
];

function findReasonTarget(reason, preview) {
    const low = String(reason || '').toLowerCase();
    const conflicts = preview?.customerConflicts || [];
    if (low.includes('balance difference')) {
        return { type: 'scroll', targetId: 'migration-balance-check', label: 'View balance check' };
    }
    if (low.includes('customers step')) {
        if (conflicts.some((c) => c.step === 'customers')) {
            return { type: 'scroll', targetId: 'migration-customer-conflicts', label: 'Resolve customer conflicts' };
        }
        return { type: 'step', step: 'customers', problemsOnly: true, label: 'Go to Customers' };
    }
    if (low.includes('stock step')) {
        return { type: 'step', step: 'stock', problemsOnly: true, label: 'Go to Stock' };
    }
    if (low.includes('sales step')) {
        if (conflicts.some((c) => c.step === 'sales')) {
            return { type: 'scroll', targetId: 'migration-customer-conflicts', label: 'Resolve customer conflicts' };
        }
        return { type: 'step', step: 'sales', problemsOnly: true, label: 'Go to Sales report' };
    }
    if (low.includes('transactions step')) {
        if (conflicts.some((c) => c.step === 'transactions')) {
            return { type: 'scroll', targetId: 'migration-customer-conflicts', label: 'Resolve customer conflicts' };
        }
        return { type: 'step', step: 'transactions', problemsOnly: true, label: 'Go to Customer transactions' };
    }
    if (low.includes('upload at least one')) {
        return { type: 'step', step: 'customers', label: 'Go to Customers' };
    }
    return null;
}

function buildImportConfirmMessage(preview) {
    if (!preview?.steps) return 'Start the import now?';
    const parts = [];
    const s = preview.steps;
    if (s.customers?.present) parts.push(`Customers: ${s.customers.newCount} new`);
    if (s.stock?.present) {
        const sv = s.stock.totals?.saleValueSum ? ` (sale value ₹${formatRupees(s.stock.totals.saleValueSum)})` : '';
        parts.push(`Stock: ${s.stock.newCount} new${sv}`);
    }
    if (s.sales?.present) {
        const bt = s.sales.totals?.billTotal ? ` (total ₹${formatRupees(s.sales.totals.billTotal)})` : '';
        parts.push(`Sales: ${s.sales.newCount} new${bt}`);
    }
    if (s.transactions?.present) {
        const gt = s.transactions.totals?.gaveTotal ? ` (gave ₹${formatRupees(s.transactions.totals.gaveTotal)}, got ₹${formatRupees(s.transactions.totals.gotTotal)})` : '';
        parts.push(`Transactions: ${s.transactions.newCount} new${gt}`);
    }
    return `Ready to import: ${parts.join(' | ')}.`;
}

export default function ReviewStep({
    job,
    onJobUpdated,
    onGoToStep,
    onBack,
    onImportDone,
    onNavigate,
}) {
    const { showToast } = useToast();
    const jobId = job?.id;

    const [preview, setPreview] = useState(null);
    const [loadingPreview, setLoadingPreview] = useState(true);
    const [previewError, setPreviewError] = useState('');

    // Conflict checkbox state keyed by group.key (default true).
    const [applyAllByGroup, setApplyAllByGroup] = useState({});
    const [patchingKey, setPatchingKey] = useState('');

    // Flagged bill item editing state.
    const [editingBillKey, setEditingBillKey] = useState(null);
    const [editItems, setEditItems] = useState([]);
    const [keptBills, setKeptBills] = useState({});
    const [savingBill, setSavingBill] = useState(false);

    // Import execution state.
    const [confirmOpen, setConfirmOpen] = useState(false);
    const [importing, setImporting] = useState(false);
    const [importError, setImportError] = useState('');
    const [importUncertain, setImportUncertain] = useState(false);
    const [checkingStatus, setCheckingStatus] = useState(false);
    const [importResult, setImportResult] = useState(null);

    const previewReqRef = useRef(0);
    const mountedRef = useRef(true);
    const importingRef = useRef(false);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    // Warn before closing tab while import runs.
    useEffect(() => {
        if (!importing) return undefined;
        const onBeforeUnload = (e) => {
            e.preventDefault();
            e.returnValue = '';
        };
        window.addEventListener('beforeunload', onBeforeUnload);
        return () => window.removeEventListener('beforeunload', onBeforeUnload);
    }, [importing]);

    const loadPreview = useCallback(async () => {
        if (!jobId) return;
        const reqId = ++previewReqRef.current;
        setLoadingPreview(true);
        setPreviewError('');
        try {
            const res = await api.get(`/api/migration/jobs/${jobId}/preview`);
            if (!mountedRef.current || previewReqRef.current !== reqId) return;
            if (!res.ok) {
                setPreviewError(api.extractErrorMessage(res.data, 'Could not load preview.'));
                return;
            }
            setPreview(res.data);
        } catch {
            if (!mountedRef.current || previewReqRef.current !== reqId) return;
            setPreviewError('Could not load preview.');
        } finally {
            if (mountedRef.current && previewReqRef.current === reqId) {
                setLoadingPreview(false);
            }
        }
    }, [jobId]);

    useEffect(() => {
        loadPreview();
    }, [loadPreview]);

    const refreshJobAndPreview = async () => {
        const jobRes = await api.get(`/api/migration/jobs/${jobId}`);
        if (mountedRef.current && jobRes.ok && onJobUpdated) {
            onJobUpdated(jobRes.data);
        }
        await loadPreview();
    };

    const conflictGroups = useMemo(
        () => groupConflicts(preview?.customerConflicts),
        [preview?.customerConflicts]
    );

    const handleResolveConflict = async (group, choicePayload) => {
        if (patchingKey) return;
        const targetItem =
            choicePayload.customerChoice === 'walkin'
                ? group.items.find((i) => i.step === 'sales') || group.items[0]
                : group.items[0];
        if (!targetItem) return;

        const applyAll = applyAllByGroup[group.key] !== false;
        const payload = { ...choicePayload, applyToSameNameAndPhone: applyAll };
        const endpoint =
            targetItem.step === 'sales'
                ? `/api/migration/jobs/${jobId}/sales/${encodeURIComponent(targetItem.billKey || targetItem.rowKey)}`
                : `/api/migration/jobs/${jobId}/steps/${targetItem.step}/rows/${encodeURIComponent(targetItem.rowKey)}`;

        setPatchingKey(group.key);
        try {
            const res = await api.patch(endpoint, payload);
            if (!mountedRef.current) return;
            if (!res.ok) {
                showToast(api.extractErrorMessage(res.data, 'Could not save choice.'), 'error');
                return;
            }
            showToast('Choice saved.', 'success');
            await refreshJobAndPreview();
        } catch {
            if (mountedRef.current) showToast('Could not save choice.', 'error');
        } finally {
            if (mountedRef.current) setPatchingKey('');
        }
    };

    const startEditBill = (bill) => {
        setEditingBillKey(bill.billKey);
        const list = (bill.items || []).map((it) => ({
            name: it.name || '',
            quantity: String(it.quantity ?? '1'),
            price: String(it.price ?? '0'),
        }));
        setEditItems(list.length > 0 ? list : [{ name: '', quantity: '1', price: '0' }]);
    };

    const handleSaveBillItems = async (billKey) => {
        if (savingBill) return;
        const cleaned = [];
        for (const it of editItems) {
            const name = it.name.trim();
            const qty = Number(it.quantity);
            const price = Number(it.price);
            if (!name || !Number.isFinite(qty) || qty <= 0 || !Number.isFinite(price) || price < 0) {
                showToast('Enter item name, quantity above 0, and price 0 or more.', 'error');
                return;
            }
            cleaned.push({ name, quantity: qty, price });
        }

        setSavingBill(true);
        try {
            const res = await api.patch(`/api/migration/jobs/${jobId}/sales/${encodeURIComponent(billKey)}`, {
                items: cleaned,
            });
            if (!mountedRef.current) return;
            if (!res.ok) {
                showToast(api.extractErrorMessage(res.data, 'Could not save bill items.'), 'error');
                return;
            }
            setEditingBillKey(null);
            setKeptBills((prev) => {
                if (!prev[billKey]) return prev;
                const next = { ...prev };
                delete next[billKey];
                return next;
            });
            showToast('Bill items updated.', 'success');
            await refreshJobAndPreview();
        } catch {
            if (mountedRef.current) showToast('Could not save bill items.', 'error');
        } finally {
            if (mountedRef.current) setSavingBill(false);
        }
    };

    const checkRealJobStatusAfterError = async ({ isManualRecheck = false } = {}) => {
        if (checkingStatus) return;
        setCheckingStatus(true);
        try {
            const checkRes = await api.get(`/api/migration/jobs/${jobId}`);
            if (!mountedRef.current) return;
            if (checkRes.status === 423) {
                setImportUncertain(false);
                setImportError(api.extractErrorMessage(checkRes.data, 'Account is in read-only mode.'));
                return;
            }
            if (!checkRes.ok || !checkRes.data) {
                setImportUncertain(true);
                setImportError('Could not check import status. Wait one minute and check again.');
                return;
            }
            const realJob = checkRes.data;
            if (onJobUpdated) onJobUpdated(realJob);
            if (realJob.status === 'IMPORTED') {
                setImportUncertain(false);
                const counts = realJob.result?.counts || {};
                const donePayload = { jobId: realJob.id, status: realJob.status, counts };
                setImportResult(donePayload);
                if (onImportDone) onImportDone(donePayload);
                return;
            }
            if (realJob.status === 'DRAFT') {
                if (!isManualRecheck) {
                    setImportUncertain(true);
                    setImportError('The import may still be running. Wait one minute and check again.');
                } else {
                    setImportUncertain(false);
                    setImportError('The job is still a draft. Nothing was imported.');
                    await loadPreview();
                }
                return;
            }
            setImportUncertain(false);
            setImportError(`Import status is ${realJob.status}.`);
        } catch (err) {
            if (!mountedRef.current) return;
            if (err?.isReadOnly || err?.status === 423) {
                setImportUncertain(false);
                setImportError(err.message || 'Account is in read-only mode.');
                return;
            }
            setImportUncertain(true);
            setImportError('Could not check import status. Wait one minute and check again.');
        } finally {
            if (mountedRef.current) setCheckingStatus(false);
        }
    };

    const handleRunImport = async () => {
        if (
            importingRef.current ||
            !preview?.canImport ||
            importUncertain ||
            checkingStatus ||
            importResult ||
            job?.status !== 'DRAFT'
        ) {
            return;
        }
        importingRef.current = true;
        setImporting(true);
        setImportError('');
        try {
            const res = await api.post(`/api/migration/jobs/${jobId}/import`, {});
            if (!mountedRef.current) return;

            if (res.ok && res.data) {
                setImportUncertain(false);
                setImportResult(res.data);
                if (onImportDone) onImportDone(res.data);
                showToast('Import complete.', 'success');
                return;
            }

            if (res.status === 423) {
                setImportUncertain(false);
                setImportError(api.extractErrorMessage(res.data, 'Account is in read-only mode.'));
                return;
            }

            if (res.status === 409) {
                setImportUncertain(false);
                const msg = api.extractErrorMessage(res.data, 'Import cannot run yet.');
                setImportError(msg);
                await refreshJobAndPreview();
                return;
            }

            // Network error, timeout, or 5xx: check real job status before advising user.
            await checkRealJobStatusAfterError({ isManualRecheck: false });
        } catch (err) {
            if (!mountedRef.current) return;
            if (err?.isReadOnly || err?.status === 423) {
                setImportUncertain(false);
                setImportError(err.message || 'Account is in read-only mode.');
                return;
            }
            await checkRealJobStatusAfterError({ isManualRecheck: false });
        } finally {
            importingRef.current = false;
            if (mountedRef.current) setImporting(false);
        }
    };

    if (importResult) {
        const counts = importResult.counts || {};
        return (
            <div className={`${cardStyle} space-y-5`} data-testid="migration-import-success">
                <div className="flex items-center gap-3">
                    <div className="w-11 h-11 rounded-xl bg-emerald-100 dark:bg-emerald-900/30 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0">
                        <CheckCircle size={24} />
                    </div>
                    <div>
                        <h2 className="text-lg font-bold text-zinc-900 dark:text-white">Import complete</h2>
                        <p className="text-sm text-zinc-500">Your records are now saved in EZTRACK.</p>
                    </div>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-800/60 border border-zinc-200 dark:border-zinc-700">
                        <p className="text-xs text-zinc-500">Customers</p>
                        <p className="text-xl font-bold text-zinc-900 dark:text-white" data-testid="migration-created-customers">
                            {counts.customersCreated ?? 0}
                        </p>
                    </div>
                    <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-800/60 border border-zinc-200 dark:border-zinc-700">
                        <p className="text-xs text-zinc-500">Stock items</p>
                        <p className="text-xl font-bold text-zinc-900 dark:text-white" data-testid="migration-created-stock">
                            {counts.stockCreated ?? 0}
                        </p>
                    </div>
                    <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-800/60 border border-zinc-200 dark:border-zinc-700">
                        <p className="text-xs text-zinc-500">Old sales</p>
                        <p className="text-xl font-bold text-zinc-900 dark:text-white" data-testid="migration-created-sales">
                            {counts.salesCreated ?? 0}
                        </p>
                    </div>
                    <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-800/60 border border-zinc-200 dark:border-zinc-700">
                        <p className="text-xs text-zinc-500">Entries</p>
                        <p className="text-xl font-bold text-zinc-900 dark:text-white" data-testid="migration-created-entries">
                            {counts.entriesCreated ?? 0}
                        </p>
                    </div>
                </div>

                <div className="flex flex-wrap gap-3">
                    <button
                        type="button"
                        onClick={() => onNavigate?.('Khata')}
                        data-testid="migration-open-khata-btn"
                        className="inline-flex items-center gap-2 px-4 py-2.5 rounded-lg bg-primary text-white text-sm font-semibold hover:bg-primary/90"
                    >
                        <BookOpen size={16} /> Open Khata
                    </button>
                    <button
                        type="button"
                        onClick={() => onNavigate?.('Protein')}
                        data-testid="migration-open-supplements-btn"
                        className="inline-flex items-center gap-2 px-4 py-2.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-zinc-800 dark:text-zinc-200 text-sm font-semibold hover:bg-zinc-100 dark:hover:bg-zinc-800"
                    >
                        <Package size={16} /> Open Supplements
                    </button>
                </div>
            </div>
        );
    }

    if (loadingPreview && !preview) {
        return (
            <div className="flex items-center justify-center h-48" data-testid="migration-preview-loading">
                <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
            </div>
        );
    }

    if (previewError && !preview) {
        return (
            <div className={`${cardStyle} flex flex-wrap items-center justify-between gap-3`}>
                <div className="flex items-center gap-2 text-rose-600 dark:text-rose-400 text-sm">
                    <AlertCircle size={18} />
                    <span>{previewError}</span>
                </div>
                <button
                    type="button"
                    onClick={loadPreview}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-zinc-100 dark:bg-zinc-800 text-sm font-medium"
                >
                    <RefreshCw size={14} /> Retry
                </button>
            </div>
        );
    }

    const balanceChecks = preview?.balanceChecks || [];
    const agreedCount = balanceChecks.filter((b) => b.ok).length;
    const mismatchedBalances = balanceChecks.filter((b) => !b.ok);
    const flaggedBills = preview?.flaggedBills || [];
    const reasons = preview?.reasons || [];
    const warnings = preview?.warnings || [];

    return (
        <div className="space-y-4" data-testid="migration-review-step">
            {/* Step counts */}
            <div className={cardStyle}>
                <h2 className="text-lg font-bold text-zinc-900 dark:text-white mb-3">
                    5. Check and import
                </h2>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                    {STEP_LABELS.map(({ key, label }) => {
                        const st = preview?.steps?.[key] || {};
                        return (
                            <button
                                key={key}
                                type="button"
                                onClick={() => onGoToStep(key)}
                                data-testid={`migration-review-card-${key}`}
                                className="p-3.5 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800/50 text-left hover:border-primary transition-colors"
                            >
                                <div className="flex items-center justify-between gap-2">
                                    <span className="text-sm font-bold text-zinc-900 dark:text-white">{label}</span>
                                    {!st.present && (
                                        <span className="text-[11px] font-semibold text-zinc-400">Skipped</span>
                                    )}
                                </div>
                                {st.present ? (
                                    <div className="mt-2 space-y-0.5 text-xs text-zinc-600 dark:text-zinc-300">
                                        <p>New: <strong className="text-zinc-900 dark:text-white">{st.newCount ?? 0}</strong></p>
                                        <p>Already exist: <strong>{st.existingCount ?? 0}</strong></p>
                                        <p className={st.problemCount > 0 ? 'text-rose-600 dark:text-rose-400 font-semibold' : ''}>
                                            Problems: {st.problemCount ?? 0}
                                        </p>
                                        {(st.skippedCount ?? 0) > 0 && (
                                            <p
                                                data-testid={`migration-review-skipped-${key}`}
                                                className="text-amber-700 dark:text-amber-300 font-medium"
                                            >
                                                Skipped: {st.skippedCount} (₹{formatRupees(st.skippedAmount)})
                                            </p>
                                        )}
                                    </div>
                                ) : (
                                    <p className="mt-2 text-xs text-zinc-500">Click to upload a file</p>
                                )}
                            </button>
                        );
                    })}
                </div>
            </div>

            {/* Blocked reasons */}
            {reasons.length > 0 && (
                <div
                    role="alert"
                    data-testid="migration-blocked-reasons"
                    className="p-4 rounded-xl bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 space-y-2"
                >
                    <div className="flex items-center gap-2 font-bold text-sm">
                        <AlertCircle size={18} />
                        <span>Fix these items before import</span>
                    </div>
                    <ul className="space-y-1.5 text-sm">
                        {reasons.map((reason, idx) => {
                            const action = findReasonTarget(reason, preview);
                            return (
                                <li key={idx} className="flex flex-wrap items-center justify-between gap-2">
                                    <span>{reason}</span>
                                    {action && (
                                        <button
                                            type="button"
                                            onClick={() => {
                                                if (action.type === 'step') {
                                                    onGoToStep(action.step, { problemsOnly: Boolean(action.problemsOnly) });
                                                } else {
                                                    document.getElementById(action.targetId)?.scrollIntoView({ behavior: 'smooth' });
                                                }
                                            }}
                                            className="text-xs font-semibold underline hover:no-underline shrink-0"
                                        >
                                            {action.label}
                                        </button>
                                    )}
                                </li>
                            );
                        })}
                    </ul>
                </div>
            )}

            {/* Warnings */}
            {warnings.length > 0 && (
                <div
                    data-testid="migration-preview-warnings"
                    className="p-4 rounded-xl bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300 space-y-1 text-xs sm:text-sm"
                >
                    <div className="flex items-center gap-2 font-bold">
                        <AlertTriangle size={16} />
                        <span>Notes</span>
                    </div>
                    {warnings.map((w, idx) => (
                        <p key={idx}>{w}</p>
                    ))}
                </div>
            )}

            {/* Balance check */}
            {balanceChecks.length > 0 && (
                <div id="migration-balance-check" className={cardStyle} data-testid="migration-balance-check">
                    <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                        <h3 className="text-base font-bold text-zinc-900 dark:text-white">
                            Balance check
                        </h3>
                        <span
                            className={`text-xs font-semibold px-2.5 py-1 rounded-full ${
                                mismatchedBalances.length === 0
                                    ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300'
                                    : 'bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-300'
                            }`}
                        >
                            {agreedCount} of {balanceChecks.length} customers agree
                        </span>
                    </div>

                    {mismatchedBalances.length > 0 && (
                        <div className="overflow-x-auto border border-zinc-200 dark:border-zinc-800 rounded-lg">
                            <table className="w-full text-xs sm:text-sm border-collapse">
                                <thead>
                                    <tr className="bg-zinc-50 dark:bg-zinc-800 text-left text-[11px] font-bold text-zinc-500 uppercase">
                                        <th className="py-2 px-3">Customer</th>
                                        <th className="py-2 px-3">Phone</th>
                                        <th className="py-2 px-3 whitespace-nowrap">Customers file</th>
                                        <th className="py-2 px-3 whitespace-nowrap">Transactions net</th>
                                        <th className="py-2 px-3 whitespace-nowrap">Difference</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
                                    {mismatchedBalances.map((row, idx) => (
                                        <tr key={`${row.customerName}-${row.phone || idx}`}>
                                            <td className="py-2 px-3 font-medium text-zinc-900 dark:text-white">
                                                {row.customerName}
                                            </td>
                                            <td className="py-2 px-3 text-zinc-500 whitespace-nowrap">
                                                {row.phone || '-'}
                                            </td>
                                            <td className="py-2 px-3 whitespace-nowrap">
                                                ₹{formatRupees(row.customerAmount)}
                                            </td>
                                            <td className="py-2 px-3 whitespace-nowrap">
                                                ₹{formatRupees(row.transactionsNet)}
                                            </td>
                                            <td className="py-2 px-3 font-semibold text-rose-600 dark:text-rose-400 whitespace-nowrap">
                                                ₹{formatRupees(row.difference)}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    )}
                </div>
            )}

            {/* Customer conflicts */}
            {conflictGroups.length > 0 && (
                <div id="migration-customer-conflicts" className="space-y-3" data-testid="migration-customer-conflicts">
                    <h3 className="text-base font-bold text-zinc-900 dark:text-white">
                        Customer conflicts ({conflictGroups.length})
                    </h3>
                    {conflictGroups.map((group) => {
                        const applyAll = applyAllByGroup[group.key] !== false;
                        const busy = patchingKey === group.key;
                        return (
                            <div
                                key={group.key}
                                data-testid={`migration-conflict-card-${group.items[0]?.rowKey || group.key}`}
                                className={`${cardStyle} space-y-3`}
                            >
                                <div className="flex flex-wrap items-start justify-between gap-2">
                                    <div>
                                        <p className="font-bold text-sm text-zinc-900 dark:text-white">
                                            {group.name || 'No name'} {group.phone ? `(${group.phone})` : ''}
                                        </p>
                                        <p className="text-xs text-rose-600 dark:text-rose-400 mt-0.5">
                                            {group.reason}
                                        </p>
                                    </div>
                                    <span className="text-xs text-zinc-500">
                                        {group.items.length} row{group.items.length === 1 ? '' : 's'}
                                    </span>
                                </div>

                                <div className="flex flex-wrap gap-2">
                                    {group.candidates.map((cand) => {
                                        const isExisting = cand.source === 'existing' || Boolean(cand.id);
                                        const payload = isExisting
                                            ? { customerChoice: 'existing', customerId: cand.id, customerKey: cand.customerKey }
                                            : { customerChoice: 'file', customerKey: cand.customerKey };
                                        return (
                                            <button
                                                key={cand.customerKey || cand.id || cand.name}
                                                type="button"
                                                disabled={busy}
                                                onClick={() => handleResolveConflict(group, payload)}
                                                className="px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 hover:border-primary text-xs font-semibold text-zinc-800 dark:text-zinc-200 disabled:opacity-50"
                                            >
                                                Same customer: {cand.name || 'No name'} ({cand.phone || 'No phone'})
                                            </button>
                                        );
                                    })}
                                    <button
                                        type="button"
                                        disabled={busy}
                                        onClick={() => handleResolveConflict(group, { customerChoice: 'new' })}
                                        className="px-3 py-1.5 rounded-lg border border-primary/40 bg-primary/5 text-primary hover:bg-primary/10 text-xs font-semibold disabled:opacity-50"
                                    >
                                        New customer
                                    </button>
                                    {group.hasSales && !group.steps.includes('customers') && (
                                        <button
                                            type="button"
                                            disabled={busy}
                                            onClick={() => handleResolveConflict(group, { customerChoice: 'walkin' })}
                                            className="px-3 py-1.5 rounded-lg border border-zinc-300 dark:border-zinc-600 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-xs font-semibold disabled:opacity-50"
                                        >
                                            Walk-in customer
                                        </button>
                                    )}
                                </div>

                                <label className="inline-flex items-center gap-2 text-xs text-zinc-600 dark:text-zinc-300 cursor-pointer">
                                    <input
                                        type="checkbox"
                                        checked={applyAll}
                                        onChange={(e) =>
                                            setApplyAllByGroup((prev) => ({
                                                ...prev,
                                                [group.key]: e.target.checked,
                                            }))
                                        }
                                        className="w-4 h-4 rounded text-primary focus:ring-primary"
                                    />
                                    Use this for all rows with the same name and phone
                                </label>
                            </div>
                        );
                    })}
                </div>
            )}

            {/* Flagged bills */}
            {flaggedBills.length > 0 && (
                <div id="migration-flagged-bills" className="space-y-3" data-testid="migration-flagged-bills">
                    <h3 className="text-base font-bold text-zinc-900 dark:text-white">
                        Bills to check ({flaggedBills.length})
                    </h3>
                    {flaggedBills.map((bill) => {
                        const isEditing = editingBillKey === bill.billKey;
                        const isKept = Boolean(keptBills[bill.billKey]);
                        const noteText =
                            bill.matchStatus === 'no_fit'
                                ? 'Items of this bill do not add up to the bill total'
                                : 'More than one match is possible';
                        return (
                            <div
                                key={bill.billKey}
                                data-testid={`migration-flagged-bill-${bill.billKey}`}
                                className={`${cardStyle} space-y-3`}
                            >
                                <div className="flex flex-wrap items-start justify-between gap-2">
                                    <div>
                                        <p className="font-bold text-sm text-zinc-900 dark:text-white">
                                            {bill.billNumber ? `Bill #${bill.billNumber}` : 'Bill'} • {formatDateDisplay(bill.saleDate)}
                                        </p>
                                        <p className="text-xs text-zinc-500">
                                            Customer: {bill.customerName || 'Walk-in customer'}
                                        </p>
                                        <p className={`text-xs mt-1 ${isKept ? 'text-zinc-500 dark:text-zinc-400' : 'text-amber-700 dark:text-amber-300 font-medium'}`}>
                                            {noteText}
                                        </p>
                                    </div>
                                    <div className="text-right text-xs">
                                        <p className="font-bold text-zinc-900 dark:text-white">
                                            Bill total: ₹{formatRupees(bill.total)}
                                        </p>
                                        <p className="text-zinc-500">
                                            Sum of items: ₹{formatRupees(bill.itemSum)}
                                        </p>
                                    </div>
                                </div>

                                {!isEditing ? (
                                    <>
                                        <div className="space-y-1 border-t border-zinc-100 dark:border-zinc-800 pt-2">
                                            {(bill.items || []).map((it, idx) => (
                                                <div key={idx} className="flex items-center justify-between gap-2 text-xs text-zinc-700 dark:text-zinc-300">
                                                    <span className="truncate">
                                                        {it.name} × {formatRupees(it.quantity)} (₹{formatRupees(it.price)})
                                                    </span>
                                                    <span className="shrink-0 font-medium">₹{formatRupees(it.amount)}</span>
                                                </div>
                                            ))}
                                        </div>
                                        <div className="flex flex-wrap items-center gap-2 pt-1">
                                            <button
                                                type="button"
                                                onClick={() => startEditBill(bill)}
                                                className="px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs font-semibold text-zinc-700 dark:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-zinc-800"
                                            >
                                                Edit items
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => setKeptBills((prev) => ({ ...prev, [bill.billKey]: true }))}
                                                className={`px-3 py-1.5 rounded-lg text-xs font-semibold ${
                                                    isKept
                                                        ? 'bg-zinc-200 text-zinc-700 dark:bg-zinc-700 dark:text-zinc-200'
                                                        : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300'
                                                }`}
                                            >
                                                {isKept ? 'Kept as it is' : 'Keep items'}
                                            </button>
                                        </div>
                                    </>
                                ) : (
                                    <div className="space-y-2 border-t border-zinc-100 dark:border-zinc-800 pt-3">
                                        {editItems.map((it, idx) => (
                                            <div key={idx} className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
                                                <div className="sm:col-span-6">
                                                    <input
                                                        type="text"
                                                        value={it.name}
                                                        onChange={(e) =>
                                                            setEditItems((prev) =>
                                                                prev.map((row, i) => (i === idx ? { ...row, name: e.target.value } : row))
                                                            )
                                                        }
                                                        placeholder="Item name"
                                                        aria-label="Item name"
                                                        className={inputStyle}
                                                    />
                                                </div>
                                                <div className="sm:col-span-2">
                                                    <input
                                                        type="number"
                                                        min="0.01"
                                                        step="0.01"
                                                        value={it.quantity}
                                                        onChange={(e) =>
                                                            setEditItems((prev) =>
                                                                prev.map((row, i) => (i === idx ? { ...row, quantity: e.target.value } : row))
                                                            )
                                                        }
                                                        placeholder="Qty"
                                                        aria-label="Quantity"
                                                        className={inputStyle}
                                                    />
                                                </div>
                                                <div className="sm:col-span-3">
                                                    <input
                                                        type="number"
                                                        min="0"
                                                        step="0.01"
                                                        value={it.price}
                                                        onChange={(e) =>
                                                            setEditItems((prev) =>
                                                                prev.map((row, i) => (i === idx ? { ...row, price: e.target.value } : row))
                                                            )
                                                        }
                                                        placeholder="Price"
                                                        aria-label="Price"
                                                        className={inputStyle}
                                                    />
                                                </div>
                                                <div className="sm:col-span-1 flex justify-end">
                                                    {editItems.length > 1 && (
                                                        <button
                                                            type="button"
                                                            onClick={() =>
                                                                setEditItems((prev) => prev.filter((_, i) => i !== idx))
                                                            }
                                                            aria-label="Remove item"
                                                            className="p-1.5 text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-900/20 rounded"
                                                        >
                                                            <Trash2 size={14} />
                                                        </button>
                                                    )}
                                                </div>
                                            </div>
                                        ))}
                                        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                                            <button
                                                type="button"
                                                onClick={() =>
                                                    setEditItems((prev) => [...prev, { name: '', quantity: '1', price: '0' }])
                                                }
                                                className="inline-flex items-center gap-1 text-xs font-semibold text-primary hover:underline"
                                            >
                                                <Plus size={14} /> Add item
                                            </button>
                                            <div className="flex gap-2">
                                                <button
                                                    type="button"
                                                    onClick={() => setEditingBillKey(null)}
                                                    className="px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs font-semibold"
                                                >
                                                    Cancel
                                                </button>
                                                <button
                                                    type="button"
                                                    disabled={savingBill}
                                                    onClick={() => handleSaveBillItems(bill.billKey)}
                                                    className="px-3 py-1.5 rounded-lg bg-primary text-white text-xs font-semibold disabled:opacity-50"
                                                >
                                                    {savingBill ? 'Saving...' : 'Save items'}
                                                </button>
                                            </div>
                                        </div>
                                    </div>
                                )}
                            </div>
                        );
                    })}
                </div>
            )}

            {/* Import error */}
            {importError && (
                <div
                    role="alert"
                    data-testid="migration-import-error"
                    className="flex flex-wrap items-center justify-between gap-3 p-4 rounded-xl bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-sm"
                >
                    <div className="flex items-start gap-2.5 min-w-0">
                        <AlertCircle size={18} className="shrink-0 mt-0.5" />
                        <span>{importError}</span>
                    </div>
                    {importUncertain && (
                        <button
                            type="button"
                            disabled={checkingStatus}
                            onClick={() => checkRealJobStatusAfterError({ isManualRecheck: true })}
                            data-testid="migration-check-again-btn"
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white dark:bg-zinc-800 border border-rose-300 dark:border-rose-700 text-rose-700 dark:text-rose-200 text-xs font-semibold hover:bg-rose-100/60 dark:hover:bg-zinc-700 shrink-0 disabled:opacity-50"
                        >
                            <RefreshCw size={13} className={checkingStatus ? 'animate-spin' : ''} />
                            {checkingStatus ? 'Checking...' : 'Check again'}
                        </button>
                    )}
                </div>
            )}

            {/* Footer actions */}
            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                <button
                    type="button"
                    onClick={onBack}
                    disabled={importing || checkingStatus}
                    data-testid="migration-back-review"
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg border border-zinc-200 dark:border-zinc-700 text-sm font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50"
                >
                    <ArrowLeft size={15} /> Back
                </button>

                <button
                    type="button"
                    onClick={() => setConfirmOpen(true)}
                    disabled={!preview?.canImport || importing || loadingPreview || importUncertain || checkingStatus || job?.status !== 'DRAFT'}
                    data-testid="migration-import-btn"
                    aria-label="Import data"
                    className="inline-flex items-center gap-2 px-5 py-2.5 rounded-lg bg-primary text-white text-sm font-semibold hover:bg-primary/90 disabled:opacity-50"
                >
                    {importing && <Loader2 size={16} className="animate-spin" />}
                    {importing ? 'Importing...' : 'Import'}
                </button>
            </div>

            <ConfirmModal
                isOpen={confirmOpen}
                title="Confirm import"
                message={buildImportConfirmMessage(preview)}
                confirmText="Import now"
                cancelText="Cancel"
                isDestructive={false}
                onClose={() => setConfirmOpen(false)}
                onConfirm={handleRunImport}
            />
        </div>
    );
}
