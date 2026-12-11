"use client";

import React, { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Search,
  ChevronLeft,
  ChevronRight,
  AlertCircle,
  UserSearch,
  ExternalLink,
  AlertTriangle,
} from "lucide-react";
import { saFetch } from "./saApi";

const STATUS_BADGE = {
  trial: "bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300",
  active: "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-300",
  past_due: "bg-rose-100 text-rose-800 dark:bg-rose-900/30 dark:text-rose-300",
  cancelled: "bg-zinc-200 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300",
};

function formatDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("en-IN", {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

export default function GymsPage() {
  const router = useRouter();

  // Table query state
  const [searchInput, setSearchInput] = useState("");
  const [debouncedQ, setDebouncedQ] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [planFilter, setPlanFilter] = useState("");
  const [includeDeleted, setIncludeDeleted] = useState(false);
  const [page, setPage] = useState(1);
  const pageSize = 25;

  // Data state
  const [gyms, setGyms] = useState([]);
  const [total, setTotal] = useState(0);
  const [plans, setPlans] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  // Lookup state
  const [lookupInput, setLookupInput] = useState("");
  const [lookupResults, setLookupResults] = useState(null);
  const [lookupLoading, setLookupLoading] = useState(false);
  const [lookupError, setLookupError] = useState("");

  // Debounce search box
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQ(searchInput.trim());
      setPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [searchInput]);

  // Fetch plan options once for filter dropdown
  useEffect(() => {
    let cancelled = false;
    saFetch("/api/superadmin/plans?include_inactive=true")
      .then((data) => {
        if (!cancelled && Array.isArray(data)) {
          setPlans(data);
        }
      })
      .catch(() => {
        // Non-blocking: plan dropdown still allows All Plans
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const fetchGyms = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const params = new URLSearchParams();
      params.set("page", String(page));
      params.set("page_size", String(pageSize));
      if (debouncedQ) params.set("q", debouncedQ);
      if (statusFilter) params.set("status", statusFilter);
      if (planFilter) params.set("plan", planFilter);
      if (includeDeleted) params.set("include_deleted", "true");

      const data = await saFetch(`/api/superadmin/gyms?${params.toString()}`);
      setGyms(Array.isArray(data?.items) ? data.items : []);
      setTotal(typeof data?.total === "number" ? data.total : 0);
    } catch (err) {
      setError(err?.message || "Failed to load gyms");
    } finally {
      setLoading(false);
    }
  }, [page, debouncedQ, statusFilter, planFilter, includeDeleted]);

  useEffect(() => {
    fetchGyms();
  }, [fetchGyms]);

  const handleLookup = async (e) => {
    e.preventDefault();
    const cleaned = lookupInput.trim();
    if (!cleaned) {
      setLookupResults(null);
      setLookupError("");
      return;
    }
    setLookupLoading(true);
    setLookupError("");
    try {
      const data = await saFetch(
        `/api/superadmin/lookup?identifier=${encodeURIComponent(cleaned)}`
      );
      setLookupResults(Array.isArray(data) ? data : []);
    } catch (err) {
      setLookupError(err?.message || "Lookup failed");
    } finally {
      setLookupLoading(false);
    }
  };

  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-zinc-900 dark:text-white tracking-tight">
          Gyms
        </h1>
        <p className="text-sm text-zinc-500 dark:text-zinc-400">
          Browse tenant gyms, inspect subscriptions, or look up any owner or staff identifier.
        </p>
      </div>

      {/* Account / Identifier Lookup */}
      <div className="bg-surface-light dark:bg-surface-dark p-5 rounded-xl border border-zinc-200 dark:border-zinc-800 shadow-sm space-y-4">
        <div className="flex items-center gap-2 text-sm font-bold text-zinc-900 dark:text-white">
          <UserSearch size={17} className="text-primary" />
          <span>Identity Lookup</span>
        </div>
        <form onSubmit={handleLookup} className="flex flex-col sm:flex-row gap-3">
          <input
            type="text"
            value={lookupInput}
            onChange={(e) => setLookupInput(e.target.value)}
            placeholder="Exact username or email (owner or staff)..."
            className="flex-1 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-4 py-2 text-sm text-zinc-900 dark:text-white focus:ring-2 focus:ring-primary focus:border-transparent outline-none"
          />
          <div className="flex gap-2">
            <button
              type="submit"
              disabled={lookupLoading}
              className="px-4 py-2 rounded-lg bg-primary hover:bg-green-700 text-white text-sm font-semibold transition-colors cursor-pointer disabled:opacity-50"
            >
              {lookupLoading ? "Looking up..." : "Lookup"}
            </button>
            {lookupResults !== null && (
              <button
                type="button"
                onClick={() => {
                  setLookupInput("");
                  setLookupResults(null);
                  setLookupError("");
                }}
                className="px-3 py-2 rounded-lg border border-zinc-200 dark:border-zinc-700 text-sm text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                Clear
              </button>
            )}
          </div>
        </form>

        {lookupError && (
          <p className="text-sm text-rose-600 dark:text-rose-400">{lookupError}</p>
        )}

        {lookupResults !== null && (
          <div className="border-t border-zinc-200 dark:border-zinc-800 pt-3">
            {lookupResults.length === 0 ? (
              <p className="text-sm text-zinc-500">No matching owner or staff accounts found.</p>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {lookupResults.map((hit, idx) => (
                  <div
                    key={`${hit.type}-${hit.gymId}-${hit.username}-${idx}`}
                    className="flex items-center justify-between gap-3 p-3 rounded-lg bg-zinc-50 dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="px-2 py-0.5 rounded text-[11px] font-bold uppercase bg-primary/10 text-primary">
                          {hit.type} · {hit.role}
                        </span>
                        <span className="text-sm font-semibold text-zinc-900 dark:text-white truncate">
                          {hit.username}
                        </span>
                      </div>
                      <p className="text-xs text-zinc-500 truncate mt-1">
                        {hit.email || "No email"} · Gym: <span className="font-medium">{hit.gymname}</span>
                      </p>
                    </div>
                    <Link
                      href={`/superadmin/gym?id=${hit.gymId}`}
                      className="inline-flex items-center gap-1 text-xs font-semibold text-primary hover:underline shrink-0"
                    >
                      <span>Open</span>
                      <ExternalLink size={13} />
                    </Link>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Filters & Search */}
      <div className="bg-surface-light dark:bg-surface-dark p-4 rounded-xl border border-zinc-200 dark:border-zinc-800 shadow-sm flex flex-col lg:flex-row gap-3 lg:items-center lg:justify-between">
        <div className="relative flex-1 max-w-md">
          <Search
            size={16}
            className="absolute left-3.5 top-1/2 -translate-y-1/2 text-zinc-400"
          />
          <input
            type="text"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Search gym name, owner email, or username..."
            className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg pl-10 pr-4 py-2 text-sm text-zinc-900 dark:text-white focus:ring-2 focus:ring-primary focus:border-transparent outline-none"
          />
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <select
            aria-label="Filter by status"
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value);
              setPage(1);
            }}
            className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3 py-2 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
          >
            <option value="">All Statuses</option>
            <option value="trial">Trial</option>
            <option value="active">Active</option>
            <option value="past_due">Past Due</option>
            <option value="cancelled">Cancelled</option>
          </select>

          <select
            aria-label="Filter by plan"
            value={planFilter}
            onChange={(e) => {
              setPlanFilter(e.target.value);
              setPage(1);
            }}
            className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3 py-2 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
          >
            <option value="">All Plans</option>
            {plans.map((p) => (
              <option key={p.id} value={p.code}>
                {p.name} ({p.code})
              </option>
            ))}
          </select>

          <label className="inline-flex items-center gap-2 text-sm text-zinc-700 dark:text-zinc-300 cursor-pointer select-none px-2">
            <input
              type="checkbox"
              checked={includeDeleted}
              onChange={(e) => {
                setIncludeDeleted(e.target.checked);
                setPage(1);
              }}
              className="rounded border-zinc-300 text-primary focus:ring-primary w-4 h-4"
            />
            <span>Include deleted</span>
          </label>
        </div>
      </div>

      {error && (
        <div className="flex items-center gap-2.5 p-4 rounded-xl bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-sm">
          <AlertCircle size={18} className="shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Gyms Table */}
      <div className="bg-surface-light dark:bg-surface-dark rounded-xl border border-zinc-200 dark:border-zinc-800 shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/60 text-[11px] font-bold uppercase tracking-wider text-zinc-500">
                <th className="py-3 px-4">Gym Name</th>
                <th className="py-3 px-4">Owner Email</th>
                <th className="py-3 px-4">Plan</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-4">Trial / Period End</th>
                <th className="py-3 px-4">Members / Staff / Branches</th>
                <th className="py-3 px-4">Purge After</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800 text-sm">
              {loading ? (
                <tr>
                  <td colSpan={7} className="py-12 text-center text-zinc-500">
                    <div className="inline-block animate-spin rounded-full h-6 w-6 border-b-2 border-primary" />
                  </td>
                </tr>
              ) : gyms.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-12 text-center text-zinc-500">
                    No gyms match the current filters.
                  </td>
                </tr>
              ) : (
                gyms.map((gym) => {
                  const statusClass =
                    STATUS_BADGE[gym.status] ||
                    "bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300";
                  const expiryDate =
                    gym.status === "trial"
                      ? gym.trialEndsAt || gym.currentPeriodEnd
                      : gym.currentPeriodEnd || gym.trialEndsAt;

                  return (
                    <tr
                      key={gym.id}
                      data-testid="sa-gym-row"
                      onClick={() => router.push(`/superadmin/gym?id=${gym.id}`)}
                      className={`hover:bg-zinc-50 dark:hover:bg-zinc-800/50 cursor-pointer transition-colors ${
                        gym.purgeAfter
                          ? "bg-rose-50/40 dark:bg-rose-950/20"
                          : ""
                      }`}
                    >
                      <td className="py-3.5 px-4">
                        <div className="flex items-center gap-2 flex-wrap">
                          <Link
                            href={`/superadmin/gym?id=${gym.id}`}
                            onClick={(e) => e.stopPropagation()}
                            className="font-semibold text-zinc-900 dark:text-white hover:text-primary"
                          >
                            {gym.gymname}
                          </Link>
                          {gym.isDeleted && (
                            <span className="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300">
                              Deleted
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-zinc-500">@{gym.username}</p>
                      </td>
                      <td className="py-3.5 px-4 text-zinc-700 dark:text-zinc-300">
                        {gym.email || "—"}
                      </td>
                      <td className="py-3.5 px-4">
                        <span className="font-mono text-xs px-2 py-1 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-800 dark:text-zinc-200">
                          {gym.plan || "—"}
                        </span>
                      </td>
                      <td className="py-3.5 px-4">
                        {gym.status ? (
                          <span
                            className={`inline-block px-2.5 py-0.5 rounded-full text-xs font-semibold ${statusClass}`}
                          >
                            {gym.status}
                          </span>
                        ) : (
                          <span className="text-zinc-400">—</span>
                        )}
                      </td>
                      <td className="py-3.5 px-4 text-zinc-700 dark:text-zinc-300">
                        {formatDate(expiryDate)}
                      </td>
                      <td className="py-3.5 px-4 font-mono text-xs text-zinc-700 dark:text-zinc-300">
                        {gym.memberCount} / {gym.staffCount} / {gym.branchCount}
                      </td>
                      <td className="py-3.5 px-4">
                        {gym.purgeAfter ? (
                          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-bold bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300 border border-rose-200 dark:border-rose-800">
                            <AlertTriangle size={12} />
                            {formatDate(gym.purgeAfter)}
                          </span>
                        ) : (
                          <span className="text-zinc-400">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination */}
        <div className="px-4 py-3 border-t border-zinc-200 dark:border-zinc-800 flex items-center justify-between text-xs text-zinc-500">
          <span>
            Showing {gyms.length === 0 ? 0 : (page - 1) * pageSize + 1}–
            {Math.min(page * pageSize, total)} of {total} gyms
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={page <= 1 || loading}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40 cursor-pointer"
            >
              <ChevronLeft size={14} />
              <span>Prev</span>
            </button>
            <span className="font-semibold text-zinc-700 dark:text-zinc-300">
              Page {page} of {totalPages}
            </span>
            <button
              type="button"
              disabled={page >= totalPages || loading}
              onClick={() => setPage((p) => p + 1)}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40 cursor-pointer"
            >
              <span>Next</span>
              <ChevronRight size={14} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
