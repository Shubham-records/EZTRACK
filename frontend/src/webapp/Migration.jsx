"use client";
import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Upload, ArrowLeft, Check, AlertTriangle, CheckCircle, BookOpen, Package } from 'lucide-react';
import { api, clearSettingsCache } from '@/lib/api';
import { useToast } from '@/context/ToastContext';
import { STEPS } from './migration/formatters';
import StartView from './migration/StartView';
import UploadStep from './migration/UploadStep';
import ReviewStep from './migration/ReviewStep';

export default function Migration({ onNavigate, onDataChanged }) {
    const { showToast } = useToast();

    const [jobs, setJobs] = useState([]);
    const [jobsLoading, setJobsLoading] = useState(true);
    const [jobsPage, setJobsPage] = useState(1);
    const [jobsTotalPages, setJobsTotalPages] = useState(1);

    const [activeJob, setActiveJob] = useState(null);
    const [completedResult, setCompletedResult] = useState(null);
    const [activeStepKey, setActiveStepKey] = useState('customers');
    const [stepInitialProblemsOnly, setStepInitialProblemsOnly] = useState(false);
    const [stepBusy, setStepBusy] = useState(false);
    const [startingJob, setStartingJob] = useState(false);

    const [undoConfirmJob, setUndoConfirmJob] = useState(null);
    const [undoingJobId, setUndoingJobId] = useState(null);
    const [undoError, setUndoError] = useState('');

    const mountedRef = useRef(true);
    const jobsReqRef = useRef(0);
    const startReqRef = useRef(0);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    const fetchJobs = useCallback(async (targetPage = jobsPage) => {
        const reqId = ++jobsReqRef.current;
        setJobsLoading(true);
        try {
            const res = await api.get(`/api/migration/jobs?page=${targetPage}&page_size=20`);
            if (!mountedRef.current || jobsReqRef.current !== reqId) return;
            if (!res.ok) {
                showToast(api.extractErrorMessage(res.data, 'Could not load migration history.'), 'error');
                return;
            }
            const body = res.data || {};
            setJobs(Array.isArray(body.data) ? body.data : []);
            setJobsPage(body.page ?? targetPage);
            setJobsTotalPages(Math.max(1, body.totalPages ?? 1));
        } catch {
            if (!mountedRef.current || jobsReqRef.current !== reqId) return;
            showToast('Could not load migration history.', 'error');
        } finally {
            if (mountedRef.current && jobsReqRef.current === reqId) {
                setJobsLoading(false);
            }
        }
    }, [jobsPage, showToast]);

    useEffect(() => {
        fetchJobs(jobsPage);
    }, [jobsPage, fetchJobs]);

    const handleStartOrContinue = async () => {
        if (startingJob) return;
        const reqId = ++startReqRef.current;
        setStartingJob(true);
        setUndoError('');
        try {
            const res = await api.post('/api/migration/jobs', { category: 'supplement' });
            if (!mountedRef.current || startReqRef.current !== reqId) return;
            if (!res.ok || !res.data) {
                showToast(api.extractErrorMessage(res.data, 'Could not open migration draft.'), 'error');
                return;
            }
            setCompletedResult(null);
            setStepInitialProblemsOnly(false);
            setStepBusy(false);
            setActiveJob(res.data);
            setActiveStepKey('customers');
            fetchJobs(1);
        } catch {
            if (mountedRef.current && startReqRef.current === reqId) {
                showToast('Could not open migration draft.', 'error');
            }
        } finally {
            if (mountedRef.current && startReqRef.current === reqId) {
                setStartingJob(false);
            }
        }
    };

    const handleStepUpdated = (stepKey, summary) => {
        setActiveJob((prev) => {
            if (!prev) return prev;
            return {
                ...prev,
                steps: {
                    ...(prev.steps || {}),
                    [stepKey]: summary,
                },
            };
        });
    };

    const handleImportDone = async (resultData) => {
        setActiveJob(null);
        setCompletedResult(resultData || { counts: {} });
        setStepInitialProblemsOnly(false);
        setStepBusy(false);
        clearSettingsCache();
        if (onDataChanged) await onDataChanged();
        fetchJobs(1);
    };

    const handleConfirmUndo = async () => {
        const targetJob = undoConfirmJob;
        if (!targetJob || undoingJobId) return;
        setUndoError('');
        setUndoingJobId(targetJob.id);
        try {
            const res = await api.post(`/api/migration/jobs/${targetJob.id}/undo`, {});
            if (!mountedRef.current) return;
            if (!res.ok) {
                const msg = api.extractErrorMessage(res.data, 'Could not undo this import.');
                setUndoError(msg);
                showToast(msg, 'error');
                return;
            }
            showToast('Import undone.', 'success');
            clearSettingsCache();
            if (onDataChanged) await onDataChanged();
            await fetchJobs(jobsPage);
        } catch {
            if (mountedRef.current) {
                const msg = 'Could not undo this import.';
                setUndoError(msg);
                showToast(msg, 'error');
            }
        } finally {
            if (mountedRef.current) setUndoingJobId(null);
        }
    };

    const hasDraft = jobs.some((j) => j.status === 'DRAFT' && j.category === 'supplement');
    const currentStepIdx = STEPS.findIndex((s) => s.key === activeStepKey);
    const currentStepMeta = STEPS[currentStepIdx >= 0 ? currentStepIdx : 0];

    const goToStep = (stepKey, options = {}) => {
        if (stepBusy) return;
        setStepInitialProblemsOnly(Boolean(options?.problemsOnly));
        setActiveStepKey(stepKey);
    };

    const goBackToStart = () => {
        if (stepBusy) return;
        setActiveJob(null);
        setCompletedResult(null);
        setStepInitialProblemsOnly(false);
        fetchJobs(1);
    };

    return (
        <div className="mx-auto space-y-5 max-w-5xl min-w-0" data-testid="migration-page">
            {/* Page Header */}
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                    <div className="w-10 h-10 rounded-xl bg-primary/10 text-primary flex items-center justify-center shrink-0">
                        <Upload size={20} />
                    </div>
                    <div className="min-w-0">
                        <h1 className="text-2xl font-bold text-zinc-900 dark:text-white">Migration</h1>
                        <p className="text-sm text-zinc-500">Import old supplement and Khata records</p>
                    </div>
                </div>

                {(activeJob || completedResult) && (
                    <button
                        type="button"
                        onClick={goBackToStart}
                        disabled={stepBusy}
                        data-testid="migration-back-to-start"
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs font-semibold text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50"
                    >
                        <ArrowLeft size={14} /> Back to start
                    </button>
                )}
            </div>

            {completedResult ? (
                <div
                    className="bg-surface-light dark:bg-surface-dark p-4 sm:p-6 rounded-xl border border-zinc-200 dark:border-zinc-800 shadow-sm space-y-5"
                    data-testid="migration-import-success"
                >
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
                                {completedResult.counts?.customersCreated ?? 0}
                            </p>
                        </div>
                        <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-800/60 border border-zinc-200 dark:border-zinc-700">
                            <p className="text-xs text-zinc-500">Stock items</p>
                            <p className="text-xl font-bold text-zinc-900 dark:text-white" data-testid="migration-created-stock">
                                {completedResult.counts?.stockCreated ?? 0}
                            </p>
                        </div>
                        <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-800/60 border border-zinc-200 dark:border-zinc-700">
                            <p className="text-xs text-zinc-500">Old sales</p>
                            <p className="text-xl font-bold text-zinc-900 dark:text-white" data-testid="migration-created-sales">
                                {completedResult.counts?.salesCreated ?? 0}
                            </p>
                        </div>
                        <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-800/60 border border-zinc-200 dark:border-zinc-700">
                            <p className="text-xs text-zinc-500">Entries</p>
                            <p className="text-xl font-bold text-zinc-900 dark:text-white" data-testid="migration-created-entries">
                                {completedResult.counts?.entriesCreated ?? 0}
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
            ) : !activeJob ? (
                <StartView
                    jobs={jobs}
                    jobsLoading={jobsLoading}
                    jobsPage={jobsPage}
                    jobsTotalPages={jobsTotalPages}
                    onJobsPageChange={(p) => setJobsPage(p)}
                    hasDraft={hasDraft}
                    startingJob={startingJob}
                    onStartOrContinue={handleStartOrContinue}
                    undoError={undoError}
                    undoingJobId={undoingJobId}
                    undoConfirmJob={undoConfirmJob}
                    onRequestUndo={(job) => {
                        setUndoError('');
                        setUndoConfirmJob(job);
                    }}
                    onCancelUndo={() => setUndoConfirmJob(null)}
                    onConfirmUndo={handleConfirmUndo}
                />
            ) : (
                <div className="space-y-4">
                    {/* 5-step Stepper */}
                    <nav
                        aria-label="Migration steps"
                        data-testid="migration-stepper"
                        className="bg-surface-light dark:bg-surface-dark p-3 rounded-xl border border-zinc-200 dark:border-zinc-800 shadow-sm"
                    >
                        <div className="flex flex-wrap gap-2">
                            {STEPS.map((step) => {
                                const isActive = step.key === activeStepKey;
                                const stepInfo = activeJob.steps?.[step.key];
                                const isDone = Boolean(stepInfo?.uploaded);
                                const hasProb = (stepInfo?.problemCount ?? 0) > 0;
                                return (
                                    <button
                                        key={step.key}
                                        type="button"
                                        disabled={stepBusy}
                                        onClick={() => goToStep(step.key)}
                                        data-testid={`migration-stepper-${step.key}`}
                                        aria-current={isActive ? 'step' : undefined}
                                        className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
                                            isActive
                                                ? 'bg-primary text-white shadow-sm'
                                                : isDone
                                                    ? 'bg-emerald-50 dark:bg-emerald-900/20 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800'
                                                    : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200 dark:hover:bg-zinc-700'
                                        }`}
                                    >
                                        <span>{step.num}. {step.shortLabel}</span>
                                        {isDone && !hasProb && <Check size={13} />}
                                        {hasProb && <AlertTriangle size={13} className={isActive ? 'text-amber-200' : 'text-amber-500'} />}
                                    </button>
                                );
                            })}
                        </div>
                    </nav>

                    {currentStepMeta.key !== 'review' ? (
                        <UploadStep
                            key={currentStepMeta.key}
                            jobId={activeJob.id}
                            stepMeta={currentStepMeta}
                            stepSummary={activeJob.steps?.[currentStepMeta.key]}
                            initialProblemsOnly={stepInitialProblemsOnly}
                            onStepUpdated={handleStepUpdated}
                            onJobUpdated={setActiveJob}
                            onBusyChange={setStepBusy}
                            onBack={() => {
                                if (currentStepIdx > 0) goToStep(STEPS[currentStepIdx - 1].key);
                            }}
                            onNext={() => {
                                if (currentStepIdx < STEPS.length - 1) goToStep(STEPS[currentStepIdx + 1].key);
                            }}
                        />
                    ) : (
                        <ReviewStep
                            job={activeJob}
                            onJobUpdated={setActiveJob}
                            onGoToStep={goToStep}
                            onBack={() => goToStep('transactions')}
                            onImportDone={handleImportDone}
                            onNavigate={onNavigate}
                        />
                    )}
                </div>
            )}
        </div>
    );
}
