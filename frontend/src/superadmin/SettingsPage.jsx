"use client";

import React, { useCallback, useEffect, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Plus,
  X,
  Save,
} from "lucide-react";
import { saFetch } from "./saApi";

function isoToLocalInput(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(
    d.getHours()
  )}:${pad(d.getMinutes())}`;
}

function localInputToIso(val) {
  if (!val || !val.trim()) return null;
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

function paiseToRupeesStr(paise) {
  if (paise === null || paise === undefined) return "0";
  const r = Number(paise) / 100;
  return Number.isInteger(r) ? String(r) : r.toFixed(2);
}

function InlineFeedback({ status }) {
  if (!status?.text) return null;
  return (
    <div
      className={`flex items-center gap-2 p-3 rounded-lg border text-sm ${
        status.type === "success"
          ? "bg-emerald-50 dark:bg-emerald-900/20 border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300"
          : "bg-rose-50 dark:bg-rose-900/20 border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300"
      }`}
    >
      {status.type === "success" ? (
        <CheckCircle2 size={16} className="shrink-0" />
      ) : (
        <AlertCircle size={16} className="shrink-0" />
      )}
      <span>{status.text}</span>
    </div>
  );
}

export default function SettingsPage() {
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");

  // Trial state
  const [trialDays, setTrialDays] = useState("7");
  const [trialGraceDays, setTrialGraceDays] = useState("7");

  // Expiry reminders state
  const [reminderDays, setReminderDays] = useState([7, 3, 1]);
  const [newReminderDay, setNewReminderDay] = useState("");

  // Maintenance state
  const [maint, setMaint] = useState({
    noticeActive: false,
    noticeMessage: "",
    noticeStartsAt: "",
    noticeEndsAt: "",
    restrictActive: false,
    restrictMessage: "",
    restrictStartsAt: "",
    restrictEndsAt: "",
  });

  // WhatsApp credit rates state
  const [waRates, setWaRates] = useState({
    marketing: "3",
    utility: "1",
    authentication: "1",
    service: "1",
    creditPriceRupees: "0.50",
  });

  // Per-key saving + inline feedback
  const [savingKey, setSavingKey] = useState("");
  const [feedbackByKey, setFeedbackByKey] = useState({});

  const setKeyFeedback = (key, type, text) => {
    setFeedbackByKey((prev) => ({ ...prev, [key]: { type, text } }));
  };

  const loadSettings = useCallback(async () => {
    setLoading(true);
    setLoadError("");
    try {
      const data = await saFetch("/api/superadmin/settings");
      setTrialDays(String(data?.trial_days ?? 7));
      setTrialGraceDays(String(data?.trial_grace_days ?? 7));
      setReminderDays(
        Array.isArray(data?.expiry_reminder_days)
          ? data.expiry_reminder_days
          : [7, 3, 1]
      );

      const m = data?.maintenance || {};
      setMaint({
        noticeActive: Boolean(m.noticeActive),
        noticeMessage: m.noticeMessage || "",
        noticeStartsAt: isoToLocalInput(m.noticeStartsAt),
        noticeEndsAt: isoToLocalInput(m.noticeEndsAt),
        restrictActive: Boolean(m.restrictActive),
        restrictMessage: m.restrictMessage || "",
        restrictStartsAt: isoToLocalInput(m.restrictStartsAt),
        restrictEndsAt: isoToLocalInput(m.restrictEndsAt),
      });

      const w = data?.whatsapp_credit_rates || {};
      setWaRates({
        marketing: String(w.marketing ?? 3),
        utility: String(w.utility ?? 1),
        authentication: String(w.authentication ?? 1),
        service: String(w.service ?? 1),
        creditPriceRupees: paiseToRupeesStr(w.creditPricePaise ?? 50),
      });
    } catch (err) {
      setLoadError(err?.message || "Failed to load platform settings");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  const saveSetting = async (key, value, successLabel) => {
    setSavingKey(key);
    setKeyFeedback(key, "", "");
    try {
      await saFetch(`/api/superadmin/settings/${key}`, {
        method: "PUT",
        body: { value },
      });
      setKeyFeedback(key, "success", successLabel || `Saved ${key}.`);
    } catch (err) {
      setKeyFeedback(key, "error", err?.message || `Failed to save ${key}`);
    } finally {
      setSavingKey("");
    }
  };

  const handleAddReminderDay = () => {
    setKeyFeedback("expiry_reminder_days", "", "");
    const parsed = Number(newReminderDay);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 60) {
      setKeyFeedback(
        "expiry_reminder_days",
        "error",
        "Reminder day must be a whole number between 1 and 60."
      );
      return;
    }
    if (reminderDays.length >= 5) {
      setKeyFeedback(
        "expiry_reminder_days",
        "error",
        "You can configure at most 5 reminder days."
      );
      return;
    }
    if (reminderDays.includes(parsed)) {
      setKeyFeedback(
        "expiry_reminder_days",
        "error",
        `Day ${parsed} is already in the list.`
      );
      return;
    }
    setReminderDays((prev) => [...prev, parsed].sort((a, b) => b - a));
    setNewReminderDay("");
  };

  const handleRemoveReminderDay = (day) => {
    setKeyFeedback("expiry_reminder_days", "", "");
    if (reminderDays.length <= 1) {
      setKeyFeedback(
        "expiry_reminder_days",
        "error",
        "At least 1 expiry reminder day is required."
      );
      return;
    }
    setReminderDays((prev) => prev.filter((d) => d !== day));
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-[320px]">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-zinc-900 dark:text-white tracking-tight">
          Platform Settings
        </h1>
        <p className="text-sm text-zinc-500 dark:text-zinc-400">
          Global trial defaults, expiry reminders, maintenance windows, and WhatsApp credit pricing.
        </p>
      </div>

      {loadError && (
        <div className="flex items-center gap-2.5 p-4 rounded-xl bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-sm">
          <AlertCircle size={18} className="shrink-0" />
          <span>{loadError}</span>
        </div>
      )}

      {/* 1. Trial */}
      <section className="bg-surface-light dark:bg-surface-dark p-6 rounded-xl border border-zinc-200 dark:border-zinc-800 shadow-sm space-y-5">
        <div>
          <h2 className="text-lg font-bold text-zinc-900 dark:text-white">
            Trial
          </h2>
          <p className="text-xs text-zinc-500">
            Default trial duration and post-expiry grace period (0–90 days).
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <div className="space-y-3 p-4 rounded-xl bg-zinc-50 dark:bg-zinc-900/50 border border-zinc-200 dark:border-zinc-800">
            <div>
              <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1.5">
                Trial Days (trial_days)
              </label>
              <div className="flex gap-2">
                <input
                  type="number"
                  min={0}
                  max={90}
                  value={trialDays}
                  onChange={(e) => setTrialDays(e.target.value)}
                  className="flex-1 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3.5 py-2 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
                />
                <button
                  type="button"
                  data-testid="sa-settings-save-trial_days"
                  disabled={savingKey === "trial_days"}
                  onClick={() => {
                    const n = parseInt(trialDays, 10);
                    if (Number.isNaN(n) || n < 0 || n > 90) {
                      setKeyFeedback(
                        "trial_days",
                        "error",
                        "trial_days must be an integer between 0 and 90."
                      );
                      return;
                    }
                    saveSetting("trial_days", n, "Trial days saved.");
                  }}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-primary hover:bg-green-700 text-white text-sm font-semibold cursor-pointer disabled:opacity-50"
                >
                  <Save size={14} />
                  <span>{savingKey === "trial_days" ? "Saving..." : "Save"}</span>
                </button>
              </div>
            </div>
            <InlineFeedback status={feedbackByKey.trial_days} />
          </div>

          <div className="space-y-3 p-4 rounded-xl bg-zinc-50 dark:bg-zinc-900/50 border border-zinc-200 dark:border-zinc-800">
            <div>
              <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1.5">
                Trial Grace Days (trial_grace_days)
              </label>
              <div className="flex gap-2">
                <input
                  type="number"
                  min={0}
                  max={90}
                  value={trialGraceDays}
                  onChange={(e) => setTrialGraceDays(e.target.value)}
                  className="flex-1 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3.5 py-2 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
                />
                <button
                  type="button"
                  data-testid="sa-settings-save-trial_grace_days"
                  disabled={savingKey === "trial_grace_days"}
                  onClick={() => {
                    const n = parseInt(trialGraceDays, 10);
                    if (Number.isNaN(n) || n < 0 || n > 90) {
                      setKeyFeedback(
                        "trial_grace_days",
                        "error",
                        "trial_grace_days must be an integer between 0 and 90."
                      );
                      return;
                    }
                    saveSetting("trial_grace_days", n, "Trial grace days saved.");
                  }}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-primary hover:bg-green-700 text-white text-sm font-semibold cursor-pointer disabled:opacity-50"
                >
                  <Save size={14} />
                  <span>
                    {savingKey === "trial_grace_days" ? "Saving..." : "Save"}
                  </span>
                </button>
              </div>
            </div>
            <InlineFeedback status={feedbackByKey.trial_grace_days} />
          </div>
        </div>
      </section>

      {/* 2. Expiry Reminders */}
      <section className="bg-surface-light dark:bg-surface-dark p-6 rounded-xl border border-zinc-200 dark:border-zinc-800 shadow-sm space-y-4">
        <div>
          <h2 className="text-lg font-bold text-zinc-900 dark:text-white">
            Expiry Reminders
          </h2>
          <p className="text-xs text-zinc-500">
            Configure 1 to 5 unique days before expiry (each between 1 and 60).
          </p>
        </div>

        <div className="flex flex-wrap gap-2">
          {reminderDays.map((day) => (
            <span
              key={day}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold bg-primary/10 text-primary border border-primary/20"
            >
              <span>{day} {day === 1 ? "day" : "days"}</span>
              <button
                type="button"
                onClick={() => handleRemoveReminderDay(day)}
                className="hover:text-rose-600 cursor-pointer"
                aria-label={`Remove ${day} days`}
              >
                <X size={13} />
              </button>
            </span>
          ))}
        </div>

        <div className="flex flex-col sm:flex-row gap-3 items-stretch sm:items-center justify-between">
          <div className="flex gap-2 max-w-xs">
            <input
              type="number"
              min={1}
              max={60}
              value={newReminderDay}
              onChange={(e) => setNewReminderDay(e.target.value)}
              placeholder="Add days (1-60)"
              className="flex-1 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3.5 py-2 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
            />
            <button
              type="button"
              onClick={handleAddReminderDay}
              className="inline-flex items-center gap-1 px-3 py-2 rounded-lg border border-zinc-200 dark:border-zinc-700 text-sm font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 cursor-pointer"
            >
              <Plus size={15} />
              <span>Add</span>
            </button>
          </div>

          <button
            type="button"
            data-testid="sa-settings-save-expiry_reminder_days"
            disabled={savingKey === "expiry_reminder_days"}
            onClick={() => {
              if (reminderDays.length < 1 || reminderDays.length > 5) {
                setKeyFeedback(
                  "expiry_reminder_days",
                  "error",
                  "Please specify 1 to 5 reminder days."
                );
                return;
              }
              saveSetting(
                "expiry_reminder_days",
                reminderDays,
                "Expiry reminder days saved."
              );
            }}
            className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg bg-primary hover:bg-green-700 text-white text-sm font-semibold cursor-pointer disabled:opacity-50"
          >
            <Save size={14} />
            <span>
              {savingKey === "expiry_reminder_days" ? "Saving..." : "Save Reminders"}
            </span>
          </button>
        </div>

        <InlineFeedback status={feedbackByKey.expiry_reminder_days} />
      </section>

      {/* 3. Maintenance */}
      <section className="bg-surface-light dark:bg-surface-dark p-6 rounded-xl border border-zinc-200 dark:border-zinc-800 shadow-sm space-y-5">
        <div>
          <h2 className="text-lg font-bold text-zinc-900 dark:text-white">
            Maintenance
          </h2>
          <p className="text-xs text-zinc-500">
            Schedule platform notice banners and read-only operational restrictions.
          </p>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* Notice Banner */}
          <div className="p-4 rounded-xl bg-zinc-50 dark:bg-zinc-900/50 border border-zinc-200 dark:border-zinc-800 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-zinc-900 dark:text-white">
                Notice Banner
              </h3>
              <label className="inline-flex items-center gap-2 text-xs font-semibold text-zinc-700 dark:text-zinc-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={maint.noticeActive}
                  onChange={(e) =>
                    setMaint({ ...maint, noticeActive: e.target.checked })
                  }
                  className="rounded border-zinc-300 text-primary focus:ring-primary w-4 h-4"
                />
                <span>Active</span>
              </label>
            </div>

            <div>
              <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1">
                Notice Message
              </label>
              <textarea
                rows={2}
                value={maint.noticeMessage}
                onChange={(e) =>
                  setMaint({ ...maint, noticeMessage: e.target.value })
                }
                placeholder="Scheduled maintenance on Sunday 2:00 AM IST..."
                className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3.5 py-2 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1">
                  Starts At
                </label>
                <input
                  type="datetime-local"
                  value={maint.noticeStartsAt}
                  onChange={(e) =>
                    setMaint({ ...maint, noticeStartsAt: e.target.value })
                  }
                  className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3 py-2 text-xs text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1">
                  Ends At
                </label>
                <input
                  type="datetime-local"
                  value={maint.noticeEndsAt}
                  onChange={(e) =>
                    setMaint({ ...maint, noticeEndsAt: e.target.value })
                  }
                  className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3 py-2 text-xs text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
                />
              </div>
            </div>
          </div>

          {/* Restrict Operations */}
          <div className="p-4 rounded-xl bg-zinc-50 dark:bg-zinc-900/50 border border-zinc-200 dark:border-zinc-800 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-zinc-900 dark:text-white">
                Restrict Operations
              </h3>
              <label className="inline-flex items-center gap-2 text-xs font-semibold text-zinc-700 dark:text-zinc-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={maint.restrictActive}
                  onChange={(e) =>
                    setMaint({ ...maint, restrictActive: e.target.checked })
                  }
                  className="rounded border-zinc-300 text-primary focus:ring-primary w-4 h-4"
                />
                <span>Active</span>
              </label>
            </div>

            <div>
              <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1">
                Restriction Message
              </label>
              <textarea
                rows={2}
                value={maint.restrictMessage}
                onChange={(e) =>
                  setMaint({ ...maint, restrictMessage: e.target.value })
                }
                placeholder="Platform is temporarily read-only for database maintenance..."
                className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3.5 py-2 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1">
                  Starts At
                </label>
                <input
                  type="datetime-local"
                  value={maint.restrictStartsAt}
                  onChange={(e) =>
                    setMaint({ ...maint, restrictStartsAt: e.target.value })
                  }
                  className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3 py-2 text-xs text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1">
                  Ends At
                </label>
                <input
                  type="datetime-local"
                  value={maint.restrictEndsAt}
                  onChange={(e) =>
                    setMaint({ ...maint, restrictEndsAt: e.target.value })
                  }
                  className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3 py-2 text-xs text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
                />
              </div>
            </div>
          </div>
        </div>

        <InlineFeedback status={feedbackByKey.maintenance} />

        <div className="flex justify-end">
          <button
            type="button"
            data-testid="sa-settings-save-maintenance"
            disabled={savingKey === "maintenance"}
            onClick={() => {
              const payload = {
                noticeActive: Boolean(maint.noticeActive),
                noticeMessage: maint.noticeMessage,
                noticeStartsAt: localInputToIso(maint.noticeStartsAt),
                noticeEndsAt: localInputToIso(maint.noticeEndsAt),
                restrictActive: Boolean(maint.restrictActive),
                restrictMessage: maint.restrictMessage,
                restrictStartsAt: localInputToIso(maint.restrictStartsAt),
                restrictEndsAt: localInputToIso(maint.restrictEndsAt),
              };
              if (
                payload.noticeStartsAt &&
                payload.noticeEndsAt &&
                payload.noticeStartsAt > payload.noticeEndsAt
              ) {
                setKeyFeedback(
                  "maintenance",
                  "error",
                  "Notice start time must not be after notice end time."
                );
                return;
              }
              if (
                payload.restrictStartsAt &&
                payload.restrictEndsAt &&
                payload.restrictStartsAt > payload.restrictEndsAt
              ) {
                setKeyFeedback(
                  "maintenance",
                  "error",
                  "Restriction start time must not be after restriction end time."
                );
                return;
              }
              saveSetting("maintenance", payload, "Maintenance settings saved.");
            }}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-primary hover:bg-green-700 text-white text-sm font-semibold cursor-pointer disabled:opacity-50"
          >
            <Save size={14} />
            <span>
              {savingKey === "maintenance" ? "Saving..." : "Save Maintenance"}
            </span>
          </button>
        </div>
      </section>

      {/* 4. WhatsApp Credit Rates */}
      <section className="bg-surface-light dark:bg-surface-dark p-6 rounded-xl border border-zinc-200 dark:border-zinc-800 shadow-sm space-y-5">
        <div>
          <h2 className="text-lg font-bold text-zinc-900 dark:text-white">
            WhatsApp Credit Rates
          </h2>
          <p className="text-xs text-zinc-500">
            Credits consumed per message category and credit top-up price in rupees (stored in paise).
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
          <div>
            <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1">
              Marketing Credits
            </label>
            <input
              type="number"
              min={0}
              value={waRates.marketing}
              onChange={(e) =>
                setWaRates({ ...waRates, marketing: e.target.value })
              }
              className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3.5 py-2 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
            />
          </div>
          <div>
            <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1">
              Utility Credits
            </label>
            <input
              type="number"
              min={0}
              value={waRates.utility}
              onChange={(e) =>
                setWaRates({ ...waRates, utility: e.target.value })
              }
              className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3.5 py-2 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
            />
          </div>
          <div>
            <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1">
              Authentication Credits
            </label>
            <input
              type="number"
              min={0}
              value={waRates.authentication}
              onChange={(e) =>
                setWaRates({ ...waRates, authentication: e.target.value })
              }
              className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3.5 py-2 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
            />
          </div>
          <div>
            <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1">
              Service Credits
            </label>
            <input
              type="number"
              min={0}
              value={waRates.service}
              onChange={(e) =>
                setWaRates({ ...waRates, service: e.target.value })
              }
              className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3.5 py-2 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
            />
          </div>
          <div>
            <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1">
              Credit Price (₹)
            </label>
            <input
              type="number"
              min={0}
              step="0.01"
              value={waRates.creditPriceRupees}
              onChange={(e) =>
                setWaRates({ ...waRates, creditPriceRupees: e.target.value })
              }
              className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3.5 py-2 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
            />
          </div>
        </div>

        <InlineFeedback status={feedbackByKey.whatsapp_credit_rates} />

        <div className="flex justify-end">
          <button
            type="button"
            data-testid="sa-settings-save-whatsapp_credit_rates"
            disabled={savingKey === "whatsapp_credit_rates"}
            onClick={() => {
              const marketing = parseInt(waRates.marketing, 10);
              const utility = parseInt(waRates.utility, 10);
              const authentication = parseInt(waRates.authentication, 10);
              const service = parseInt(waRates.service, 10);
              const creditPricePaise = Math.round(
                Number(waRates.creditPriceRupees) * 100
              );

              if (
                [marketing, utility, authentication, service, creditPricePaise].some(
                  (v) => !Number.isInteger(v) || v < 0
                )
              ) {
                setKeyFeedback(
                  "whatsapp_credit_rates",
                  "error",
                  "All credit counts and price must be non-negative."
                );
                return;
              }
              saveSetting(
                "whatsapp_credit_rates",
                {
                  marketing,
                  utility,
                  authentication,
                  service,
                  creditPricePaise,
                },
                "WhatsApp credit rates saved."
              );
            }}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-primary hover:bg-green-700 text-white text-sm font-semibold cursor-pointer disabled:opacity-50"
          >
            <Save size={14} />
            <span>
              {savingKey === "whatsapp_credit_rates"
                ? "Saving..."
                : "Save Credit Rates"}
            </span>
          </button>
        </div>
      </section>
    </div>
  );
}
