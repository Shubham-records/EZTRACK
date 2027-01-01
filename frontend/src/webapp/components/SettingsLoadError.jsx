import React from 'react';

const BILL_MESSAGE = 'Could not load the gym settings and prices. You cannot save a bill until they load.';

/** Billing pages and the Add Member form show this when the gym settings do not load. */
export default function SettingsLoadError({ onRetry, message = BILL_MESSAGE }) {
  return (
    <div
      role="alert"
      data-testid="settings-load-error"
      className="flex flex-wrap items-center justify-between gap-3 p-4 rounded-lg border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-900/20"
    >
      <span className="text-sm text-rose-700 dark:text-rose-300">
        {message}
      </span>
      <button
        type="button"
        onClick={onRetry}
        className="px-4 py-2 bg-primary text-white rounded-lg text-sm font-bold hover:bg-teal-700 transition-colors"
      >
        Try again
      </button>
    </div>
  );
}
