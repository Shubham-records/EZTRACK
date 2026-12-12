"use client";
import React, { useState, useEffect, useCallback } from 'react';
import { Info, AlertTriangle, ShieldAlert, Clock } from 'lucide-react';
import { api } from '@/lib/api';

const REFRESH_INTERVAL_MS = 5 * 60 * 1000;

function formatDate(isoString) {
  if (!isoString) return '';
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

export default function AccessBanner({ onSubscribe }) {
  const [accessState, setAccessState] = useState(null);

  const fetchAccessState = useCallback(async () => {
    try {
      const res = await api.get('/api/auth/access-state');
      if (res.ok && res.data) {
        setAccessState(res.data);
      }
    } catch (e) {
      // Non-fatal: keep previous state on transient failure
      console.error('Failed to fetch access-state', e);
    }
  }, []);

  useEffect(() => {
    fetchAccessState();
    const timer = setInterval(fetchAccessState, REFRESH_INTERVAL_MS);

    const handleReadOnlyEvent = () => {
      fetchAccessState();
    };
    window.addEventListener('ezt-read-only', handleReadOnlyEvent);

    return () => {
      clearInterval(timer);
      window.removeEventListener('ezt-read-only', handleReadOnlyEvent);
    };
  }, [fetchAccessState]);

  if (!accessState) return null;

  const {
    readOnly,
    reason,
    message,
    trialEndsAt,
    currentPeriodEnd,
    purgeAfter,
    maintenance,
  } = accessState;

  const banners = [];

  if (maintenance?.noticeVisible) {
    banners.push(
      <div
        key="maintenance-notice"
        data-testid="access-banner-maintenance-notice"
        role="status"
        className="flex items-start gap-3 px-4 py-3 rounded-xl border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/40 text-blue-900 dark:text-blue-100 text-sm"
      >
        <Info size={18} className="shrink-0 mt-0.5 text-blue-600 dark:text-blue-400" />
        <p className="leading-snug">
          {maintenance.noticeMessage || 'Scheduled platform maintenance notice.'}
        </p>
      </div>
    );
  }

  if (maintenance?.restrictInEffect) {
    banners.push(
      <div
        key="maintenance-restrict"
        data-testid="access-banner-maintenance-restrict"
        role="alert"
        className="flex items-start gap-3 px-4 py-3 rounded-xl border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/40 text-amber-900 dark:text-amber-100 text-sm"
      >
        <AlertTriangle size={18} className="shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
        <p className="leading-snug">
          {maintenance.restrictMessage
            ? `${maintenance.restrictMessage} (Operations are paused for maintenance; logins still work.)`
            : 'Operations are paused for maintenance. Logins still work, and writes are temporarily disabled.'}
        </p>
      </div>
    );
  }

  if (readOnly && reason !== 'maintenance') {
    const expiredDateStr = formatDate(currentPeriodEnd);
    const trialEndStr = formatDate(trialEndsAt);
    const purgeDateStr = formatDate(purgeAfter);

    let mainText;
    if (reason === 'trial_ended') {
      mainText = `Your free trial has ended${trialEndStr ? ` (${trialEndStr})` : ''}. Your account is read-only. Renew to continue.`;
    } else if (reason === 'plan_expired') {
      mainText = expiredDateStr
        ? `Your plan expired on ${expiredDateStr}. Your account is read-only. Renew to continue.`
        : 'Your plan has expired. Your account is read-only. Renew to continue.';
    } else {
      mainText = message || 'Your account is read-only. Renew to continue.';
    }

    const purgeText = purgeDateStr
      ? ` All data will be permanently deleted on ${purgeDateStr}.`
      : '';

    banners.push(
      <div
        key="read-only"
        data-testid={`access-banner-${reason || 'read_only'}`}
        role="alert"
        className="flex items-start gap-3 px-4 py-3 rounded-xl border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/40 text-red-900 dark:text-red-100 text-sm font-medium"
      >
        <ShieldAlert size={18} className="shrink-0 mt-0.5 text-red-600 dark:text-red-400" />
        <p className="leading-snug">
          {mainText}
          {purgeText}
          {onSubscribe && (
            <button
              type="button"
              data-testid="access-banner-subscribe"
              onClick={onSubscribe}
              className="ml-2 underline font-semibold cursor-pointer"
            >
              Renew now
            </button>
          )}
        </p>
      </div>
    );
  } else if (!readOnly && !currentPeriodEnd && trialEndsAt) {
    const trialEndMs = new Date(trialEndsAt).getTime();
    const diffMs = trialEndMs - Date.now();
    if (!Number.isNaN(trialEndMs) && diffMs > 0) {
      const daysLeft = Math.ceil(diffMs / (1000 * 60 * 60 * 24));
      banners.push(
        <div
          key="trial"
          data-testid="access-banner-trial"
          role="status"
          className="flex items-start gap-3 px-4 py-3 rounded-xl border border-yellow-300 dark:border-yellow-700 bg-yellow-50 dark:bg-yellow-950/40 text-yellow-900 dark:text-yellow-100 text-sm font-medium"
        >
          <Clock size={18} className="shrink-0 mt-0.5 text-yellow-600 dark:text-yellow-400" />
          <p className="leading-snug">
            Free trial: {daysLeft} {daysLeft === 1 ? 'day' : 'days'} left
            {onSubscribe && (
              <button
                type="button"
                data-testid="access-banner-subscribe"
                onClick={onSubscribe}
                className="ml-2 underline font-semibold cursor-pointer"
              >
                Choose a plan
              </button>
            )}
          </p>
        </div>
      );
    }
  }

  if (banners.length === 0) return null;

  return <div className="space-y-2 mb-4">{banners}</div>;
}
