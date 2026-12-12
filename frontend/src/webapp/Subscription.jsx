"use client";
import React, { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useToast } from '@/context/ToastContext';

function formatRupees(paise) {
  const r = Number(paise || 0) / 100;
  return `₹${r.toLocaleString('en-IN', { minimumFractionDigits: Number.isInteger(r) ? 0 : 2, maximumFractionDigits: 2 })}`;
}

function formatDate(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '-';
  return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
}

function errorText(res, fallback) {
  const d = res?.data?.detail;
  if (typeof d === 'string') return d;
  if (Array.isArray(d)) return d.map((e) => e?.msg).filter(Boolean).join(', ') || fallback;
  return fallback;
}

export default function Subscription() {
  const { showToast } = useToast();
  const [info, setInfo] = useState(null);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState('');
  const [code, setCode] = useState('');
  const [quote, setQuote] = useState(null);
  const [couponError, setCouponError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const res = await api.get('/api/subscription');
    if (res.ok) {
      setInfo(res.data);
      setSelectedId((prev) => prev || res.data.planTier?.id || res.data.plans?.[0]?.id || '');
    } else {
      showToast(errorText(res, 'Failed to load subscription'), 'error');
    }
    setLoading(false);
  }, [showToast]);

  useEffect(() => { load(); }, [load]);

  const resetQuote = () => { setQuote(null); setCouponError(''); };

  const apply = async () => {
    if (!selectedId || !code.trim()) return;
    setBusy(true);
    setCouponError('');
    const res = await api.post('/api/subscription/quote', { planTierId: selectedId, couponCode: code.trim() });
    setBusy(false);
    if (res.ok) {
      setQuote(res.data);
      showToast('Coupon applied', 'success');
    } else {
      setQuote(null);
      setCouponError(errorText(res, 'Could not apply coupon'));
      showToast(errorText(res, 'Could not apply coupon'), 'error');
    }
  };

  const activate = async () => {
    if (!selectedId) return;
    setBusy(true);
    const res = await api.post('/api/subscription/checkout', {
      planTierId: selectedId,
      couponCode: code.trim() || undefined,
    });
    setBusy(false);
    if (res.ok) {
      showToast('Plan activated', 'success');
      setCode('');
      resetQuote();
      await load();
      // Tell AccessBanner to refetch so read-only lifts immediately.
      window.dispatchEvent(new CustomEvent('ezt-read-only'));
    } else {
      const msg = res.status === 402
        ? (res.data?.detail || 'Online payment is coming soon. Use a coupon or contact support.')
        : errorText(res, 'Could not activate plan');
      setCouponError(msg);
      showToast(msg, 'error');
    }
  };

  if (loading) {
    return <div className="flex justify-center items-center h-64"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" /></div>;
  }
  if (!info) return null;

  const selectedPlan = info.plans.find((p) => p.id === selectedId);
  const finalAmount = quote ? quote.finalAmount : selectedPlan?.priceMonthlyPaise;

  return (
    <div className="max-w-5xl mx-auto space-y-6" data-testid="subscription-page">
      <div>
        <h1 className="text-2xl font-bold text-zinc-900 dark:text-white">Subscription</h1>
        <p className="text-sm text-zinc-500">Manage your plan and apply coupons.</p>
      </div>

      <div className="bg-surface-light dark:bg-surface-dark p-5 rounded-xl border border-zinc-200 dark:border-zinc-800 grid grid-cols-2 md:grid-cols-4 gap-4" data-testid="subscription-current">
        <div><p className="text-xs uppercase text-zinc-500 font-bold">Plan</p><p className="font-semibold text-zinc-900 dark:text-white" data-testid="subscription-current-plan">{info.planTier?.name || info.plan || 'None'}</p></div>
        <div><p className="text-xs uppercase text-zinc-500 font-bold">Status</p><p className="font-semibold text-zinc-900 dark:text-white" data-testid="subscription-status">{info.readOnly ? `${info.status} (read-only)` : info.status}</p></div>
        <div><p className="text-xs uppercase text-zinc-500 font-bold">{info.status === 'trial' ? 'Trial ends' : 'Plan ends'}</p><p className="font-semibold text-zinc-900 dark:text-white" data-testid="subscription-period-end">{formatDate(info.status === 'trial' ? info.trialEndsAt : info.currentPeriodEnd)}</p></div>
        <div><p className="text-xs uppercase text-zinc-500 font-bold">Access</p><p className="font-semibold text-zinc-900 dark:text-white">{info.readOnly ? 'Read-only' : 'Full access'}</p></div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {info.plans.map((p) => (
          <button
            key={p.id}
            type="button"
            data-testid={`plan-card-${p.code}`}
            onClick={() => { setSelectedId(p.id); resetQuote(); }}
            className={`text-left p-5 rounded-xl border transition-colors ${selectedId === p.id ? 'border-primary ring-2 ring-primary/30' : 'border-zinc-200 dark:border-zinc-800'} bg-surface-light dark:bg-surface-dark`}
          >
            <div className="flex items-center justify-between">
              <h2 className="font-bold text-lg text-zinc-900 dark:text-white">{p.name}</h2>
              {info.planTier?.id === p.id && <span className="text-[10px] font-bold uppercase text-primary">Current</span>}
            </div>
            <p className="text-2xl font-extrabold text-zinc-900 dark:text-white mt-1">{formatRupees(p.priceMonthlyPaise)}<span className="text-xs font-medium text-zinc-500"> / month</span></p>
            {p.description && <p className="text-xs text-zinc-500 mt-1">{p.description}</p>}
            <ul className="mt-3 text-xs text-zinc-600 dark:text-zinc-400 space-y-1">
              <li>Members: {p.maxMembers || 'Unlimited'}</li>
              <li>Staff: {p.maxStaff || 'Unlimited'}</li>
              <li>Branches: {p.maxBranches || 'Unlimited'}</li>
              <li>WhatsApp credits / mo: {p.whatsappCreditsMonthly}</li>
            </ul>
          </button>
        ))}
      </div>

      <div className="bg-surface-light dark:bg-surface-dark p-5 rounded-xl border border-zinc-200 dark:border-zinc-800 space-y-4">
        <h2 className="font-bold text-zinc-900 dark:text-white">Coupon</h2>
        <div className="flex flex-col sm:flex-row gap-3">
          <input
            data-testid="coupon-input"
            aria-label="Coupon code"
            value={code}
            onChange={(e) => { setCode(e.target.value.toUpperCase()); resetQuote(); }}
            placeholder="Enter coupon code"
            className="flex-1 px-3 py-2 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-transparent text-sm text-zinc-900 dark:text-white"
          />
          <button
            type="button"
            data-testid="coupon-apply"
            onClick={apply}
            disabled={busy || !code.trim() || !selectedId}
            className="px-4 py-2 rounded-lg border border-primary text-primary text-sm font-semibold disabled:opacity-50"
          >
            Apply
          </button>
        </div>
        {couponError && <p className="text-sm text-red-600" data-testid="coupon-error" role="alert">{couponError}</p>}
        {quote && (
          <div className="text-sm space-y-1" data-testid="coupon-quote">
            <p>Price ({quote.months} {quote.months === 1 ? 'month' : 'months'}): {formatRupees(quote.amount)}</p>
            <p className="text-green-600">Discount: -{formatRupees(quote.discount)}</p>
            <p className="font-bold" data-testid="quote-final">Total: {formatRupees(quote.finalAmount)}</p>
          </div>
        )}
        <div className="flex items-center justify-between pt-2 border-t border-zinc-200 dark:border-zinc-800">
          <p className="text-sm text-zinc-600 dark:text-zinc-400">Payable: <span className="font-bold text-zinc-900 dark:text-white">{formatRupees(finalAmount)}</span></p>
          <button
            type="button"
            data-testid="subscription-activate"
            onClick={activate}
            disabled={busy || !selectedId}
            className="px-5 py-2 rounded-lg bg-primary text-white text-sm font-semibold disabled:opacity-50"
          >
            {busy ? 'Please wait...' : 'Activate'}
          </button>
        </div>
      </div>
    </div>
  );
}
