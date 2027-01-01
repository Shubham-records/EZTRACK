"use client";
import React from 'react';

/**
 * The result of a WhatsApp share. It stays on the screen, because the user comes back
 * from the WhatsApp tab after the time of a toast.
 */
export default function ShareNotice({ result, onAction, className = '' }) {
  if (!result) return null;
  return (
    <div
      role="status"
      data-testid="wa-share-notice"
      className={`rounded-xl border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-900/30 px-4 py-3 text-sm text-emerald-900 dark:text-emerald-100 ${className}`}
    >
      <p>{result.notice}</p>
      {result.action && (
        <button
          type="button"
          onClick={onAction}
          data-testid="wa-share-action"
          className="mt-2 px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-bold"
        >
          {result.actionLabel}
        </button>
      )}
    </div>
  );
}
