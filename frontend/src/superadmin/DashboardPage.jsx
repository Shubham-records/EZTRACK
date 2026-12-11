"use client";

import React, { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
  Building2,
  Users,
  UserCheck,
  TrendingUp,
  Clock,
  RefreshCw,
  AlertCircle,
  ArrowRight,
} from "lucide-react";
import { saFetch } from "./saApi";

const STATUS_META = {
  trial: {
    label: "Trial",
    badge: "bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300",
    bar: "bg-amber-500",
  },
  active: {
    label: "Active",
    badge: "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-300",
    bar: "bg-emerald-500",
  },
  past_due: {
    label: "Past Due",
    badge: "bg-rose-100 text-rose-800 dark:bg-rose-900/30 dark:text-rose-300",
    bar: "bg-rose-500",
  },
  cancelled: {
    label: "Cancelled",
    badge: "bg-zinc-200 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300",
    bar: "bg-zinc-500",
  },
};

function StatCard({ title, value, subtitle, icon: Icon, tone = "neutral" }) {
  const toneClass =
    tone === "success"
      ? "text-emerald-600 dark:text-emerald-400"
      : tone === "warning"
        ? "text-amber-600 dark:text-amber-400"
        : tone === "danger"
          ? "text-rose-600 dark:text-rose-400"
          : "text-zinc-900 dark:text-white";

  return (
    <div className="bg-surface-light dark:bg-surface-dark p-6 rounded-xl border border-zinc-200 dark:border-zinc-800 shadow-sm flex flex-col justify-between">
      <div className="flex items-center justify-between mb-3">
        <span className="text-xs font-bold text-zinc-500 uppercase tracking-wider">
          {title}
        </span>
        {Icon && (
          <div className="w-8 h-8 rounded-lg bg-zinc-100 dark:bg-zinc-800 flex items-center justify-center text-zinc-500 dark:text-zinc-400">
            <Icon size={16} />
          </div>
        )}
      </div>
      <div>
        <p className={`text-3xl font-extrabold tracking-tight ${toneClass}`}>
          {typeof value === "number" ? value.toLocaleString() : value}
        </p>
        {subtitle && (
          <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">{subtitle}</p>
        )}
      </div>
    </div>
  );
}

export default function DashboardPage() {
  const [stats, setStats] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const loadDashboard = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const data = await saFetch("/api/superadmin/dashboard");
      setStats(data);
    } catch (err) {
      setError(err?.message || "Failed to load dashboard metrics");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadDashboard();
  }, [loadDashboard]);

  if (loading && !stats) {
    return (
      <div className="flex items-center justify-center min-h-[320px]">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
      </div>
    );
  }

  const gymsByStatus = stats?.gymsByStatus || {};
  const knownStatuses = ["trial", "active", "past_due", "cancelled"];
  const extraStatuses = Object.keys(gymsByStatus).filter(
    (k) => !knownStatuses.includes(k)
  );
  const allStatuses = [...knownStatuses, ...extraStatuses];

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-zinc-900 dark:text-white tracking-tight">
            Platform Dashboard
          </h1>
          <p className="text-sm text-zinc-500 dark:text-zinc-400">
            Overview of registered gyms, subscriptions, members, and staff across EZTRACK.
          </p>
        </div>
        <button
          type="button"
          onClick={loadDashboard}
          disabled={loading}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-surface-light dark:bg-surface-dark text-sm font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-zinc-800 transition-colors cursor-pointer disabled:opacity-50 self-start sm:self-auto"
        >
          <RefreshCw size={15} className={loading ? "animate-spin" : ""} />
          <span>Refresh</span>
        </button>
      </div>

      {error && (
        <div className="flex items-center gap-2.5 p-4 rounded-xl bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-sm">
          <AlertCircle size={18} className="shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {stats && (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            <StatCard
              title="Total Gyms"
              value={stats.totalGyms ?? 0}
              subtitle={
                stats.deletedGyms > 0
                  ? `${stats.deletedGyms} soft-deleted`
                  : "Active tenant accounts"
              }
              icon={Building2}
              tone="success"
            />
            <StatCard
              title="Total Members"
              value={stats.totalMembers ?? 0}
              subtitle="Active members across all gyms"
              icon={Users}
            />
            <StatCard
              title="Total Active Staff"
              value={stats.totalActiveStaff ?? 0}
              subtitle="Staff & manager accounts"
              icon={UserCheck}
            />
            <StatCard
              title="New Gyms (7d)"
              value={stats.newGyms7d ?? 0}
              subtitle="Signed up in the last 7 days"
              icon={TrendingUp}
              tone="success"
            />
            <StatCard
              title="New Gyms (30d)"
              value={stats.newGyms30d ?? 0}
              subtitle="Signed up in the last 30 days"
              icon={TrendingUp}
            />
            <StatCard
              title="Trials Ending (7d)"
              value={stats.trialsEnding7d ?? 0}
              subtitle="Expiring within the next 7 days"
              icon={Clock}
              tone={(stats.trialsEnding7d ?? 0) > 0 ? "warning" : "neutral"}
            />
          </div>

          <div className="bg-surface-light dark:bg-surface-dark p-6 rounded-xl border border-zinc-200 dark:border-zinc-800 shadow-sm space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-bold text-zinc-900 dark:text-white">
                Gyms by Subscription Status
              </h2>
              <Link
                href="/superadmin/gyms"
                className="inline-flex items-center gap-1 text-xs font-semibold text-primary hover:underline"
              >
                <span>View all gyms</span>
                <ArrowRight size={14} />
              </Link>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
              {allStatuses.map((statusKey) => {
                const count = gymsByStatus[statusKey] ?? 0;
                const meta = STATUS_META[statusKey] || {
                  label: statusKey,
                  badge: "bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300",
                };
                return (
                  <Link
                    key={statusKey}
                    href={`/superadmin/gyms`}
                    className="p-4 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/50 hover:border-primary/40 transition-colors"
                  >
                    <span
                      className={`inline-block px-2.5 py-0.5 rounded-full text-xs font-semibold ${meta.badge}`}
                    >
                      {meta.label}
                    </span>
                    <p className="text-2xl font-extrabold text-zinc-900 dark:text-white mt-3">
                      {count.toLocaleString()}
                    </p>
                  </Link>
                );
              })}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
