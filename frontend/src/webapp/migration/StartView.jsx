import React from 'react';
import {
    Upload,
    AlertCircle,
    RotateCcw,
    ChevronLeft,
    ChevronRight,
    CheckCircle,
    Loader2,
    Package,
    Users,
} from 'lucide-react';
import { formatDateDisplay, formatJobStatus } from './formatters';
import ConfirmModal from '../components/ConfirmModal';

const cardStyle =
    'bg-surface-light dark:bg-surface-dark p-4 sm:p-6 rounded-xl border border-zinc-200 dark:border-zinc-800 shadow-sm';

function statusBadgeClass(status) {
    if (status === 'IMPORTED') {
        return 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300';
    }
    if (status === 'UNDONE') {
        return 'bg-zinc-200 text-zinc-700 dark:bg-zinc-700 dark:text-zinc-300';
    }
    return 'bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300';
}

function countsLabel(job) {
    const counts = job.result?.counts;
    if (!counts) {
        const steps = job.steps || {};
        const uploaded = Object.values(steps).filter((s) => s?.uploaded).length;
        return uploaded > 0 ? `${uploaded} file(s) uploaded` : 'No files yet';
    }
    return `${counts.customersCreated ?? 0} cust, ${counts.stockCreated ?? 0} stock, ${counts.salesCreated ?? 0} sales, ${counts.entriesCreated ?? 0} entries`;
}

function buildUndoMessage(job) {
    if (!job) return '';
    const counts = job.result?.counts || {};
    return `This will remove ${counts.customersCreated ?? 0} customers, ${counts.stockCreated ?? 0} stock items, ${counts.salesCreated ?? 0} old sales, and ${counts.entriesCreated ?? 0} entries. Only unused records can be removed.`;
}

export default function StartView({
    jobs,
    jobsLoading,
    jobsPage,
    jobsTotalPages,
    onJobsPageChange,
    hasDraft,
    startingJob,
    onStartOrContinue,
    undoError,
    undoingJobId,
    undoConfirmJob,
    onRequestUndo,
    onCancelUndo,
    onConfirmUndo,
}) {
    return (
        <div className="space-y-5" data-testid="migration-start-view">
            {/* Start Card */}
            <div className={`${cardStyle} space-y-5`}>
                <div>
                    <h2 className="text-lg font-bold text-zinc-900 dark:text-white">Import old records</h2>
                    <p className="text-sm text-zinc-500 mt-1">
                        Move your customers, supplement stock, old sales, and credit entries into EZTRACK. Upload an export file from your old khata app, or use our sample file.
                    </p>
                </div>

                {/* Type choice */}
                <div>
                    <p className="text-xs font-bold text-zinc-500 uppercase tracking-wider mb-2">
                        Import type
                    </p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <button
                            type="button"
                            aria-pressed="true"
                            data-testid="migration-type-supplement"
                            className="flex items-center gap-3 p-3.5 rounded-xl border-2 border-primary bg-primary/5 text-left"
                        >
                            <div className="w-9 h-9 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0">
                                <Package size={18} />
                            </div>
                            <div className="min-w-0">
                                <p className="text-sm font-bold text-zinc-900 dark:text-white">Supplement</p>
                                <p className="text-xs text-zinc-500">Customers, stock, old sales, and Khata</p>
                            </div>
                            <CheckCircle size={18} className="text-primary ml-auto shrink-0" />
                        </button>

                        <button
                            type="button"
                            disabled
                            aria-disabled="true"
                            data-testid="migration-type-members"
                            className="flex items-center gap-3 p-3.5 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800/40 text-left opacity-60 cursor-not-allowed"
                        >
                            <div className="w-9 h-9 rounded-lg bg-zinc-200 dark:bg-zinc-700 text-zinc-500 flex items-center justify-center shrink-0">
                                <Users size={18} />
                            </div>
                            <div className="min-w-0">
                                <div className="flex items-center gap-2">
                                    <p className="text-sm font-bold text-zinc-700 dark:text-zinc-300">Members</p>
                                    <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-zinc-200 dark:bg-zinc-700 text-zinc-600 dark:text-zinc-300">
                                        Coming soon
                                    </span>
                                </div>
                                <p className="text-xs text-zinc-500">Gym member plans and payments</p>
                            </div>
                        </button>
                    </div>
                </div>

                <div className="flex flex-wrap items-center gap-3">
                    <button
                        type="button"
                        onClick={onStartOrContinue}
                        disabled={startingJob}
                        data-testid="migration-start-btn"
                        aria-label={hasDraft ? 'Continue migration' : 'Start migration'}
                        className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-lg bg-primary hover:bg-primary/90 text-white text-sm font-semibold transition-colors disabled:opacity-50"
                    >
                        {startingJob ? <Loader2 size={16} className="animate-spin" /> : <Upload size={16} />}
                        {hasDraft ? 'Continue migration' : 'Start migration'}
                    </button>
                    {hasDraft && (
                        <span className="text-xs text-amber-600 dark:text-amber-400 font-medium">
                            You have a saved draft.
                        </span>
                    )}
                </div>
            </div>

            {/* Undo error */}
            {undoError && (
                <div
                    role="alert"
                    data-testid="migration-undo-error"
                    className="flex items-start gap-2.5 p-4 rounded-xl bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-sm"
                >
                    <AlertCircle size={18} className="shrink-0 mt-0.5" />
                    <span>{undoError}</span>
                </div>
            )}

            {/* History */}
            <div className={cardStyle} data-testid="migration-history-card">
                <h3 className="text-base font-bold text-zinc-900 dark:text-white mb-3">
                    Past imports
                </h3>

                {jobsLoading ? (
                    <div className="flex justify-center py-8">
                        <div className="animate-spin rounded-full h-6 w-6 border-b-2 border-primary" />
                    </div>
                ) : jobs.length === 0 ? (
                    <p className="text-sm text-zinc-500 py-6 text-center" data-testid="migration-history-empty">
                        No imports yet.
                    </p>
                ) : (
                    <>
                        {/* Desktop table inside scrollable box */}
                        <div className="hidden sm:block overflow-x-auto">
                            <table className="w-full text-sm border-collapse">
                                <thead>
                                    <tr className="border-b border-zinc-200 dark:border-zinc-800 text-left text-xs font-bold text-zinc-500 uppercase">
                                        <th className="py-2.5 pr-3">Date</th>
                                        <th className="py-2.5 px-3">Status</th>
                                        <th className="py-2.5 px-3">Records</th>
                                        <th className="py-2.5 pl-3 text-right">Action</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
                                    {jobs.map((job) => (
                                        <tr key={job.id} data-testid={`migration-history-row-${job.id}`}>
                                            <td className="py-3 pr-3 whitespace-nowrap text-zinc-800 dark:text-zinc-200">
                                                {formatDateDisplay(job.importedAt || job.createdAt)}
                                            </td>
                                            <td className="py-3 px-3 whitespace-nowrap">
                                                <span className={`px-2 py-0.5 rounded-full text-xs font-semibold ${statusBadgeClass(job.status)}`}>
                                                    {formatJobStatus(job.status)}
                                                </span>
                                            </td>
                                            <td className="py-3 px-3 text-zinc-600 dark:text-zinc-300">
                                                {countsLabel(job)}
                                            </td>
                                            <td className="py-3 pl-3 text-right whitespace-nowrap">
                                                {job.status === 'IMPORTED' && (
                                                    <button
                                                        type="button"
                                                        onClick={() => onRequestUndo(job)}
                                                        disabled={undoingJobId === job.id}
                                                        data-testid={`migration-undo-btn-${job.id}`}
                                                        aria-label="Undo import"
                                                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-rose-200 dark:border-rose-800 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-900/20 text-xs font-semibold disabled:opacity-50"
                                                    >
                                                        <RotateCcw size={13} />
                                                        {undoingJobId === job.id ? 'Undoing...' : 'Undo'}
                                                    </button>
                                                )}
                                                {job.status === 'DRAFT' && (
                                                    <button
                                                        type="button"
                                                        onClick={onStartOrContinue}
                                                        disabled={startingJob}
                                                        className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-primary/10 text-primary hover:bg-primary/20 text-xs font-semibold"
                                                    >
                                                        Continue
                                                    </button>
                                                )}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>

                        {/* Mobile cards at 390px */}
                        <div className="sm:hidden space-y-3">
                            {jobs.map((job) => (
                                <div
                                    key={job.id}
                                    data-testid={`migration-history-card-${job.id}`}
                                    className="p-3 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800/50 space-y-2"
                                >
                                    <div className="flex items-center justify-between gap-2">
                                        <span className="text-sm font-semibold text-zinc-900 dark:text-white">
                                            {formatDateDisplay(job.importedAt || job.createdAt)}
                                        </span>
                                        <span className={`px-2 py-0.5 rounded-full text-xs font-semibold ${statusBadgeClass(job.status)}`}>
                                            {formatJobStatus(job.status)}
                                        </span>
                                    </div>
                                    <p className="text-xs text-zinc-600 dark:text-zinc-300">{countsLabel(job)}</p>
                                    {job.status === 'IMPORTED' && (
                                        <button
                                            type="button"
                                            onClick={() => onRequestUndo(job)}
                                            disabled={undoingJobId === job.id}
                                            aria-label="Undo import"
                                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-rose-200 dark:border-rose-800 text-rose-600 dark:text-rose-400 text-xs font-semibold disabled:opacity-50"
                                        >
                                            <RotateCcw size={13} />
                                            {undoingJobId === job.id ? 'Undoing...' : 'Undo'}
                                        </button>
                                    )}
                                </div>
                            ))}
                        </div>

                        {jobsTotalPages > 1 && (
                            <div className="flex items-center justify-between mt-4 pt-3 border-t border-zinc-200 dark:border-zinc-800">
                                <p className="text-xs text-zinc-500">
                                    Page {jobsPage} of {jobsTotalPages}
                                </p>
                                <div className="flex items-center gap-1">
                                    <button
                                        type="button"
                                        onClick={() => onJobsPageChange(jobsPage - 1)}
                                        disabled={jobsPage <= 1}
                                        aria-label="Previous history page"
                                        className="p-2 rounded hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40"
                                    >
                                        <ChevronLeft size={16} />
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => onJobsPageChange(jobsPage + 1)}
                                        disabled={jobsPage >= jobsTotalPages}
                                        aria-label="Next history page"
                                        className="p-2 rounded hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40"
                                    >
                                        <ChevronRight size={16} />
                                    </button>
                                </div>
                            </div>
                        )}
                    </>
                )}
            </div>

            <ConfirmModal
                isOpen={Boolean(undoConfirmJob)}
                title="Undo import"
                message={buildUndoMessage(undoConfirmJob)}
                confirmText="Undo import"
                cancelText="Cancel"
                isDestructive={true}
                onClose={onCancelUndo}
                onConfirm={onConfirmUndo}
            />
        </div>
    );
}
