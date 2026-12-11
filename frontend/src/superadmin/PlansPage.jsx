"use client";

import React, { useCallback, useEffect, useState } from "react";
import {
  Plus,
  Pencil,
  Ban,
  X,
  AlertCircle,
  CheckCircle2,
  Star,
} from "lucide-react";
import { saFetch } from "./saApi";

function paiseToRupeesStr(paise) {
  if (paise === null || paise === undefined) return "";
  const r = Number(paise) / 100;
  return Number.isInteger(r) ? String(r) : r.toFixed(2);
}

function rupeesStrToPaise(str) {
  const num = Number(str);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.round(num * 100);
}

function formatRupees(paise) {
  if (paise === null || paise === undefined) return "—";
  const r = Number(paise) / 100;
  return `₹${r.toLocaleString("en-IN", {
    minimumFractionDigits: Number.isInteger(r) ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

const EMPTY_FORM = {
  code: "",
  name: "",
  description: "",
  monthlyRupees: "0",
  yearlyRupees: "",
  whatsappCreditsMonthly: "0",
  maxMembers: "",
  maxStaff: "",
  maxBranches: "",
  featuresText: "",
  isPublic: true,
  isActive: true,
  isHighlighted: false,
  sortOrder: "0",
};

export default function PlansPage() {
  const [plans, setPlans] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [banner, setBanner] = useState({ type: "", text: "" });

  // Modal state
  const [modalOpen, setModalOpen] = useState(false);
  const [editingPlan, setEditingPlan] = useState(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [modalError, setModalError] = useState("");

  // Deactivate confirm
  const [deactivatingPlan, setDeactivatingPlan] = useState(null);
  const [deactivating, setDeactivating] = useState(false);

  const loadPlans = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const data = await saFetch("/api/superadmin/plans?include_inactive=true");
      setPlans(Array.isArray(data) ? data : []);
    } catch (err) {
      setError(err?.message || "Failed to load plans");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadPlans();
  }, [loadPlans]);

  const openCreateModal = () => {
    setEditingPlan(null);
    setForm(EMPTY_FORM);
    setModalError("");
    setModalOpen(true);
  };

  const openEditModal = (plan) => {
    setEditingPlan(plan);
    setForm({
      code: plan.code || "",
      name: plan.name || "",
      description: plan.description || "",
      monthlyRupees: paiseToRupeesStr(plan.priceMonthlyPaise ?? 0),
      yearlyRupees:
        plan.priceYearlyPaise !== null && plan.priceYearlyPaise !== undefined
          ? paiseToRupeesStr(plan.priceYearlyPaise)
          : "",
      whatsappCreditsMonthly: String(plan.whatsappCreditsMonthly ?? 0),
      maxMembers:
        plan.maxMembers !== null && plan.maxMembers !== undefined
          ? String(plan.maxMembers)
          : "",
      maxStaff:
        plan.maxStaff !== null && plan.maxStaff !== undefined
          ? String(plan.maxStaff)
          : "",
      maxBranches:
        plan.maxBranches !== null && plan.maxBranches !== undefined
          ? String(plan.maxBranches)
          : "",
      featuresText: Array.isArray(plan.features) ? plan.features.join("\n") : "",
      isPublic: Boolean(plan.isPublic),
      isActive: Boolean(plan.isActive),
      isHighlighted: Boolean(plan.isHighlighted),
      sortOrder: String(plan.sortOrder ?? 0),
    });
    setModalError("");
    setModalOpen(true);
  };

  const parseOptionalInt = (val) => {
    if (val === "" || val === null || val === undefined) return null;
    const n = Number(val);
    if (!Number.isFinite(n) || n < 0) return null;
    return Math.floor(n);
  };

  const handleSavePlan = async (e) => {
    e.preventDefault();
    setModalError("");
    setBanner({ type: "", text: "" });

    const code = form.code.trim().toLowerCase();
    const name = form.name.trim();
    if (!code || /\s/.test(code)) {
      setModalError("Plan code must be non-empty and contain no spaces.");
      return;
    }
    if (!name) {
      setModalError("Plan name is required.");
      return;
    }

    const features = form.featuresText
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);

    const payload = {
      code,
      name,
      description: form.description.trim() || null,
      priceMonthlyPaise: rupeesStrToPaise(form.monthlyRupees || "0"),
      priceYearlyPaise:
        form.yearlyRupees.trim() === ""
          ? null
          : rupeesStrToPaise(form.yearlyRupees),
      whatsappCreditsMonthly: Math.max(
        0,
        Math.floor(Number(form.whatsappCreditsMonthly || 0))
      ),
      maxMembers: parseOptionalInt(form.maxMembers),
      maxStaff: parseOptionalInt(form.maxStaff),
      maxBranches: parseOptionalInt(form.maxBranches),
      features,
      isPublic: Boolean(form.isPublic),
      isActive: Boolean(form.isActive),
      isHighlighted: Boolean(form.isHighlighted),
      sortOrder: Math.floor(Number(form.sortOrder || 0)),
    };

    setSaving(true);
    try {
      if (editingPlan) {
        await saFetch(`/api/superadmin/plans/${editingPlan.id}`, {
          method: "PATCH",
          body: payload,
        });
        setBanner({ type: "success", text: `Updated plan "${name}".` });
      } else {
        await saFetch("/api/superadmin/plans", {
          method: "POST",
          body: payload,
        });
        setBanner({ type: "success", text: `Created plan "${name}".` });
      }
      setModalOpen(false);
      await loadPlans();
    } catch (err) {
      setModalError(err?.message || "Failed to save plan");
    } finally {
      setSaving(false);
    }
  };

  const handleDeactivate = async () => {
    if (!deactivatingPlan) return;
    setDeactivating(true);
    setBanner({ type: "", text: "" });
    try {
      await saFetch(`/api/superadmin/plans/${deactivatingPlan.id}`, {
        method: "DELETE",
      });
      setBanner({
        type: "success",
        text: `Deactivated plan "${deactivatingPlan.name}".`,
      });
      setDeactivatingPlan(null);
      await loadPlans();
    } catch (err) {
      setBanner({
        type: "error",
        text: err?.message || "Failed to deactivate plan",
      });
      setDeactivatingPlan(null);
    } finally {
      setDeactivating(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-zinc-900 dark:text-white tracking-tight">
            Subscription Plans
          </h1>
          <p className="text-sm text-zinc-500 dark:text-zinc-400">
            Configure SaaS tiers, pricing in rupees (stored in paise), limits, and visibility.
          </p>
        </div>
        <button
          type="button"
          onClick={openCreateModal}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-primary hover:bg-green-700 text-white text-sm font-semibold transition-colors cursor-pointer self-start sm:self-auto"
        >
          <Plus size={16} />
          <span>New Plan</span>
        </button>
      </div>

      {banner.text && (
        <div
          className={`flex items-center gap-2.5 p-4 rounded-xl border text-sm ${
            banner.type === "success"
              ? "bg-emerald-50 dark:bg-emerald-900/20 border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300"
              : "bg-rose-50 dark:bg-rose-900/20 border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300"
          }`}
        >
          {banner.type === "success" ? (
            <CheckCircle2 size={18} className="shrink-0" />
          ) : (
            <AlertCircle size={18} className="shrink-0" />
          )}
          <span>{banner.text}</span>
        </div>
      )}

      {error && (
        <div className="flex items-center gap-2.5 p-4 rounded-xl bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-sm">
          <AlertCircle size={18} className="shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center min-h-[280px]">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
        </div>
      ) : plans.length === 0 ? (
        <div className="bg-surface-light dark:bg-surface-dark p-10 rounded-xl border border-zinc-200 dark:border-zinc-800 text-center text-zinc-500 text-sm">
          No plans configured yet. Click &ldquo;New Plan&rdquo; to add your first tier.
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-5">
          {plans.map((plan) => (
            <div
              key={plan.id}
              className={`bg-surface-light dark:bg-surface-dark p-6 rounded-xl border shadow-sm flex flex-col justify-between space-y-5 ${
                plan.isHighlighted
                  ? "border-primary ring-1 ring-primary/30"
                  : "border-zinc-200 dark:border-zinc-800"
              } ${!plan.isActive ? "opacity-70" : ""}`}
            >
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <h2 className="text-lg font-bold text-zinc-900 dark:text-white">
                        {plan.name}
                      </h2>
                      {plan.isHighlighted && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-primary/10 text-primary">
                          <Star size={10} />
                          Highlighted
                        </span>
                      )}
                    </div>
                    <p className="text-xs font-mono text-zinc-500 mt-0.5">
                      {plan.code} · sort {plan.sortOrder}
                    </p>
                  </div>
                  <div className="flex flex-col items-end gap-1">
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                        plan.isActive
                          ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300"
                          : "bg-zinc-200 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400"
                      }`}
                    >
                      {plan.isActive ? "Active" : "Inactive"}
                    </span>
                    <span className="text-[10px] text-zinc-500">
                      {plan.isPublic ? "Public" : "Hidden"}
                    </span>
                  </div>
                </div>

                {plan.description && (
                  <p className="text-sm text-zinc-600 dark:text-zinc-400">
                    {plan.description}
                  </p>
                )}

                <div className="grid grid-cols-2 gap-3 pt-1">
                  <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800">
                    <p className="text-[10px] font-bold uppercase text-zinc-500">
                      Monthly
                    </p>
                    <p className="text-lg font-extrabold text-zinc-900 dark:text-white">
                      {formatRupees(plan.priceMonthlyPaise)}
                    </p>
                  </div>
                  <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800">
                    <p className="text-[10px] font-bold uppercase text-zinc-500">
                      Yearly
                    </p>
                    <p className="text-lg font-extrabold text-zinc-900 dark:text-white">
                      {formatRupees(plan.priceYearlyPaise)}
                    </p>
                  </div>
                </div>

                <dl className="grid grid-cols-2 gap-y-1.5 text-xs pt-1">
                  <dt className="text-zinc-500">WA Credits / mo</dt>
                  <dd className="text-right font-semibold text-zinc-900 dark:text-white">
                    {plan.whatsappCreditsMonthly ?? 0}
                  </dd>
                  <dt className="text-zinc-500">Max Members</dt>
                  <dd className="text-right font-semibold text-zinc-900 dark:text-white">
                    {plan.maxMembers ?? "Unlimited"}
                  </dd>
                  <dt className="text-zinc-500">Max Staff</dt>
                  <dd className="text-right font-semibold text-zinc-900 dark:text-white">
                    {plan.maxStaff ?? "Unlimited"}
                  </dd>
                  <dt className="text-zinc-500">Max Branches</dt>
                  <dd className="text-right font-semibold text-zinc-900 dark:text-white">
                    {plan.maxBranches ?? "Unlimited"}
                  </dd>
                </dl>

                {Array.isArray(plan.features) && plan.features.length > 0 && (
                  <ul className="border-t border-zinc-200 dark:border-zinc-800 pt-3 space-y-1 text-xs text-zinc-600 dark:text-zinc-400">
                    {plan.features.map((feat, idx) => (
                      <li key={idx} className="flex items-start gap-1.5">
                        <span className="text-primary font-bold">•</span>
                        <span>{feat}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-zinc-200 dark:border-zinc-800">
                <button
                  type="button"
                  onClick={() => openEditModal(plan)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs font-semibold text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 cursor-pointer"
                >
                  <Pencil size={13} />
                  <span>Edit</span>
                </button>
                {plan.isActive && (
                  <button
                    type="button"
                    onClick={() => setDeactivatingPlan(plan)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-rose-200 dark:border-rose-800 text-xs font-semibold text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-900/20 cursor-pointer"
                  >
                    <Ban size={13} />
                    <span>Deactivate</span>
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Create / Edit Modal */}
      {modalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4"
          onClick={() => !saving && setModalOpen(false)}
        >
          <div
            className="bg-surface-light dark:bg-surface-dark border border-zinc-200 dark:border-zinc-800 rounded-2xl shadow-xl w-full max-w-2xl max-h-[90vh] flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-6 py-4 border-b border-zinc-200 dark:border-zinc-800">
              <h2 className="text-lg font-bold text-zinc-900 dark:text-white">
                {editingPlan ? `Edit Plan: ${editingPlan.name}` : "Create Plan"}
              </h2>
              <button
                type="button"
                disabled={saving}
                onClick={() => setModalOpen(false)}
                className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 cursor-pointer"
                aria-label="Close modal"
              >
                <X size={18} />
              </button>
            </div>

            <form
              onSubmit={handleSavePlan}
              className="flex-1 overflow-y-auto p-6 space-y-4"
            >
              {modalError && (
                <div className="flex items-center gap-2 p-3 rounded-lg bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-sm">
                  <AlertCircle size={16} className="shrink-0" />
                  <span>{modalError}</span>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1">
                    Code
                  </label>
                  <input
                    type="text"
                    required
                    value={form.code}
                    onChange={(e) => setForm({ ...form, code: e.target.value })}
                    placeholder="starter"
                    className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3.5 py-2 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1">
                    Name
                  </label>
                  <input
                    type="text"
                    required
                    value={form.name}
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                    placeholder="Starter Plan"
                    className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3.5 py-2 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1">
                  Description
                </label>
                <input
                  type="text"
                  value={form.description}
                  onChange={(e) =>
                    setForm({ ...form, description: e.target.value })
                  }
                  placeholder="Best for single-branch boutique gyms"
                  className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3.5 py-2 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div>
                  <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1">
                    Monthly Price (₹)
                  </label>
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    required
                    value={form.monthlyRupees}
                    onChange={(e) =>
                      setForm({ ...form, monthlyRupees: e.target.value })
                    }
                    className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3.5 py-2 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1">
                    Yearly Price (₹)
                  </label>
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    value={form.yearlyRupees}
                    onChange={(e) =>
                      setForm({ ...form, yearlyRupees: e.target.value })
                    }
                    placeholder="Optional"
                    className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3.5 py-2 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1">
                    WA Credits / Month
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={form.whatsappCreditsMonthly}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        whatsappCreditsMonthly: e.target.value,
                      })
                    }
                    className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3.5 py-2 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-4 gap-4">
                <div>
                  <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1">
                    Max Members
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={form.maxMembers}
                    onChange={(e) =>
                      setForm({ ...form, maxMembers: e.target.value })
                    }
                    placeholder="Unlimited"
                    className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3.5 py-2 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1">
                    Max Staff
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={form.maxStaff}
                    onChange={(e) =>
                      setForm({ ...form, maxStaff: e.target.value })
                    }
                    placeholder="Unlimited"
                    className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3.5 py-2 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1">
                    Max Branches
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={form.maxBranches}
                    onChange={(e) =>
                      setForm({ ...form, maxBranches: e.target.value })
                    }
                    placeholder="Unlimited"
                    className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3.5 py-2 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1">
                    Sort Order
                  </label>
                  <input
                    type="number"
                    value={form.sortOrder}
                    onChange={(e) =>
                      setForm({ ...form, sortOrder: e.target.value })
                    }
                    className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3.5 py-2 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1">
                  Features (one per line)
                </label>
                <textarea
                  rows={4}
                  value={form.featuresText}
                  onChange={(e) =>
                    setForm({ ...form, featuresText: e.target.value })
                  }
                  placeholder={"Unlimited invoices\nWhatsApp automated reminders\nMulti-branch analytics"}
                  className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3.5 py-2 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
                />
              </div>

              <div className="flex flex-wrap gap-6 pt-1">
                <label className="inline-flex items-center gap-2 text-sm text-zinc-700 dark:text-zinc-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={form.isPublic}
                    onChange={(e) =>
                      setForm({ ...form, isPublic: e.target.checked })
                    }
                    className="rounded border-zinc-300 text-primary focus:ring-primary w-4 h-4"
                  />
                  <span>Public</span>
                </label>

                <label className="inline-flex items-center gap-2 text-sm text-zinc-700 dark:text-zinc-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={form.isActive}
                    onChange={(e) =>
                      setForm({ ...form, isActive: e.target.checked })
                    }
                    className="rounded border-zinc-300 text-primary focus:ring-primary w-4 h-4"
                  />
                  <span>Active</span>
                </label>

                <label className="inline-flex items-center gap-2 text-sm text-zinc-700 dark:text-zinc-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={form.isHighlighted}
                    onChange={(e) =>
                      setForm({ ...form, isHighlighted: e.target.checked })
                    }
                    className="rounded border-zinc-300 text-primary focus:ring-primary w-4 h-4"
                  />
                  <span>Highlighted</span>
                </label>
              </div>

              <div className="flex justify-end gap-3 pt-4 border-t border-zinc-200 dark:border-zinc-800">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => setModalOpen(false)}
                  className="px-4 py-2 rounded-lg border border-zinc-200 dark:border-zinc-700 text-sm font-medium text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  data-testid="sa-plan-save"
                  disabled={saving}
                  className="px-5 py-2 rounded-lg bg-primary hover:bg-green-700 text-white text-sm font-semibold cursor-pointer disabled:opacity-50"
                >
                  {saving ? "Saving..." : "Save Plan"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Deactivate Confirmation Modal */}
      {deactivatingPlan && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4"
          onClick={() => !deactivating && setDeactivatingPlan(null)}
        >
          <div
            className="bg-surface-light dark:bg-surface-dark border border-zinc-200 dark:border-zinc-800 rounded-2xl shadow-xl max-w-md w-full p-6 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-lg font-bold text-zinc-900 dark:text-white">
              Deactivate Plan?
            </h3>
            <p className="text-sm text-zinc-600 dark:text-zinc-400">
              Are you sure you want to deactivate{" "}
              <strong className="text-zinc-900 dark:text-white">
                {deactivatingPlan.name}
              </strong>
              ? Existing gyms on this tier will keep their current assignment.
            </p>
            <div className="flex justify-end gap-3 pt-2">
              <button
                type="button"
                disabled={deactivating}
                onClick={() => setDeactivatingPlan(null)}
                className="px-4 py-2 rounded-lg border border-zinc-200 dark:border-zinc-700 text-sm font-medium text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deactivating}
                onClick={handleDeactivate}
                className="px-4 py-2 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-sm font-semibold cursor-pointer disabled:opacity-50"
              >
                {deactivating ? "Deactivating..." : "Deactivate"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
