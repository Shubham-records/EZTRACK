"use client";

import React, { useCallback, useEffect, useState } from "react";
import { Plus, Pencil, Trash2, AlertCircle, CheckCircle2, X } from "lucide-react";
import { saFetch } from "./saApi";

function formatRupees(paise) {
  const r = Number(paise || 0) / 100;
  return `₹${r.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
}

function fmtDate(iso) {
  if (!iso) return "-";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "-" : d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
}

function toLocalInput(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

const EMPTY = {
  code: "",
  description: "",
  discountType: "percent",
  discountValue: "10",
  planTierIds: [],
  maxRedemptions: "",
  perGymLimit: "1",
  validFrom: "",
  validUntil: "",
  durationMonths: "1",
  active: true,
};

const inputCls = "w-full px-3 py-2 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-transparent text-sm text-zinc-900 dark:text-white";

export default function CouponsPage() {
  const [coupons, setCoupons] = useState([]);
  const [plans, setPlans] = useState([]);
  const [loading, setLoading] = useState(true);
  const [banner, setBanner] = useState({ type: "", text: "" });
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState(EMPTY);
  const [formError, setFormError] = useState("");
  const [saving, setSaving] = useState(false);
  const [viewing, setViewing] = useState(null);
  const [redemptions, setRedemptions] = useState([]);

  const load = useCallback(async () => {
    try {
      const [c, p] = await Promise.all([saFetch("/api/superadmin/coupons"), saFetch("/api/superadmin/plans")]);
      setCoupons(c);
      setPlans(p);
    } catch (e) {
      setBanner({ type: "error", text: e.message || "Failed to load coupons" });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const openCreate = () => {
    setEditing(null);
    setForm(EMPTY);
    setFormError("");
    setModalOpen(true);
  };

  const openEdit = (c) => {
    setEditing(c);
    setForm({
      code: c.code,
      description: c.description || "",
      discountType: c.discountType,
      discountValue: String(c.discountValue),
      planTierIds: c.planTierIds || [],
      maxRedemptions: c.maxRedemptions ?? "",
      perGymLimit: c.perGymLimit ?? "",
      validFrom: toLocalInput(c.validFrom),
      validUntil: toLocalInput(c.validUntil),
      durationMonths: String(c.durationMonths),
      active: c.active,
    });
    setFormError("");
    setModalOpen(true);
  };

  const intOrNull = (v) => (v === "" || v === null ? null : parseInt(v, 10));

  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    setFormError("");
    const payload = {
      description: form.description || null,
      discountType: form.discountType,
      discountValue: parseInt(form.discountValue, 10),
      planTierIds: form.planTierIds.length ? form.planTierIds : null,
      maxRedemptions: intOrNull(form.maxRedemptions),
      perGymLimit: intOrNull(form.perGymLimit),
      validFrom: form.validFrom ? new Date(form.validFrom).toISOString() : null,
      validUntil: form.validUntil ? new Date(form.validUntil).toISOString() : null,
      durationMonths: parseInt(form.durationMonths, 10),
      active: form.active,
    };
    try {
      if (editing) {
        await saFetch(`/api/superadmin/coupons/${editing.id}`, { method: "PATCH", body: payload });
      } else {
        if (!payload.validFrom) delete payload.validFrom;
        await saFetch("/api/superadmin/coupons", { method: "POST", body: { code: form.code, ...payload } });
      }
      setModalOpen(false);
      setBanner({ type: "success", text: editing ? "Coupon updated." : "Coupon created." });
      await load();
    } catch (err) {
      setFormError(err.message || "Failed to save coupon");
    } finally {
      setSaving(false);
    }
  };

  const toggleActive = async (c) => {
    try {
      await saFetch(`/api/superadmin/coupons/${c.id}`, { method: "PATCH", body: { active: !c.active } });
      await load();
    } catch (err) {
      setBanner({ type: "error", text: err.message });
    }
  };

  const remove = async (c) => {
    if (!window.confirm(`Delete coupon ${c.code}?`)) return;
    try {
      await saFetch(`/api/superadmin/coupons/${c.id}`, { method: "DELETE" });
      setBanner({ type: "success", text: "Coupon deleted." });
      if (viewing?.id === c.id) setViewing(null);
      await load();
    } catch (err) {
      setBanner({ type: "error", text: err.message });
    }
  };

  const viewRedemptions = async (c) => {
    setViewing(c);
    try {
      setRedemptions(await saFetch(`/api/superadmin/coupons/${c.id}/redemptions`));
    } catch (err) {
      setRedemptions([]);
      setBanner({ type: "error", text: err.message });
    }
  };

  const setField = (k, v) => setForm((f) => ({ ...f, [k]: v }));
  const planName = (id) => plans.find((p) => p.id === id)?.name || id;

  return (
    <div className="space-y-6" data-testid="coupons-page">
      <div className="flex items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-zinc-900 dark:text-white tracking-tight">Coupons</h1>
          <p className="text-sm text-zinc-500 dark:text-zinc-400">Discount codes gym owners redeem at plan checkout.</p>
        </div>
        <button
          type="button"
          data-testid="coupon-create-open"
          onClick={openCreate}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-primary hover:bg-green-700 text-white text-sm font-semibold cursor-pointer"
        >
          <Plus size={16} /> New Coupon
        </button>
      </div>

      {banner.text && (
        <div
          data-testid="coupons-banner"
          className={`flex items-center gap-2.5 p-4 rounded-xl border text-sm ${banner.type === "success" ? "bg-emerald-50 border-emerald-200 text-emerald-700" : "bg-rose-50 border-rose-200 text-rose-700"}`}
        >
          {banner.type === "success" ? <CheckCircle2 size={18} /> : <AlertCircle size={18} />}
          {banner.text}
        </div>
      )}

      {loading ? (
        <div className="flex justify-center min-h-[200px] items-center"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" /></div>
      ) : (
        <div className="overflow-x-auto bg-surface-light dark:bg-surface-dark rounded-xl border border-zinc-200 dark:border-zinc-800">
          <table className="w-full text-sm" data-testid="coupons-table">
            <thead>
              <tr className="text-left text-xs uppercase text-zinc-500 border-b border-zinc-200 dark:border-zinc-800">
                <th className="p-3">Code</th><th className="p-3">Discount</th><th className="p-3">Plans</th>
                <th className="p-3">Used</th><th className="p-3">Valid</th><th className="p-3">Status</th><th className="p-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {coupons.length === 0 && (
                <tr><td colSpan={7} className="p-6 text-center text-zinc-500">No coupons yet.</td></tr>
              )}
              {coupons.map((c) => (
                <tr key={c.id} data-testid={`coupon-row-${c.code}`} className="border-b border-zinc-100 dark:border-zinc-800/60">
                  <td className="p-3 font-mono font-semibold text-zinc-900 dark:text-white">{c.code}</td>
                  <td className="p-3">{c.discountType === "percent" ? `${c.discountValue}%` : formatRupees(c.discountValue)} / {c.durationMonths} mo</td>
                  <td className="p-3">{c.planTierIds ? c.planTierIds.map(planName).join(", ") : "All plans"}</td>
                  <td className="p-3">{c.redeemedCount}{c.maxRedemptions ? ` / ${c.maxRedemptions}` : ""}</td>
                  <td className="p-3">{fmtDate(c.validFrom)} - {fmtDate(c.validUntil)}</td>
                  <td className="p-3">{c.active ? "Active" : "Inactive"}</td>
                  <td className="p-3">
                    <div className="flex justify-end gap-2">
                      <button type="button" data-testid={`coupon-redemptions-${c.code}`} onClick={() => viewRedemptions(c)} className="px-2 py-1 text-xs rounded border border-zinc-200 dark:border-zinc-700 cursor-pointer">Redemptions</button>
                      <button type="button" data-testid={`coupon-toggle-${c.code}`} onClick={() => toggleActive(c)} className="px-2 py-1 text-xs rounded border border-zinc-200 dark:border-zinc-700 cursor-pointer">{c.active ? "Deactivate" : "Activate"}</button>
                      <button type="button" data-testid={`coupon-edit-${c.code}`} onClick={() => openEdit(c)} className="p-1.5 rounded border border-zinc-200 dark:border-zinc-700 cursor-pointer" aria-label={`Edit ${c.code}`}><Pencil size={14} /></button>
                      <button type="button" data-testid={`coupon-delete-${c.code}`} onClick={() => remove(c)} className="p-1.5 rounded border border-rose-200 text-rose-600 cursor-pointer" aria-label={`Delete ${c.code}`}><Trash2 size={14} /></button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {viewing && (
        <div className="bg-surface-light dark:bg-surface-dark rounded-xl border border-zinc-200 dark:border-zinc-800 p-4" data-testid="redemptions-panel">
          <div className="flex items-center justify-between mb-3">
            <h2 className="font-bold text-zinc-900 dark:text-white">Redemptions for {viewing.code}</h2>
            <button type="button" onClick={() => setViewing(null)} aria-label="Close redemptions"><X size={16} /></button>
          </div>
          <table className="w-full text-sm" data-testid="redemptions-table">
            <thead>
              <tr className="text-left text-xs uppercase text-zinc-500"><th className="p-2">Gym</th><th className="p-2">Plan</th><th className="p-2">Before</th><th className="p-2">Discount</th><th className="p-2">After</th><th className="p-2">Date</th></tr>
            </thead>
            <tbody>
              {redemptions.length === 0 && <tr><td colSpan={6} className="p-4 text-center text-zinc-500">No redemptions yet.</td></tr>}
              {redemptions.map((r) => (
                <tr key={r.id} className="border-t border-zinc-100 dark:border-zinc-800/60">
                  <td className="p-2">{r.gymName}</td><td className="p-2">{r.planName || "-"}</td>
                  <td className="p-2">{formatRupees(r.amountBefore)}</td><td className="p-2">{formatRupees(r.discount)}</td>
                  <td className="p-2">{formatRupees(r.amountAfter)}</td><td className="p-2">{fmtDate(r.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {modalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <form onSubmit={save} className="bg-surface-light dark:bg-surface-dark rounded-xl w-full max-w-lg max-h-[90vh] overflow-y-auto p-6 space-y-4" data-testid="coupon-form">
            <h2 className="text-lg font-bold text-zinc-900 dark:text-white">{editing ? `Edit Coupon: ${editing.code}` : "New Coupon"}</h2>
            {formError && <p className="text-sm text-rose-600" data-testid="coupon-form-error" role="alert">{formError}</p>}
            <label className="block text-xs font-semibold text-zinc-500">Code
              <input data-testid="coupon-code" className={inputCls} value={form.code} disabled={!!editing} onChange={(e) => setField("code", e.target.value.toUpperCase())} required />
            </label>
            <label className="block text-xs font-semibold text-zinc-500">Description
              <input data-testid="coupon-description" className={inputCls} value={form.description} onChange={(e) => setField("description", e.target.value)} />
            </label>
            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs font-semibold text-zinc-500">Type
                <select data-testid="coupon-type" className={inputCls} value={form.discountType} onChange={(e) => setField("discountType", e.target.value)}>
                  <option value="percent">Percent</option>
                  <option value="flat">Flat (paise)</option>
                </select>
              </label>
              <label className="block text-xs font-semibold text-zinc-500">{form.discountType === "percent" ? "Percent (1-100)" : "Amount (paise)"}
                <input data-testid="coupon-value" type="number" min="1" className={inputCls} value={form.discountValue} onChange={(e) => setField("discountValue", e.target.value)} required />
              </label>
              <label className="block text-xs font-semibold text-zinc-500">Months granted
                <input data-testid="coupon-months" type="number" min="1" max="60" className={inputCls} value={form.durationMonths} onChange={(e) => setField("durationMonths", e.target.value)} required />
              </label>
              <label className="block text-xs font-semibold text-zinc-500">Max redemptions (blank = unlimited)
                <input data-testid="coupon-max" type="number" min="1" className={inputCls} value={form.maxRedemptions} onChange={(e) => setField("maxRedemptions", e.target.value)} />
              </label>
              <label className="block text-xs font-semibold text-zinc-500">Per-gym limit (blank = unlimited)
                <input data-testid="coupon-per-gym" type="number" min="1" className={inputCls} value={form.perGymLimit} onChange={(e) => setField("perGymLimit", e.target.value)} />
              </label>
              <span />
              <label className="block text-xs font-semibold text-zinc-500">Valid from
                <input data-testid="coupon-valid-from" type="datetime-local" className={inputCls} value={form.validFrom} onChange={(e) => setField("validFrom", e.target.value)} />
              </label>
              <label className="block text-xs font-semibold text-zinc-500">Valid until
                <input data-testid="coupon-valid-until" type="datetime-local" className={inputCls} value={form.validUntil} onChange={(e) => setField("validUntil", e.target.value)} />
              </label>
            </div>
            <fieldset className="text-xs font-semibold text-zinc-500">
              <legend>Applicable plans (none selected = all plans)</legend>
              <div className="flex flex-wrap gap-3 mt-1">
                {plans.map((p) => (
                  <label key={p.id} className="inline-flex items-center gap-1.5 text-sm font-normal text-zinc-700 dark:text-zinc-300">
                    <input
                      type="checkbox"
                      data-testid={`coupon-plan-${p.code}`}
                      checked={form.planTierIds.includes(p.id)}
                      onChange={(e) => setField("planTierIds", e.target.checked ? [...form.planTierIds, p.id] : form.planTierIds.filter((x) => x !== p.id))}
                    />
                    {p.name}
                  </label>
                ))}
              </div>
            </fieldset>
            <label className="inline-flex items-center gap-2 text-sm text-zinc-700 dark:text-zinc-300">
              <input type="checkbox" data-testid="coupon-active" checked={form.active} onChange={(e) => setField("active", e.target.checked)} /> Active
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setModalOpen(false)} className="px-4 py-2 text-sm rounded-lg border border-zinc-200 dark:border-zinc-700 cursor-pointer">Cancel</button>
              <button type="submit" data-testid="coupon-save" disabled={saving} className="px-4 py-2 text-sm rounded-lg bg-primary text-white font-semibold disabled:opacity-50 cursor-pointer">{saving ? "Saving..." : "Save Coupon"}</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
