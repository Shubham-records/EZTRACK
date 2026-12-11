"use client";

import React, { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowLeft,
  AlertCircle,
  CheckCircle2,
  KeyRound,
  Copy,
  Check,
  Trash2,
  Calendar,
  Building2,
  Users,
  UserCheck,
  GitBranch,
  AlertTriangle,
} from "lucide-react";
import { saFetch } from "./saApi";

function toDateInput(iso) {
  if (!iso) return "";
  return String(iso).slice(0, 10);
}

function dateInputToIso(val, endOfDay = false) {
  if (!val || !val.trim()) return null;
  const suffix = endOfDay ? "T23:59:59.000Z" : "T00:00:00.000Z";
  const d = new Date(`${val.trim()}${suffix}`);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

function parseOptionalLimit(val) {
  if (val === "" || val === null || val === undefined) return null;
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.floor(n);
}

function formatDateTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("en-IN", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function GymDetailPage() {
  const router = useRouter();
  const [gymId, setGymId] = useState("");
  const [idChecked, setIdChecked] = useState(false);

  useEffect(() => {
    if (typeof window !== "undefined") {
      const id = new URLSearchParams(window.location.search).get("id");
      if (id) setGymId(id);
    }
    setIdChecked(true);
  }, []);

  const [gym, setGym] = useState(null);
  const [plans, setPlans] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  // Subscription form state
  const [planTierId, setPlanTierId] = useState("");
  const [status, setStatus] = useState("trial");
  const [trialEndsAt, setTrialEndsAt] = useState("");
  const [currentPeriodStart, setCurrentPeriodStart] = useState("");
  const [currentPeriodEnd, setCurrentPeriodEnd] = useState("");
  const [maxMembers, setMaxMembers] = useState("");
  const [maxStaff, setMaxStaff] = useState("");
  const [maxBranches, setMaxBranches] = useState("");
  const [subSaving, setSubSaving] = useState(false);
  const [subMsg, setSubMsg] = useState({ type: "", text: "" });

  // Reset owner password state
  const [showResetConfirm, setShowResetConfirm] = useState(false);
  const [resetLoading, setResetLoading] = useState(false);
  const [tempPassword, setTempPassword] = useState("");
  const [copiedTemp, setCopiedTemp] = useState(false);
  const [resetError, setResetError] = useState("");

  // Purge danger zone state
  const [confirmGymName, setConfirmGymName] = useState("");
  const [purging, setPurging] = useState(false);
  const [purgeError, setPurgeError] = useState("");

  const applySubToForm = useCallback((sub) => {
    setPlanTierId(sub?.planTierId || "");
    setStatus(sub?.status || "trial");
    setTrialEndsAt(toDateInput(sub?.trialEndsAt));
    setCurrentPeriodStart(toDateInput(sub?.currentPeriodStart));
    setCurrentPeriodEnd(toDateInput(sub?.currentPeriodEnd));
    setMaxMembers(
      sub?.maxMembers !== null && sub?.maxMembers !== undefined
        ? String(sub.maxMembers)
        : ""
    );
    setMaxStaff(
      sub?.maxStaff !== null && sub?.maxStaff !== undefined
        ? String(sub.maxStaff)
        : ""
    );
    setMaxBranches(
      sub?.maxBranches !== null && sub?.maxBranches !== undefined
        ? String(sub.maxBranches)
        : ""
    );
  }, []);

  const loadData = useCallback(async () => {
    if (!gymId) {
      if (idChecked) {
        setError("Missing gym id");
        setLoading(false);
      }
      return;
    }
    setLoading(true);
    setError("");
    try {
      const [gymData, plansData] = await Promise.all([
        saFetch(`/api/superadmin/gyms/${gymId}`),
        saFetch("/api/superadmin/plans?include_inactive=true"),
      ]);
      setGym(gymData);
      setPlans(Array.isArray(plansData) ? plansData : []);
      applySubToForm(gymData?.subscription);
    } catch (err) {
      setError(err?.message || "Failed to load gym details");
    } finally {
      setLoading(false);
    }
  }, [gymId, idChecked, applySubToForm]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const handlePlanChange = (nextPlanTierId) => {
    setPlanTierId(nextPlanTierId);
    const chosen = plans.find((p) => p.id === nextPlanTierId);
    if (chosen) {
      setMaxMembers(
        chosen.maxMembers !== null && chosen.maxMembers !== undefined
          ? String(chosen.maxMembers)
          : ""
      );
      setMaxStaff(
        chosen.maxStaff !== null && chosen.maxStaff !== undefined
          ? String(chosen.maxStaff)
          : ""
      );
      setMaxBranches(
        chosen.maxBranches !== null && chosen.maxBranches !== undefined
          ? String(chosen.maxBranches)
          : ""
      );
    }
  };

  const patchSubscription = async (payload, successMessage) => {
    setSubSaving(true);
    setSubMsg({ type: "", text: "" });
    try {
      const updated = await saFetch(`/api/superadmin/gyms/${gymId}/subscription`, {
        method: "PATCH",
        body: payload,
      });
      setGym((prev) => (prev ? { ...prev, subscription: updated } : prev));
      applySubToForm(updated);
      setSubMsg({ type: "success", text: successMessage });
    } catch (err) {
      setSubMsg({
        type: "error",
        text: err?.message || "Failed to update subscription",
      });
    } finally {
      setSubSaving(false);
    }
  };

  const handleSubSubmit = async (e) => {
    e.preventDefault();
    const orig = gym?.subscription || {};
    const payload = {
      status,
      maxMembers: parseOptionalLimit(maxMembers),
      maxStaff: parseOptionalLimit(maxStaff),
      maxBranches: parseOptionalLimit(maxBranches),
    };
    // Only send fields the admin actually changed so untouched timestamps keep their exact time.
    if ((planTierId || "") !== (orig.planTierId || "")) {
      payload.planTierId = planTierId || null;
    }
    if (trialEndsAt !== toDateInput(orig.trialEndsAt)) {
      payload.trialEndsAt = dateInputToIso(trialEndsAt, true);
    }
    if (currentPeriodStart !== toDateInput(orig.currentPeriodStart)) {
      payload.currentPeriodStart = dateInputToIso(currentPeriodStart, false);
    }
    if (currentPeriodEnd !== toDateInput(orig.currentPeriodEnd)) {
      payload.currentPeriodEnd = dateInputToIso(currentPeriodEnd, true);
    }
    await patchSubscription(payload, "Subscription updated.");
  };

  const handleExtendTrial7d = async () => {
    const existingMs = gym?.subscription?.trialEndsAt
      ? new Date(gym.subscription.trialEndsAt).getTime()
      : 0;
    const baseMs = Number.isFinite(existingMs) ? Math.max(Date.now(), existingMs) : Date.now();
    const nextEnd = new Date(baseMs + 7 * 24 * 60 * 60 * 1000).toISOString();
    await patchSubscription(
      { status: "trial", trialEndsAt: nextEnd },
      "Trial extended by 7 days."
    );
  };

  const handleActivateDuration = async (months, years, label) => {
    const start = new Date();
    const end = new Date(start.getTime());
    if (months) end.setMonth(end.getMonth() + months);
    if (years) end.setFullYear(end.getFullYear() + years);
    await patchSubscription(
      {
        status: "active",
        currentPeriodStart: start.toISOString(),
        currentPeriodEnd: end.toISOString(),
      },
      `Activated subscription for ${label}.`
    );
  };

  const handleResetPassword = async () => {
    setResetLoading(true);
    setResetError("");
    setTempPassword("");
    try {
      const data = await saFetch(`/api/superadmin/gyms/${gymId}/reset-owner-password`, {
        method: "POST",
      });
      setTempPassword(data?.temporaryPassword || "");
      setCopiedTemp(false);
      setShowResetConfirm(false);
    } catch (err) {
      setResetError(err?.message || "Failed to reset owner password");
      setShowResetConfirm(false);
    } finally {
      setResetLoading(false);
    }
  };

  const handleCopyTemp = async () => {
    if (!tempPassword) return;
    try {
      await navigator.clipboard.writeText(tempPassword);
      setCopiedTemp(true);
      setTimeout(() => setCopiedTemp(false), 2000);
    } catch {
      // ignore clipboard restrictions
    }
  };

  const handlePurgeGym = async (e) => {
    e.preventDefault();
    if (!gym || confirmGymName !== gym.gymname) return;
    setPurging(true);
    setPurgeError("");
    try {
      await saFetch(`/api/superadmin/gyms/${gymId}/purge`, {
        method: "POST",
        body: { confirmGymName },
      });
      router.push("/superadmin/gyms");
    } catch (err) {
      setPurgeError(err?.message || "Failed to purge gym");
      setPurging(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-[320px]">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
      </div>
    );
  }

  if (error || !gym) {
    return (
      <div className="space-y-4">
        <Link
          href="/superadmin/gyms"
          className="inline-flex items-center gap-1.5 text-sm font-medium text-zinc-600 dark:text-zinc-400 hover:text-primary"
        >
          <ArrowLeft size={16} />
          <span>Back to Gyms</span>
        </Link>
        <div className="flex items-center gap-2.5 p-4 rounded-xl bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-sm">
          <AlertCircle size={18} className="shrink-0" />
          <span>{error || "Gym not found"}</span>
        </div>
      </div>
    );
  }

  const sub = gym.subscription;

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div className="space-y-1">
          <Link
            href="/superadmin/gyms"
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-zinc-500 hover:text-primary"
          >
            <ArrowLeft size={14} />
            <span>Back to Gyms</span>
          </Link>
          <div className="flex items-center gap-3 flex-wrap">
            <h1 className="text-2xl font-bold text-zinc-900 dark:text-white tracking-tight">
              {gym.gymname}
            </h1>
            {gym.isDeleted && (
              <span className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300">
                Soft Deleted
              </span>
            )}
            {sub?.status && (
              <span className="px-2.5 py-0.5 rounded-full text-xs font-semibold bg-primary/10 text-primary">
                {sub.status}
              </span>
            )}
          </div>
          <p className="text-xs text-zinc-500 font-mono">ID: {gym.id}</p>
        </div>

        <button
          type="button"
          onClick={() => setShowResetConfirm(true)}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-surface-light dark:bg-surface-dark text-sm font-semibold text-zinc-800 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors cursor-pointer self-start sm:self-auto"
        >
          <KeyRound size={16} />
          <span>Reset Owner Password</span>
        </button>
      </div>

      {sub?.purgeAfter && (
        <div className="flex items-start gap-3 p-4 rounded-xl bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-sm">
          <AlertTriangle size={18} className="shrink-0 mt-0.5" />
          <div>
            <p className="font-bold">Scheduled for Purge: {formatDateTime(sub.purgeAfter)}</p>
            {sub.readOnlyReason && (
              <p className="text-xs mt-0.5">Read-only reason: {sub.readOnlyReason}</p>
            )}
          </div>
        </div>
      )}

      {resetError && (
        <div className="flex items-center gap-2.5 p-4 rounded-xl bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-sm">
          <AlertCircle size={18} className="shrink-0" />
          <span>{resetError}</span>
        </div>
      )}

      {tempPassword && (
        <div className="p-4 rounded-xl bg-amber-50 dark:bg-amber-900/20 border border-amber-300 dark:border-amber-700 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <p className="text-sm font-bold text-amber-900 dark:text-amber-200">
              Temporary Owner Password (shown once — copy now)
            </p>
            <button
              type="button"
              onClick={() => setTempPassword("")}
              className="text-xs text-amber-700 dark:text-amber-300 hover:underline cursor-pointer"
            >
              Dismiss
            </button>
          </div>
          <div className="flex items-center gap-2">
            <code className="flex-1 px-3 py-2 rounded-lg bg-white dark:bg-zinc-900 border border-amber-200 dark:border-amber-800 font-mono text-sm text-zinc-900 dark:text-white select-all">
              {tempPassword}
            </code>
            <button
              type="button"
              onClick={handleCopyTemp}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold cursor-pointer"
            >
              {copiedTemp ? <Check size={14} /> : <Copy size={14} />}
              <span>{copiedTemp ? "Copied" : "Copy"}</span>
            </button>
          </div>
        </div>
      )}

      {/* Overview Stats + Owner Contact */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="bg-surface-light dark:bg-surface-dark p-6 rounded-xl border border-zinc-200 dark:border-zinc-800 shadow-sm space-y-4">
          <h2 className="text-sm font-bold uppercase tracking-wider text-zinc-500">
            Owner & Account
          </h2>
          <dl className="space-y-2.5 text-sm">
            <div className="flex justify-between gap-2">
              <dt className="text-zinc-500">Username</dt>
              <dd className="font-mono font-medium text-zinc-900 dark:text-white">
                {gym.ownerContact?.username || gym.username}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-zinc-500">Email</dt>
              <dd className="font-medium text-zinc-900 dark:text-white truncate">
                {gym.ownerContact?.email || gym.email || "—"}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-zinc-500">Phone</dt>
              <dd className="font-medium text-zinc-900 dark:text-white">
                {gym.ownerContact?.phone || "—"}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-zinc-500">WhatsApp</dt>
              <dd className="font-medium text-zinc-900 dark:text-white">
                {gym.ownerContact?.whatsapp || "—"}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-zinc-500">Created</dt>
              <dd className="text-zinc-700 dark:text-zinc-300">
                {formatDateTime(gym.createdAt)}
              </dd>
            </div>
          </dl>
        </div>

        <div className="bg-surface-light dark:bg-surface-dark p-6 rounded-xl border border-zinc-200 dark:border-zinc-800 shadow-sm space-y-4">
          <h2 className="text-sm font-bold uppercase tracking-wider text-zinc-500">
            Usage
          </h2>
          <div className="grid grid-cols-3 gap-3">
            <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800">
              <Users size={15} className="text-primary mb-1" />
              <p className="text-xl font-extrabold text-zinc-900 dark:text-white">
                {gym.memberCount ?? 0}
              </p>
              <p className="text-[11px] text-zinc-500">Members</p>
            </div>
            <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800">
              <UserCheck size={15} className="text-primary mb-1" />
              <p className="text-xl font-extrabold text-zinc-900 dark:text-white">
                {gym.staffCount ?? 0}
              </p>
              <p className="text-[11px] text-zinc-500">Staff</p>
            </div>
            <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800">
              <GitBranch size={15} className="text-primary mb-1" />
              <p className="text-xl font-extrabold text-zinc-900 dark:text-white">
                {gym.branchCount ?? 0}
              </p>
              <p className="text-[11px] text-zinc-500">Branches</p>
            </div>
          </div>
          {gym.isDeleted && (
            <div className="text-xs text-rose-600 dark:text-rose-400">
              Deleted at: {formatDateTime(gym.deletedAt)}
              {gym.deleteReason ? ` (${gym.deleteReason})` : ""}
            </div>
          )}
        </div>

        <div className="bg-surface-light dark:bg-surface-dark p-6 rounded-xl border border-zinc-200 dark:border-zinc-800 shadow-sm space-y-3">
          <div className="flex items-center gap-2">
            <Building2 size={16} className="text-primary" />
            <h2 className="text-sm font-bold uppercase tracking-wider text-zinc-500">
              Branches ({gym.branches?.length || 0})
            </h2>
          </div>
          {!gym.branches || gym.branches.length === 0 ? (
            <p className="text-sm text-zinc-500">No active branches.</p>
          ) : (
            <ul className="space-y-2 max-h-40 overflow-y-auto">
              {gym.branches.map((b) => (
                <li
                  key={b.id}
                  className="flex items-center justify-between text-sm p-2 rounded-lg bg-zinc-50 dark:bg-zinc-900/60"
                >
                  <span className="font-medium text-zinc-900 dark:text-white truncate">
                    {b.displayName || b.name}
                  </span>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {b.isDefault && (
                      <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-primary/10 text-primary">
                        Default
                      </span>
                    )}
                    <span
                      className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${
                        b.isActive
                          ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300"
                          : "bg-zinc-200 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400"
                      }`}
                    >
                      {b.isActive ? "Active" : "Inactive"}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      {/* Subscription Editor */}
      <div className="bg-surface-light dark:bg-surface-dark p-6 rounded-xl border border-zinc-200 dark:border-zinc-800 shadow-sm space-y-5">
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4 border-b border-zinc-200 dark:border-zinc-800 pb-4">
          <div>
            <h2 className="text-lg font-bold text-zinc-900 dark:text-white">
              Subscription & Limits
            </h2>
            <p className="text-xs text-zinc-500">
              Current plan code:{" "}
              <span className="font-mono font-semibold text-zinc-800 dark:text-zinc-200">
                {sub?.plan || "none"}
              </span>
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={subSaving}
              onClick={handleExtendTrial7d}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/20 text-amber-800 dark:text-amber-300 text-xs font-semibold hover:bg-amber-100 dark:hover:bg-amber-900/40 cursor-pointer disabled:opacity-50"
            >
              <Calendar size={13} />
              <span>Extend trial +7 days</span>
            </button>
            <button
              type="button"
              disabled={subSaving}
              onClick={() => handleActivateDuration(1, 0, "1 month")}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-emerald-300 dark:border-emerald-700 bg-emerald-50 dark:bg-emerald-900/20 text-emerald-800 dark:text-emerald-300 text-xs font-semibold hover:bg-emerald-100 dark:hover:bg-emerald-900/40 cursor-pointer disabled:opacity-50"
            >
              <span>Activate 1 month</span>
            </button>
            <button
              type="button"
              disabled={subSaving}
              onClick={() => handleActivateDuration(0, 1, "1 year")}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-emerald-300 dark:border-emerald-700 bg-emerald-50 dark:bg-emerald-900/20 text-emerald-800 dark:text-emerald-300 text-xs font-semibold hover:bg-emerald-100 dark:hover:bg-emerald-900/40 cursor-pointer disabled:opacity-50"
            >
              <span>Activate 1 year</span>
            </button>
          </div>
        </div>

        {subMsg.text && (
          <div
            className={`flex items-center gap-2 p-3 rounded-lg text-sm border ${
              subMsg.type === "success"
                ? "bg-emerald-50 dark:bg-emerald-900/20 border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300"
                : "bg-rose-50 dark:bg-rose-900/20 border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300"
            }`}
          >
            {subMsg.type === "success" ? (
              <CheckCircle2 size={16} className="shrink-0" />
            ) : (
              <AlertCircle size={16} className="shrink-0" />
            )}
            <span>{subMsg.text}</span>
          </div>
        )}

        <form onSubmit={handleSubSubmit} className="space-y-5">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1.5">
                Plan Tier
              </label>
              <select
                value={planTierId}
                onChange={(e) => handlePlanChange(e.target.value)}
                className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3.5 py-2.5 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
              >
                <option value="">— Unassigned / Custom —</option>
                {plans.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.code}){p.isActive ? "" : " [Inactive]"}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1.5">
                Status
              </label>
              <select
                value={status}
                onChange={(e) => setStatus(e.target.value)}
                className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3.5 py-2.5 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
              >
                <option value="trial">trial</option>
                <option value="active">active</option>
                <option value="past_due">past_due</option>
                <option value="cancelled">cancelled</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1.5">
                Trial Ends At
              </label>
              <input
                type="date"
                value={trialEndsAt}
                onChange={(e) => setTrialEndsAt(e.target.value)}
                className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3.5 py-2.5 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1.5">
                Current Period Start
              </label>
              <input
                type="date"
                value={currentPeriodStart}
                onChange={(e) => setCurrentPeriodStart(e.target.value)}
                className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3.5 py-2.5 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1.5">
                Current Period End
              </label>
              <input
                type="date"
                value={currentPeriodEnd}
                onChange={(e) => setCurrentPeriodEnd(e.target.value)}
                className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3.5 py-2.5 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1.5">
                Max Members (empty = unlimited)
              </label>
              <input
                type="number"
                min={0}
                value={maxMembers}
                onChange={(e) => setMaxMembers(e.target.value)}
                placeholder="Unlimited"
                className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3.5 py-2.5 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1.5">
                Max Staff (empty = unlimited)
              </label>
              <input
                type="number"
                min={0}
                value={maxStaff}
                onChange={(e) => setMaxStaff(e.target.value)}
                placeholder="Unlimited"
                className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3.5 py-2.5 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1.5">
                Max Branches (empty = unlimited)
              </label>
              <input
                type="number"
                min={0}
                value={maxBranches}
                onChange={(e) => setMaxBranches(e.target.value)}
                placeholder="Unlimited"
                className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3.5 py-2.5 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
              />
            </div>
          </div>

          <div className="flex justify-end">
            <button
              type="submit"
              data-testid="sa-sub-save"
              disabled={subSaving}
              className="px-5 py-2.5 rounded-lg bg-primary hover:bg-green-700 text-white text-sm font-semibold transition-colors cursor-pointer disabled:opacity-50"
            >
              {subSaving ? "Saving..." : "Save Subscription"}
            </button>
          </div>
        </form>
      </div>

      {/* Danger Zone */}
      <div className="bg-surface-light dark:bg-surface-dark p-6 rounded-xl border border-rose-300 dark:border-rose-800/80 shadow-sm space-y-4">
        <div className="flex items-center gap-2 text-rose-600 dark:text-rose-400">
          <Trash2 size={18} />
          <h2 className="text-lg font-bold">Danger Zone</h2>
        </div>
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          Permanently delete <strong className="text-zinc-900 dark:text-white">{gym.gymname}</strong> and
          all associated members, staff, invoices, branches, and logs. This cannot be undone.
        </p>

        {purgeError && (
          <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-sm">
            {purgeError}
          </div>
        )}

        <form onSubmit={handlePurgeGym} className="flex flex-col sm:flex-row gap-3 items-stretch sm:items-end">
          <div className="flex-1 max-w-md">
            <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1.5">
              Type exact gym name ({gym.gymname}) to confirm
            </label>
            <input
              type="text"
              value={confirmGymName}
              onChange={(e) => setConfirmGymName(e.target.value)}
              placeholder={gym.gymname}
              className="w-full bg-white dark:bg-zinc-900 border border-rose-200 dark:border-rose-800 rounded-lg px-3.5 py-2 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-rose-500"
            />
          </div>
          <button
            type="submit"
            disabled={purging || confirmGymName !== gym.gymname}
            className="px-4 py-2 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-sm font-semibold transition-colors cursor-pointer disabled:opacity-40"
          >
            {purging ? "Purging..." : "Delete gym permanently"}
          </button>
        </form>
      </div>

      {/* Confirm Reset Password Modal */}
      {showResetConfirm && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4"
          onClick={() => !resetLoading && setShowResetConfirm(false)}
        >
          <div
            className="bg-surface-light dark:bg-surface-dark border border-zinc-200 dark:border-zinc-800 rounded-2xl shadow-xl max-w-md w-full p-6 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-lg font-bold text-zinc-900 dark:text-white">
              Reset Owner Password?
            </h3>
            <p className="text-sm text-zinc-600 dark:text-zinc-400">
              This will generate a new temporary password for{" "}
              <strong className="text-zinc-900 dark:text-white">{gym.gymname}</strong> and
              revoke active owner refresh tokens.
            </p>
            <div className="flex justify-end gap-3 pt-2">
              <button
                type="button"
                disabled={resetLoading}
                onClick={() => setShowResetConfirm(false)}
                className="px-4 py-2 rounded-lg border border-zinc-200 dark:border-zinc-700 text-sm font-medium text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={resetLoading}
                onClick={handleResetPassword}
                className="px-4 py-2 rounded-lg bg-primary hover:bg-green-700 text-white text-sm font-semibold cursor-pointer disabled:opacity-50"
              >
                {resetLoading ? "Resetting..." : "Confirm Reset"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
