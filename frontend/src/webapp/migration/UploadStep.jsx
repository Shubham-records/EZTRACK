import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
    Upload,
    Download,
    FileSpreadsheet,
    AlertCircle,
    AlertTriangle,
    CheckCircle,
    Trash2,
    ChevronLeft,
    ChevronRight,
    Loader2,
    ArrowLeft,
} from 'lucide-react';
import { api } from '@/lib/api';
import { useToast } from '@/context/ToastContext';
import {
    MAX_FILE_BYTES,
    formatRupees,
    formatDateDisplay,
    formatStepTotals,
} from './formatters';

const cardStyle =
    'bg-surface-light dark:bg-surface-dark p-4 sm:p-6 rounded-xl border border-zinc-200 dark:border-zinc-800 shadow-sm';

function renderRowCells(step, row) {
    if (step === 'customers') {
        const amtText = row.amount ? `₹${formatRupees(row.amount)} (${row.side === 'GIVE' ? 'Give' : 'Get'})` : '-';
        return (
            <>
                <td className="py-2.5 px-3 text-zinc-500 whitespace-nowrap">{row.rowIndex}</td>
                <td className="py-2.5 px-3 font-medium text-zinc-900 dark:text-white">{row.name || '-'}</td>
                <td className="py-2.5 px-3 text-zinc-600 dark:text-zinc-300 whitespace-nowrap">{row.phone || '-'}</td>
                <td className="py-2.5 px-3 text-zinc-700 dark:text-zinc-300 whitespace-nowrap">{amtText}</td>
            </>
        );
    }
    if (step === 'stock') {
        return (
            <>
                <td className="py-2.5 px-3 text-zinc-500 whitespace-nowrap">{row.rowIndex}</td>
                <td className="py-2.5 px-3 font-medium text-zinc-900 dark:text-white">{row.name || '-'}</td>
                <td className="py-2.5 px-3 text-zinc-700 dark:text-zinc-300 whitespace-nowrap">{row.quantity ?? 0}</td>
                <td className="py-2.5 px-3 text-zinc-700 dark:text-zinc-300 whitespace-nowrap">₹{formatRupees(row.salePrice)}</td>
                <td className="py-2.5 px-3 text-zinc-700 dark:text-zinc-300 whitespace-nowrap">₹{formatRupees(row.purchasePrice)}</td>
            </>
        );
    }
    if (step === 'sales') {
        const itemCount = Array.isArray(row.items) ? row.items.length : 0;
        return (
            <>
                <td className="py-2.5 px-3 text-zinc-500 whitespace-nowrap">{row.rowIndex}</td>
                <td className="py-2.5 px-3 text-zinc-700 dark:text-zinc-300 whitespace-nowrap">{row.billNumber || '-'}</td>
                <td className="py-2.5 px-3 text-zinc-600 dark:text-zinc-300 whitespace-nowrap">{formatDateDisplay(row.saleDate)}</td>
                <td className="py-2.5 px-3 font-medium text-zinc-900 dark:text-white">{row.customerName || 'Walk-in'}</td>
                <td className="py-2.5 px-3 text-zinc-700 dark:text-zinc-300 whitespace-nowrap">₹{formatRupees(row.total)}</td>
                <td className="py-2.5 px-3 text-zinc-600 dark:text-zinc-300 whitespace-nowrap">₹{formatRupees(row.received)}</td>
                <td className="py-2.5 px-3 text-zinc-600 dark:text-zinc-300 whitespace-nowrap">{itemCount}</td>
            </>
        );
    }
    const isGave = row.side === 'GAVE';
    return (
        <>
            <td className="py-2.5 px-3 text-zinc-500 whitespace-nowrap">{row.rowIndex}</td>
            <td className="py-2.5 px-3 text-zinc-600 dark:text-zinc-300 whitespace-nowrap">{formatDateDisplay(row.date)}</td>
            <td className="py-2.5 px-3 font-medium text-zinc-900 dark:text-white">{row.name || '-'}</td>
            <td className="py-2.5 px-3 whitespace-nowrap">
                <span className={`px-2 py-0.5 rounded-full text-xs font-semibold ${isGave ? 'bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-300' : 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300'}`}>
                    {isGave ? 'You gave' : 'You got'}
                </span>
            </td>
            <td className="py-2.5 px-3 text-zinc-800 dark:text-zinc-200 whitespace-nowrap">₹{formatRupees(row.amount)}</td>
            <td className="py-2.5 px-3 text-zinc-500 max-w-[180px] truncate">{row.note || '-'}</td>
        </>
    );
}

const STEP_HEADERS = {
    customers: ['#', 'Name', 'Phone', 'Balance', 'Issue', 'Action'],
    stock: ['#', 'Product', 'Qty', 'Sale price', 'Purchase price', 'Issue', 'Action'],
    sales: ['#', 'Bill no', 'Date', 'Customer', 'Total', 'Received', 'Items', 'Issue', 'Action'],
    transactions: ['#', 'Date', 'Customer', 'Type', 'Amount', 'Note', 'Issue', 'Action'],
};

const STEP_KEY_PREFIX = {
    customers: 'c',
    stock: 's',
    transactions: 't',
    sales: 'b',
};

function getRowKey(step, row) {
    return row.rowKey || row.billKey || `${STEP_KEY_PREFIX[step]}-${row.rowIndex}`;
}

function isPhoneProblem(step, row) {
    if (step === 'stock') return false;
    if (Array.isArray(row.problems)) {
        return row.problems.some((p) => p.code === 'phone');
    }
    return false;
}

export default function UploadStep({
    jobId,
    stepMeta,
    stepSummary,
    initialProblemsOnly = false,
    onStepUpdated,
    onJobUpdated,
    onBusyChange,
    onBack,
    onNext,
}) {
    const { showToast } = useToast();
    const step = stepMeta.key;
    const isUploaded = Boolean(stepSummary?.uploaded);

    const [uploading, setUploading] = useState(false);
    const [removing, setRemoving] = useState(false);
    const [downloading, setDownloading] = useState(false);
    const [stepError, setStepError] = useState('');
    const [isDragging, setIsDragging] = useState(false);

    const [rows, setRows] = useState([]);
    const [rowsLoading, setRowsLoading] = useState(false);
    const [rowsError, setRowsError] = useState('');
    const [rowsPage, setRowsPage] = useState(1);
    const [rowsTotalPages, setRowsTotalPages] = useState(1);
    const [rowsTotal, setRowsTotal] = useState(0);
    const [problemsOnly, setProblemsOnly] = useState(Boolean(initialProblemsOnly));
    const [patchingRowKey, setPatchingRowKey] = useState('');

    const fileInputRef = useRef(null);
    const uploadReqRef = useRef(0);
    const rowsReqRef = useRef(0);
    const mountedRef = useRef(true);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    useEffect(() => {
        onBusyChange?.(uploading || removing);
        return () => onBusyChange?.(false);
    }, [uploading, removing, onBusyChange]);

    // Reset local error/pagination when switching step or job.
    useEffect(() => {
        setStepError('');
        setRowsError('');
        setRowsPage(1);
        setProblemsOnly(Boolean(initialProblemsOnly));
        setRows([]);
        setRowsTotal(0);
        setRowsTotalPages(1);
    }, [step, jobId, initialProblemsOnly]);

    const fetchRows = useCallback(
        async (targetPage = 1, onlyProblems = false) => {
            if (!jobId || !isUploaded) {
                setRows([]);
                setRowsTotal(0);
                setRowsTotalPages(1);
                return;
            }
            const reqId = ++rowsReqRef.current;
            setRowsLoading(true);
            setRowsError('');
            try {
                const params = new URLSearchParams({
                    page: String(targetPage),
                    page_size: '25',
                    problems_only: onlyProblems ? 'true' : 'false',
                });
                const res = await api.get(`/api/migration/jobs/${jobId}/steps/${step}/rows?${params.toString()}`);
                if (!mountedRef.current || rowsReqRef.current !== reqId) return;
                if (!res.ok) {
                    setRowsError(api.extractErrorMessage(res.data, 'Could not load rows.'));
                    return;
                }
                const body = res.data || {};
                const nextTotalPages = Math.max(1, body.totalPages ?? 1);
                if (targetPage > nextTotalPages) {
                    return fetchRows(nextTotalPages, onlyProblems);
                }
                setRows(Array.isArray(body.data) ? body.data : []);
                setRowsPage(body.page ?? targetPage);
                setRowsTotalPages(nextTotalPages);
                setRowsTotal(body.total ?? 0);
            } catch {
                if (!mountedRef.current || rowsReqRef.current !== reqId) return;
                setRowsError('Could not load rows.');
            } finally {
                if (mountedRef.current && rowsReqRef.current === reqId) {
                    setRowsLoading(false);
                }
            }
        },
        [jobId, step, isUploaded]
    );

    useEffect(() => {
        if (isUploaded) {
            fetchRows(rowsPage, problemsOnly);
        }
    }, [isUploaded, rowsPage, problemsOnly, stepSummary?.uploadedAt, fetchRows]);

    const handleDownloadSample = async () => {
        setDownloading(true);
        try {
            const res = await api.getBlob(`/api/migration/templates/${step}`, { timeoutMs: 30000 });
            if (!res.ok || !res.blob) {
                showToast('Could not download sample file.', 'error');
                return;
            }
            const url = URL.createObjectURL(res.blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = `eztrack_${step}_template.xlsx`;
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        } catch {
            showToast('Could not download sample file.', 'error');
        } finally {
            if (mountedRef.current) setDownloading(false);
        }
    };

    const uploadFile = async (file) => {
        if (!file || uploading) return;
        setStepError('');

        if (file.size > MAX_FILE_BYTES) {
            setStepError('File is too large. Maximum size is 10 MB.');
            return;
        }
        if (file.size === 0) {
            setStepError('File is empty.');
            return;
        }

        const reqId = ++uploadReqRef.current;
        setUploading(true);
        try {
            const res = await api.uploadFile(`/api/migration/jobs/${jobId}/steps/${step}`, file);
            if (!mountedRef.current || uploadReqRef.current !== reqId) return;
            if (!res.ok) {
                const msg = api.extractErrorMessage(res.data, 'Could not read this file.');
                setStepError(msg);
                return;
            }
            showToast(`${stepMeta.label} file uploaded.`, 'success');
            setRowsPage(1);
            setProblemsOnly(false);
            if (onStepUpdated && res.data?.summary) {
                onStepUpdated(step, res.data.summary);
            }
        } catch {
            if (!mountedRef.current || uploadReqRef.current !== reqId) return;
            setStepError('Upload failed. Check your connection and try again.');
        } finally {
            if (mountedRef.current && uploadReqRef.current === reqId) {
                setUploading(false);
            }
        }
    };

    const handleFileSelect = (e) => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (file) uploadFile(file);
    };

    const handleDrop = (e) => {
        e.preventDefault();
        setIsDragging(false);
        if (uploading || removing) return;
        const file = e.dataTransfer?.files?.[0];
        if (file) uploadFile(file);
    };

    const handleRemoveFile = async () => {
        if (uploading || removing) return;
        uploadReqRef.current += 1;
        rowsReqRef.current += 1;
        setRemoving(true);
        setStepError('');
        try {
            const res = await api.delete(`/api/migration/jobs/${jobId}/steps/${step}`);
            if (!mountedRef.current) return;
            if (!res.ok) {
                showToast(api.extractErrorMessage(res.data, 'Could not remove file.'), 'error');
                return;
            }
            setRows([]);
            setRowsTotal(0);
            setRowsTotalPages(1);
            setRowsPage(1);
            showToast('File removed.', 'success');
            if (onStepUpdated) {
                onStepUpdated(step, { uploaded: false });
            }
        } catch {
            if (mountedRef.current) showToast('Could not remove file.', 'error');
        } finally {
            if (mountedRef.current) setRemoving(false);
        }
    };

    const handlePatchRow = async (rowKey, payload) => {
        if (patchingRowKey || uploading || removing) return;
        setPatchingRowKey(rowKey);
        try {
            const res = await api.patch(
                `/api/migration/jobs/${jobId}/steps/${step}/rows/${encodeURIComponent(rowKey)}`,
                payload
            );
            if (!mountedRef.current) return;
            if (!res.ok) {
                showToast(api.extractErrorMessage(res.data, 'Could not update row.'), 'error');
                return;
            }
            if (payload.skip === true) {
                showToast('Row skipped.', 'success');
            } else if (payload.skip === false) {
                showToast('Skip removed.', 'success');
            } else if (payload.clearPhone) {
                showToast('Phone removed.', 'success');
            }

            const [, jobRes, previewRes] = await Promise.all([
                fetchRows(rowsPage, problemsOnly),
                api.get(`/api/migration/jobs/${jobId}`),
                api.get(`/api/migration/jobs/${jobId}/preview`),
            ]);
            if (!mountedRef.current) return;
            if (jobRes.ok && jobRes.data) {
                const updatedJob = { ...jobRes.data };
                if (previewRes.ok && previewRes.data?.steps?.[step]) {
                    const prevStep = previewRes.data.steps[step];
                    updatedJob.steps = {
                        ...(updatedJob.steps || {}),
                        [step]: {
                            ...(updatedJob.steps?.[step] || {}),
                            problemCount: prevStep.problemCount ?? updatedJob.steps?.[step]?.problemCount,
                            skippedCount: prevStep.skippedCount ?? updatedJob.steps?.[step]?.skippedCount,
                        },
                    };
                }
                if (onJobUpdated) {
                    onJobUpdated(updatedJob);
                } else if (onStepUpdated && updatedJob.steps?.[step]) {
                    onStepUpdated(step, updatedJob.steps[step]);
                }
            }
        } catch {
            if (mountedRef.current) showToast('Could not update row.', 'error');
        } finally {
            if (mountedRef.current) setPatchingRowKey('');
        }
    };

    const totalsList = isUploaded ? formatStepTotals(step, stepSummary?.totals) : [];
    const warnings = isUploaded && Array.isArray(stepSummary?.warnings) ? stepSummary.warnings : [];

    return (
        <div className="space-y-4" data-testid={`migration-step-${step}`}>
            <div className={`${cardStyle} space-y-4`}>
                <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                        <h2 className="text-lg font-bold text-zinc-900 dark:text-white">
                            {stepMeta.num}. {stepMeta.label}
                        </h2>
                        <p className="text-sm text-zinc-600 dark:text-zinc-300 mt-0.5">
                            {stepMeta.whatContains}
                        </p>
                        <p className="text-xs text-zinc-500 mt-1">
                            Accepted files: {stepMeta.acceptedLabel}
                        </p>
                    </div>

                    <button
                        type="button"
                        onClick={handleDownloadSample}
                        disabled={downloading}
                        data-testid={`migration-download-sample-${step}`}
                        aria-label={`Download sample file for ${stepMeta.label}`}
                        className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-xs font-semibold text-zinc-700 dark:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-zinc-700 shrink-0 disabled:opacity-50"
                    >
                        {downloading ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
                        Download sample file
                    </button>
                </div>

                {/* Always show where to find the file */}
                {stepMeta.whereToFind && (
                    <div
                        data-testid={`migration-where-to-find-${step}`}
                        className="p-3.5 sm:p-4 rounded-xl bg-zinc-50 dark:bg-zinc-800/60 border border-zinc-200 dark:border-zinc-700 space-y-2"
                    >
                        <h3 className="text-sm font-semibold text-zinc-900 dark:text-white">
                            Where to find this file in Khatabook
                        </h3>
                        <ol className="list-decimal pl-5 space-y-1 text-sm text-zinc-700 dark:text-zinc-300">
                            {stepMeta.whereToFind.steps.map((text, idx) => (
                                <li key={idx}>{text}</li>
                            ))}
                        </ol>
                        <p className="text-xs text-zinc-600 dark:text-zinc-300 font-medium">
                            {stepMeta.whereToFind.tip}
                        </p>
                        <p className="text-xs text-zinc-500 dark:text-zinc-400">
                            Menu names can be different in other versions of the app. If you use a different app or a notebook, download our sample file and fill it in.
                        </p>
                    </div>
                )}

                {/* Hidden file input */}
                <input
                    ref={fileInputRef}
                    type="file"
                    accept={stepMeta.accept}
                    onChange={handleFileSelect}
                    data-testid={`migration-file-input-${step}`}
                    aria-label={`Upload ${stepMeta.label} file`}
                    className="hidden"
                />

                {/* Drop area or loading state */}
                {uploading ? (
                    <div
                        data-testid={`migration-uploading-${step}`}
                        className="p-8 rounded-xl border-2 border-dashed border-primary/40 bg-primary/5 flex flex-col items-center justify-center text-center gap-2"
                    >
                        <Loader2 size={28} className="text-primary animate-spin" />
                        <p className="text-sm font-semibold text-zinc-900 dark:text-white">
                            Reading file...
                        </p>
                        <p className="text-xs text-zinc-500">
                            A big PDF can take up to 30 seconds. Please wait.
                        </p>
                    </div>
                ) : (
                    <div
                        onDragOver={(e) => {
                            e.preventDefault();
                            setIsDragging(true);
                        }}
                        onDragLeave={() => setIsDragging(false)}
                        onDrop={handleDrop}
                        data-testid={`migration-dropzone-${step}`}
                        className={`p-6 rounded-xl border-2 border-dashed text-center transition-colors ${
                            isDragging
                                ? 'border-primary bg-primary/5'
                                : 'border-zinc-300 dark:border-zinc-700 hover:border-primary/60'
                        }`}
                    >
                        <FileSpreadsheet size={28} className="mx-auto text-zinc-400 mb-2" />
                        <p className="text-sm font-medium text-zinc-700 dark:text-zinc-200">
                            {isUploaded ? 'Upload a new file to replace the current one' : 'Drop your file here, or choose a file'}
                        </p>
                        <p className="text-xs text-zinc-400 mt-1">Max size: 10 MB</p>
                        <button
                            type="button"
                            onClick={() => fileInputRef.current?.click()}
                            disabled={removing}
                            data-testid={`migration-choose-file-${step}`}
                            className="mt-3 inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-primary text-white text-xs font-semibold hover:bg-primary/90 disabled:opacity-50"
                        >
                            <Upload size={14} />
                            {isUploaded ? 'Replace file' : 'Choose file'}
                        </button>
                    </div>
                )}

                {/* Error message */}
                {stepError && (
                    <div
                        role="alert"
                        data-testid={`migration-step-error-${step}`}
                        className="flex items-start gap-2.5 p-3.5 rounded-lg bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-sm"
                    >
                        <AlertCircle size={17} className="shrink-0 mt-0.5" />
                        <div className="space-y-0.5">
                            <p>{stepError}</p>
                            {isUploaded && (
                                <p className="text-xs font-medium">The earlier file is still in use.</p>
                            )}
                        </div>
                    </div>
                )}
            </div>

            {/* Uploaded summary & rows */}
            {isUploaded && (
                <div className={`${cardStyle} space-y-4`} data-testid={`migration-step-result-${step}`}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                            <span className="inline-flex items-center gap-1.5 text-sm font-bold text-emerald-600 dark:text-emerald-400">
                                <CheckCircle size={16} />
                                {stepSummary.rowCount ?? 0} rows read
                            </span>
                            {(stepSummary.problemCount ?? 0) > 0 && (
                                <span className="px-2 py-0.5 rounded-full text-xs font-semibold bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300">
                                    {stepSummary.problemCount} problem(s)
                                </span>
                            )}
                            {(stepSummary.skippedCount ?? 0) > 0 && (
                                <span className="px-2 py-0.5 rounded-full text-xs font-semibold bg-zinc-200 text-zinc-700 dark:bg-zinc-700 dark:text-zinc-200">
                                    {stepSummary.skippedCount} skipped
                                </span>
                            )}
                        </div>

                        <div className="flex items-center gap-2">
                            <button
                                type="button"
                                onClick={() => fileInputRef.current?.click()}
                                disabled={uploading || removing}
                                data-testid={`migration-replace-btn-${step}`}
                                className="px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs font-semibold text-zinc-700 dark:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-50"
                            >
                                Replace file
                            </button>
                            <button
                                type="button"
                                onClick={handleRemoveFile}
                                disabled={uploading || removing}
                                data-testid={`migration-remove-btn-${step}`}
                                aria-label={`Remove ${stepMeta.label} file`}
                                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-rose-200 dark:border-rose-800 text-xs font-semibold text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-900/20 disabled:opacity-50"
                            >
                                <Trash2 size={13} />
                                {removing ? 'Removing...' : 'Remove file'}
                            </button>
                        </div>
                    </div>

                    {/* Totals */}
                    {totalsList.length > 0 && (
                        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5">
                            {totalsList.map((item) => (
                                <div
                                    key={item.label}
                                    className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-800/60 border border-zinc-200 dark:border-zinc-700 min-w-0"
                                >
                                    <p className="text-[11px] font-semibold text-zinc-500 uppercase truncate">
                                        {item.label}
                                    </p>
                                    <p className="text-sm font-bold text-zinc-900 dark:text-white mt-0.5 break-words">
                                        {item.value}
                                    </p>
                                </div>
                            ))}
                        </div>
                    )}

                    {/* Warnings */}
                    {warnings.length > 0 && (
                        <div
                            data-testid={`migration-step-warnings-${step}`}
                            className="p-3.5 rounded-lg bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300 text-xs space-y-1"
                        >
                            <div className="flex items-center gap-1.5 font-bold">
                                <AlertTriangle size={14} />
                                <span>Notes</span>
                            </div>
                            {warnings.map((w, idx) => (
                                <p key={idx}>{w}</p>
                            ))}
                        </div>
                    )}

                    {/* Filter */}
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                        <div className="flex flex-wrap items-center gap-3">
                            <label className="inline-flex items-center gap-2 text-xs font-semibold text-zinc-700 dark:text-zinc-300 cursor-pointer">
                                <input
                                    type="checkbox"
                                    checked={problemsOnly}
                                    onChange={(e) => {
                                        setProblemsOnly(e.target.checked);
                                        setRowsPage(1);
                                    }}
                                    data-testid={`migration-problems-only-${step}`}
                                    className="w-4 h-4 rounded text-primary focus:ring-primary"
                                />
                                Problems only
                            </label>
                            {problemsOnly && (stepSummary.skippedCount ?? 0) > 0 && (
                                <span className="text-xs text-zinc-500">
                                    Skipped rows are in the full list.
                                </span>
                            )}
                        </div>
                        <span className="text-xs text-zinc-400">
                            {rowsTotal} row{rowsTotal === 1 ? '' : 's'} shown
                        </span>
                    </div>

                    {/* Rows Table */}
                    {rowsLoading ? (
                        <div className="flex justify-center py-8">
                            <div className="animate-spin rounded-full h-6 w-6 border-b-2 border-primary" />
                        </div>
                    ) : rowsError ? (
                        <div className="text-sm text-rose-500 py-4">{rowsError}</div>
                    ) : rows.length === 0 ? (
                        <p className="text-sm text-zinc-500 py-6 text-center">
                            {problemsOnly ? 'No problems in this file.' : 'No rows found.'}
                        </p>
                    ) : (
                        <div className="overflow-x-auto border border-zinc-200 dark:border-zinc-800 rounded-lg">
                            <table className="w-full text-xs sm:text-sm border-collapse">
                                <thead>
                                    <tr className="bg-zinc-50 dark:bg-zinc-800 text-left text-[11px] font-bold text-zinc-500 uppercase">
                                        {(STEP_HEADERS[step] || []).map((col) => (
                                            <th key={col} className="py-2.5 px-3 whitespace-nowrap">
                                                {col}
                                            </th>
                                        ))}
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
                                    {rows.map((row) => {
                                        const rowKey = getRowKey(step, row);
                                        const isSkipped = Boolean(row.skipped);
                                        const rowBusy = patchingRowKey === rowKey;
                                        const hasPhoneIssue = isPhoneProblem(step, row);
                                        const issueText =
                                            row.problem ||
                                            row.reason ||
                                            (row.matchStatus === 'no_fit'
                                                ? 'Items do not add up to bill total.'
                                                : row.matchStatus === 'ambiguous'
                                                    ? 'More than one match is possible.'
                                                    : '');
                                        return (
                                            <tr key={rowKey} className={isSkipped ? 'opacity-65' : ''}>
                                                {renderRowCells(step, row)}
                                                <td className="py-2.5 px-3 text-xs">
                                                    {isSkipped ? (
                                                        <span
                                                            data-testid={`migration-row-skipped-${rowKey}`}
                                                            className="px-2 py-0.5 rounded-full text-xs font-semibold bg-zinc-200 text-zinc-700 dark:bg-zinc-700 dark:text-zinc-200"
                                                        >
                                                            Skipped
                                                        </span>
                                                    ) : issueText ? (
                                                        <span className="text-rose-600 dark:text-rose-400 font-medium">
                                                            {issueText}
                                                        </span>
                                                    ) : (
                                                        <span className="text-emerald-600 dark:text-emerald-400">OK</span>
                                                    )}
                                                </td>
                                                <td className="py-2.5 px-3 text-xs whitespace-nowrap">
                                                    {isSkipped ? (
                                                        <button
                                                            type="button"
                                                            disabled={rowBusy || uploading || removing}
                                                            onClick={() => handlePatchRow(rowKey, { skip: false })}
                                                            data-testid={`migration-undo-skip-${rowKey}`}
                                                            className="px-2.5 py-1 rounded-md border border-zinc-300 dark:border-zinc-600 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 font-semibold disabled:opacity-50"
                                                        >
                                                            Undo skip
                                                        </button>
                                                    ) : issueText ? (
                                                        <div className="flex flex-wrap items-center gap-1.5">
                                                            <button
                                                                type="button"
                                                                disabled={rowBusy || uploading || removing}
                                                                onClick={() => handlePatchRow(rowKey, { skip: true })}
                                                                data-testid={`migration-skip-row-${rowKey}`}
                                                                className="px-2.5 py-1 rounded-md border border-zinc-300 dark:border-zinc-600 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 font-semibold disabled:opacity-50"
                                                            >
                                                                Skip this row
                                                            </button>
                                                            {hasPhoneIssue && (
                                                                <button
                                                                    type="button"
                                                                    disabled={rowBusy || uploading || removing}
                                                                    onClick={() => handlePatchRow(rowKey, { clearPhone: true })}
                                                                    data-testid={`migration-clear-phone-${rowKey}`}
                                                                    className="px-2.5 py-1 rounded-md border border-primary/40 bg-primary/5 text-primary hover:bg-primary/10 font-semibold disabled:opacity-50"
                                                                >
                                                                    Import without phone
                                                                </button>
                                                            )}
                                                        </div>
                                                    ) : (
                                                        <span className="text-zinc-400">-</span>
                                                    )}
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>
                    )}

                    {/* Pagination */}
                    {rowsTotalPages > 1 && (
                        <div className="flex items-center justify-between pt-2">
                            <p className="text-xs text-zinc-500">
                                Page {rowsPage} of {rowsTotalPages}
                            </p>
                            <div className="flex items-center gap-1">
                                <button
                                    type="button"
                                    onClick={() => setRowsPage((p) => Math.max(1, p - 1))}
                                    disabled={rowsPage <= 1}
                                    aria-label="Previous rows page"
                                    className="p-2 rounded hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40"
                                >
                                    <ChevronLeft size={16} />
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setRowsPage((p) => Math.min(rowsTotalPages, p + 1))}
                                    disabled={rowsPage >= rowsTotalPages}
                                    aria-label="Next rows page"
                                    className="p-2 rounded hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40"
                                >
                                    <ChevronRight size={16} />
                                </button>
                            </div>
                        </div>
                    )}
                </div>
            )}

            {/* Step Navigation */}
            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                <div>
                    {stepMeta.num > 1 && (
                        <button
                            type="button"
                            onClick={onBack}
                            disabled={uploading || removing}
                            data-testid={`migration-back-${step}`}
                            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg border border-zinc-200 dark:border-zinc-700 text-sm font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50"
                        >
                            <ArrowLeft size={15} /> Back
                        </button>
                    )}
                </div>
                <div className="flex items-center gap-2 ml-auto">
                    <button
                        type="button"
                        onClick={onNext}
                        disabled={uploading || removing}
                        data-testid={`migration-skip-${step}`}
                        className="px-4 py-2 rounded-lg border border-zinc-200 dark:border-zinc-700 text-sm font-medium text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50"
                    >
                        Skip
                    </button>
                    <button
                        type="button"
                        onClick={onNext}
                        disabled={uploading || removing}
                        data-testid={`migration-next-${step}`}
                        className="px-5 py-2 rounded-lg bg-primary text-white text-sm font-semibold hover:bg-primary/90 disabled:opacity-50"
                    >
                        Next
                    </button>
                </div>
            </div>
        </div>
    );
}
