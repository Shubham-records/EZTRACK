"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  KeyRound,
  MessageSquare,
  RefreshCw,
  Send,
  Trash2,
} from "lucide-react";
import { api } from "@/lib/api";
import { useToast } from "@/context/ToastContext";

const cardStyle =
  "bg-surface-light dark:bg-surface-dark p-6 rounded-xl border border-zinc-200 dark:border-zinc-800 shadow-sm";
const inputStyle =
  "w-full bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 rounded-lg px-4 py-2.5 text-sm text-zinc-900 dark:text-white focus:ring-2 focus:ring-primary focus:border-transparent outline-none transition-all";
const labelStyle =
  "block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1";

const USE_LABELS = {
  ADMISSION: "Admission",
  RE_ADMISSION: "Re-Admission",
  RENEWAL: "Renewal",
  PROTEIN: "Protein",
  PLAN_BEFORE: "Plan Expiry Alert",
  PLAN_EXPIRY: "Plan expiry",
  PLAN_GRACE: "Plan Expiry Grace",
  // Retired uses. Only old messages have them.
  TEST: "Test message",
  BILL: "Bill",
  BILL_TEXT: "Bill without image",
};

// Labels for the blanks in a template text, for example {customerName}.
const VARIABLE_LABELS = {
  customerName: "Customer name",
  gymName: "Gym name",
  receiptNumber: "Receipt number",
  total: "Total",
  paidAmount: "Paid amount",
  balance: "Balance",
  expiryDate: "Expiry date",
  daysLeft: "Days left",
  gymPhone: "Gym phone",
  planType: "Plan type",
  planPeriod: "Plan period",
  date: "Date",
  paymentMode: "Payment mode",
  branchName: "Branch name",
};

// Show the template text with a labelled box for each blank.
function TemplateText({ body }) {
  return String(body || "")
    .split(/(\{[A-Za-z0-9_]+\})/)
    .map((part, i) => {
      if (i % 2 === 0) return part;
      const name = part.slice(1, -1);
      return (
        <span
          key={i}
          className="px-1.5 py-0.5 rounded bg-primary/10 text-primary text-xs font-semibold"
        >
          {VARIABLE_LABELS[name] || name}
        </span>
      );
    });
}

const TEMPLATE_STATUS_META = {
  NOT_SENT: {
    label: "Not sent",
    cls: "bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300",
  },
  PENDING: {
    label: "Pending",
    cls: "bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300",
  },
  APPROVED: {
    label: "Approved",
    cls: "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-300",
  },
  REJECTED: {
    label: "Rejected",
    cls: "bg-rose-100 text-rose-800 dark:bg-rose-900/30 dark:text-rose-300",
  },
  PAUSED: {
    label: "Paused",
    cls: "bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300",
  },
  DISABLED: {
    label: "Disabled",
    cls: "bg-rose-100 text-rose-800 dark:bg-rose-900/30 dark:text-rose-300",
  },
  MISSING: {
    label: "Missing",
    cls: "bg-rose-100 text-rose-800 dark:bg-rose-900/30 dark:text-rose-300",
  },
};

const TEMPLATES_PER_PAGE = 5;
const TEMPLATE_FILTERS = [
  { id: "all", label: "All", match: () => true, emptyText: "No templates." },
  {
    id: "approved",
    label: "Approved",
    match: (t) => t.status === "APPROVED",
    emptyText: "No approved templates.",
  },
  {
    id: "pending",
    label: "Pending",
    match: (t) => t.status === "PENDING",
    emptyText: "No pending templates.",
  },
  {
    id: "not-approved",
    label: "Not approved",
    match: (t) => t.status !== "APPROVED" && t.status !== "PENDING",
    emptyText: "All templates are approved or pending.",
  },
];

// A browser without this CSS property must use a password field to hide the key.
const CAN_MASK_TEXT =
  typeof CSS !== "undefined" && Boolean(CSS.supports?.("-webkit-text-security", "disc"));

const SENDABLE_STATUSES = new Set(["NOT_SENT", "REJECTED", "MISSING"]);
const TERMINAL_MESSAGE_STATUSES = new Set(["DELIVERED", "READ", "FAILED", "CANCELLED"]);

function formatCost(value) {
  if (value === null || value === undefined || value === "") return "—";
  const num = Number(value);
  if (!Number.isFinite(num)) return "—";
  return `Rs ${num.toFixed(2)}`;
}

function formatDateTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("en-IN", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function LocalConfirmModal({
  isOpen,
  title,
  message,
  confirmText,
  isDestructive = false,
  busy = false,
  dialogTestId,
  confirmTestId,
  cancelTestId,
  onClose,
  onConfirm,
}) {
  if (!isOpen) return null;
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
      onClick={() => !busy && onClose()}
    >
      <div
        role="dialog"
        aria-modal="true"
        data-testid={dialogTestId}
        onClick={(e) => e.stopPropagation()}
        className="bg-white dark:bg-zinc-900 rounded-2xl shadow-xl w-full max-w-sm border border-zinc-200 dark:border-zinc-800 overflow-hidden"
      >
        <div className="p-6 space-y-2">
          <h3 className="text-lg font-bold text-zinc-900 dark:text-white">{title}</h3>
          <p className="text-sm text-zinc-600 dark:text-zinc-300">{message}</p>
        </div>
        <div className="px-6 py-4 bg-zinc-50 dark:bg-zinc-800/50 border-t border-zinc-100 dark:border-zinc-800 flex justify-end gap-3">
          <button
            type="button"
            data-testid={cancelTestId}
            disabled={busy}
            onClick={onClose}
            className="px-4 py-2 rounded-xl text-sm font-semibold text-zinc-700 dark:text-zinc-300 hover:bg-zinc-200 dark:hover:bg-zinc-700 cursor-pointer disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            data-testid={confirmTestId}
            disabled={busy}
            onClick={onConfirm}
            className={`px-4 py-2 rounded-xl text-sm font-bold text-white shadow-sm cursor-pointer disabled:opacity-50 ${
              isDestructive ? "bg-rose-600 hover:bg-rose-700" : "bg-primary hover:bg-teal-700"
            }`}
          >
            {busy ? "Please wait..." : confirmText}
          </button>
        </div>
      </div>
    </div>
  );
}

export default function WhatsAppConnection() {
  const { showToast } = useToast();
  const [role, setRole] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");

  const [connection, setConnection] = useState(null);
  const [templates, setTemplates] = useState([]);
  const [templatesError, setTemplatesError] = useState("");
  const [messages, setMessages] = useState([]);
  const [messagesError, setMessagesError] = useState("");

  // Not-connected and key-change form state (keep key only in component state)
  const [apiKey, setApiKey] = useState("");
  const [changingKey, setChangingKey] = useState(false);
  const [checkingKey, setCheckingKey] = useState(false);
  const [checkError, setCheckError] = useState("");
  const [checkResult, setCheckResult] = useState(null);
  const [selectedNumberId, setSelectedNumberId] = useState("");
  const [connecting, setConnecting] = useState(false);

  const [isReadOnly, setIsReadOnly] = useState(false);
  const [refreshBlocked, setRefreshBlocked] = useState(false);

  // Connected actions
  const [refreshingConn, setRefreshingConn] = useState(false);
  const [disconnectOpen, setDisconnectOpen] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);

  // Templates actions
  const [submitOpen, setSubmitOpen] = useState(false);
  const [submittingTemplates, setSubmittingTemplates] = useState(false);
  const [refreshingTemplates, setRefreshingTemplates] = useState(false);
  const [templateFilter, setTemplateFilter] = useState("all");
  const [templatePage, setTemplatePage] = useState(1);

  // Test send state
  const [testTemplateId, setTestTemplateId] = useState("");
  const [testPhone, setTestPhone] = useState("");
  const [testConfirmOpen, setTestConfirmOpen] = useState(false);
  const [sendingTest, setSendingTest] = useState(false);
  const [testError, setTestError] = useState("");
  const [activeTestMsg, setActiveTestMsg] = useState(null);

  const [refreshingMessages, setRefreshingMessages] = useState(false);

  const mountedRef = useRef(true);
  const testPollTimerRef = useRef(null);
  const pollGenRef = useRef(0);
  const submitReloadTimersRef = useRef([]);

  const stopTestPolling = useCallback(() => {
    pollGenRef.current += 1;
    if (testPollTimerRef.current) {
      clearTimeout(testPollTimerRef.current);
      testPollTimerRef.current = null;
    }
  }, []);

  const clearSubmitReloadTimers = useCallback(() => {
    submitReloadTimersRef.current.forEach((id) => clearTimeout(id));
    submitReloadTimersRef.current = [];
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      setApiKey("");
      stopTestPolling();
      clearSubmitReloadTimers();
    };
  }, [stopTestPolling, clearSubmitReloadTimers]);

  const loadAccessState = useCallback(async () => {
    try {
      const res = await api.get("/api/auth/access-state");
      if (mountedRef.current && res.ok && res.data) {
        setIsReadOnly(Boolean(res.data.readOnly));
      }
    } catch {
      // Keep the current read-only state on a brief error.
    }
  }, []);

  useEffect(() => {
    const onReadOnly = () => {
      loadAccessState();
    };
    window.addEventListener("ezt-read-only", onReadOnly);
    return () => window.removeEventListener("ezt-read-only", onReadOnly);
  }, [loadAccessState]);

  const loadData = useCallback(async () => {
    setLoadError("");
    try {
      const [connRes, tplRes, msgRes] = await Promise.all([
        api.get("/api/whatsapp/connection"),
        api.get("/api/whatsapp/templates"),
        api.get("/api/whatsapp/messages?page=1&limit=20"),
      ]);
      if (!mountedRef.current) return;
      if (!connRes.ok) {
        setLoadError(
          api.extractErrorMessage(connRes.data, "Could not load WhatsApp connection.")
        );
        return;
      }
      setConnection(connRes.data);
      if (tplRes.ok && Array.isArray(tplRes.data)) {
        setTemplates(tplRes.data);
        setTemplatesError("");
      } else {
        setTemplatesError(
          api.extractErrorMessage(tplRes.data, "Could not load templates.")
        );
      }
      if (msgRes.ok && Array.isArray(msgRes.data?.items)) {
        setMessages(msgRes.data.items);
        setMessagesError("");
      } else {
        setMessagesError(
          api.extractErrorMessage(msgRes.data, "Could not load messages.")
        );
      }
    } catch {
      if (!mountedRef.current) return;
      setLoadError("Could not load WhatsApp connection.");
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  const initConnection = useCallback(async () => {
    setLoadError("");
    setLoading(true);
    try {
      const meRes = await api.get("/api/auth/me");
      if (!mountedRef.current) return;
      if (!meRes.ok) {
        setLoadError(
          api.extractErrorMessage(meRes.data, "Could not check account access.")
        );
        setLoading(false);
        return;
      }
      const userRole = meRes.data?.role || null;
      setRole(userRole);
      if (userRole === "OWNER" || userRole === "MANAGER") {
        await Promise.all([loadData(), loadAccessState()]);
      } else {
        setLoading(false);
      }
    } catch {
      if (mountedRef.current) {
        setLoadError("Could not check account access.");
        setLoading(false);
      }
    }
  }, [loadData, loadAccessState]);

  useEffect(() => {
    initConnection();
  }, [initConnection]);

  const isOwner = role === "OWNER";
  const canView = role === "OWNER" || role === "MANAGER";

  const verifiedTemplates = useMemo(
    () => templates.filter((t) => t.status === "APPROVED"),
    [templates]
  );

  // The default test template is the first approved one.
  useEffect(() => {
    if (verifiedTemplates.length === 0) {
      setTestTemplateId("");
      return;
    }
    const stillValid = verifiedTemplates.some((t) => t.id === testTemplateId);
    if (!stillValid) {
      setTestTemplateId(verifiedTemplates[0].id);
    }
  }, [verifiedTemplates, testTemplateId]);

  const activeFilter = TEMPLATE_FILTERS.find((f) => f.id === templateFilter);
  const filteredTemplates = templates.filter(activeFilter.match);
  const pageCount = Math.max(1, Math.ceil(filteredTemplates.length / TEMPLATES_PER_PAGE));
  const currentPage = Math.min(templatePage, pageCount);
  const pageTemplates = filteredTemplates.slice(
    (currentPage - 1) * TEMPLATES_PER_PAGE,
    currentPage * TEMPLATES_PER_PAGE
  );

  // After a refresh, go to the last page if the current page no longer exists.
  useEffect(() => {
    if (templatePage > pageCount) setTemplatePage(pageCount);
  }, [templatePage, pageCount]);

  // Refresh every 60s while any template is Pending, gym is writable, and user can manage.
  const hasInReview =
    Boolean(connection?.connected) && templates.some((t) => t.status === "PENDING");

  useEffect(() => {
    if (!canView || isReadOnly || refreshBlocked || !hasInReview) return undefined;

    let cancelled = false;
    const tick = async () => {
      if (cancelled) return;
      if (typeof document !== "undefined" && document.visibilityState !== "visible") {
        return;
      }
      try {
        const res = await api.post("/api/whatsapp/templates/refresh", {});
        if (cancelled || !mountedRef.current) return;
        if (res.status === 403) {
          setRefreshBlocked(true);
          return;
        }
        if (res.ok && Array.isArray(res.data?.templates)) {
          setTemplates(res.data.templates);
          setTemplatesError("");
        }
      } catch (err) {
        if (err?.isReadOnly && mountedRef.current) {
          setIsReadOnly(true);
        }
      }
    };

    const intervalId = setInterval(tick, 60_000);
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        tick();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      cancelled = true;
      clearInterval(intervalId);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [canView, isReadOnly, refreshBlocked, hasInReview]);

  const handleCheckKey = async (e) => {
    e.preventDefault();
    if (!apiKey.trim()) {
      setCheckError("Enter your API key.");
      return;
    }
    setCheckingKey(true);
    setCheckError("");
    setCheckResult(null);
    setSelectedNumberId("");
    try {
      const res = await api.post("/api/whatsapp/connection/check", {
        apiKey: apiKey.trim(),
      });
      if (!mountedRef.current) return;
      if (!res.ok) {
        const msg = api.extractErrorMessage(res.data, "Could not check API key.");
        setCheckError(msg);
        return;
      }
      setCheckResult(res.data);
      const firstNum = res.data?.numbers?.[0];
      if (firstNum) {
        setSelectedNumberId(firstNum.phoneNumberId);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setCheckError(err?.message || "Could not check API key.");
    } finally {
      if (mountedRef.current) setCheckingKey(false);
    }
  };

  const handleConnect = async () => {
    if (!apiKey.trim() || !selectedNumberId) return;
    setConnecting(true);
    setCheckError("");
    try {
      const res = await api.put("/api/whatsapp/connection", {
        apiKey: apiKey.trim(),
        phoneNumberId: selectedNumberId,
      });
      if (!mountedRef.current) return;
      if (!res.ok) {
        const msg = api.extractErrorMessage(res.data, "Could not connect account.");
        setCheckError(msg);
        showToast(msg, "error");
        return;
      }
      setApiKey("");
      setCheckResult(null);
      setSelectedNumberId("");
      setChangingKey(false);
      setConnection(res.data);
      showToast("WhatsApp account connected.", "success");
      await loadData();
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err?.message || "Could not connect account.";
      setCheckError(msg);
      showToast(msg, "error");
    } finally {
      if (mountedRef.current) setConnecting(false);
    }
  };

  const handleRefreshConnection = async () => {
    setRefreshingConn(true);
    try {
      const res = await api.post("/api/whatsapp/connection/refresh", {});
      if (!mountedRef.current) return;
      if (res.ok) {
        setConnection(res.data);
        if (res.data?.lastError) {
          showToast(res.data.lastError, "error");
        } else {
          showToast("Connection status updated.", "success");
        }
      } else {
        showToast(
          api.extractErrorMessage(res.data, "Could not refresh connection."),
          "error"
        );
      }
    } catch (err) {
      if (mountedRef.current) {
        showToast(err?.message || "Could not refresh connection.", "error");
      }
    } finally {
      if (mountedRef.current) setRefreshingConn(false);
    }
  };

  const handleDisconnect = async () => {
    setDisconnecting(true);
    try {
      const res = await api.delete("/api/whatsapp/connection");
      if (!mountedRef.current) return;
      if (!res.ok) {
        showToast(
          api.extractErrorMessage(res.data, "Could not disconnect account."),
          "error"
        );
        return;
      }
      setDisconnectOpen(false);
      setChangingKey(false);
      setApiKey("");
      setCheckResult(null);
      setActiveTestMsg(null);
      stopTestPolling();
      clearSubmitReloadTimers();
      showToast("WhatsApp account disconnected.", "success");
      await loadData();
    } catch (err) {
      if (mountedRef.current) {
        showToast(err?.message || "Could not disconnect account.", "error");
      }
    } finally {
      if (mountedRef.current) setDisconnecting(false);
    }
  };

  const fetchTemplates = useCallback(async ({ showError = true } = {}) => {
    setRefreshingTemplates(true);
    try {
      const res = await api.get("/api/whatsapp/templates");
      if (!mountedRef.current) return;
      if (res.ok && Array.isArray(res.data)) {
        setTemplates(res.data);
        setTemplatesError("");
      } else if (showError) {
        setTemplatesError(
          api.extractErrorMessage(res.data, "Could not load templates.")
        );
      }
    } catch {
      if (mountedRef.current && showError) {
        setTemplatesError("Could not load templates.");
      }
    } finally {
      if (mountedRef.current) setRefreshingTemplates(false);
    }
  }, []);

  const retryTemplates = useCallback(
    () => fetchTemplates({ showError: true }),
    [fetchTemplates]
  );

  const scheduleSubmitTemplateReloads = useCallback(() => {
    clearSubmitReloadTimers();
    // The server saves the status after all templates are sent. A slow send can take about a minute.
    submitReloadTimersRef.current = [5, 15, 30, 60, 90].map((seconds) =>
      setTimeout(() => {
        if (mountedRef.current) {
          fetchTemplates({ showError: false });
        }
      }, seconds * 1000)
    );
  }, [clearSubmitReloadTimers, fetchTemplates]);

  const handleSubmitTemplates = async () => {
    setSubmittingTemplates(true);
    try {
      const res = await api.post("/api/whatsapp/templates/submit", {});
      if (!mountedRef.current) return;
      if (!res.ok) {
        // Status 0, 502, 504, or 524 means the server can still finish the send.
        const offline = res.status === 0 && navigator.onLine === false;
        if (!offline && [0, 502, 504, 524].includes(res.status)) {
          setSubmitOpen(false);
          showToast(
            "The server needs more time. The status shows here when it is ready.",
            "info"
          );
          scheduleSubmitTemplateReloads();
          return;
        }
        showToast(
          api.extractErrorMessage(res.data, "Could not send templates."),
          "error"
        );
        return;
      }
      clearSubmitReloadTimers();
      setSubmitOpen(false);
      const results = Array.isArray(res.data?.results) ? res.data.results : [];
      const failed = results.find((r) => !r.ok);
      if (failed) {
        showToast(failed.error || "Some templates could not be sent.", "error");
      } else {
        showToast("Templates sent for verification.", "success");
      }
      await loadData();
    } catch (err) {
      if (mountedRef.current) {
        showToast(err?.message || "Could not send templates.", "error");
      }
    } finally {
      if (mountedRef.current) setSubmittingTemplates(false);
    }
  };

  const handleRefreshTemplates = async () => {
    setRefreshingTemplates(true);
    try {
      const res = await api.post("/api/whatsapp/templates/refresh", {});
      if (!mountedRef.current) return;
      if (res.ok) {
        if (Array.isArray(res.data?.templates)) {
          setTemplates(res.data.templates);
          setTemplatesError("");
        }
        showToast("Template status updated.", "success");
      } else {
        showToast(
          api.extractErrorMessage(res.data, "Could not refresh templates."),
          "error"
        );
      }
    } catch (err) {
      if (err?.isReadOnly && mountedRef.current) {
        setIsReadOnly(true);
      }
      if (mountedRef.current && !err?.isReadOnly) {
        showToast(err?.message || "Could not refresh templates.", "error");
      }
    } finally {
      if (mountedRef.current) setRefreshingTemplates(false);
    }
  };

  const refreshMessages = useCallback(async () => {
    setRefreshingMessages(true);
    try {
      const res = await api.get("/api/whatsapp/messages?page=1&limit=20");
      if (!mountedRef.current) return;
      if (res.ok && Array.isArray(res.data?.items)) {
        setMessages(res.data.items);
        setMessagesError("");
      } else {
        setMessagesError(
          api.extractErrorMessage(res.data, "Could not load messages.")
        );
      }
    } catch {
      if (mountedRef.current) {
        setMessagesError("Could not load messages.");
      }
    } finally {
      if (mountedRef.current) setRefreshingMessages(false);
    }
  }, []);

  const pollTestMessage = useCallback(
    (msgId, startedAtMs) => {
      stopTestPolling();
      const gen = pollGenRef.current;
      const elapsed = Date.now() - startedAtMs;
      if (elapsed >= 60_000) return;

      testPollTimerRef.current = setTimeout(async () => {
        if (!mountedRef.current || pollGenRef.current !== gen) return;
        try {
          const res = await api.get(`/api/whatsapp/messages/${msgId}`);
          if (!mountedRef.current || pollGenRef.current !== gen) return;
          if (res.ok && res.data) {
            setActiveTestMsg(res.data);
            setMessages((prev) => {
              const exists = prev.some((m) => m.id === res.data.id);
              if (!exists) return [res.data, ...prev].slice(0, 20);
              return prev.map((m) => (m.id === res.data.id ? res.data : m));
            });
            if (TERMINAL_MESSAGE_STATUSES.has(res.data.status)) {
              return;
            }
          }
        } catch {
          // Keep polling until 60s limit
        }
        if (mountedRef.current && pollGenRef.current === gen && Date.now() - startedAtMs < 60_000) {
          pollTestMessage(msgId, startedAtMs);
        }
      }, 3000);
    },
    [stopTestPolling]
  );

  const handleConfirmSendTest = async () => {
    if (sendingTest || !testTemplateId || !testPhone.trim()) return;
    setSendingTest(true);
    setTestError("");
    try {
      const res = await api.post("/api/whatsapp/test", {
        standardTemplateId: testTemplateId,
        phone: testPhone.trim(),
      });
      if (!mountedRef.current) return;
      if (!res.ok) {
        // A gateway error is also no answer: the server can have the request.
        if (res.status === 0 || res.status === 502 || res.status === 504) {
          const msg = "No answer from the server. Check Recent Messages before you send again.";
          setTestError(msg);
          setTestConfirmOpen(false);
          // The user must type the number again. This prevents a quick second send.
          setTestPhone("");
          showToast(msg, "warning");
          refreshMessages();
          return;
        }
        const msg = api.extractErrorMessage(res.data, "Could not send test message.");
        setTestError(msg);
        setTestConfirmOpen(false);
        showToast(msg, "error");
        return;
      }
      setTestConfirmOpen(false);
      stopTestPolling();
      const msgId = res.data?.id || res.data?.messageId;
      const initial = { id: msgId, status: res.data?.status || "QUEUED", errorMessage: null };
      setActiveTestMsg(initial);
      showToast("Test message queued.", "success");
      refreshMessages();
      if (msgId && !TERMINAL_MESSAGE_STATUSES.has(initial.status)) {
        pollTestMessage(msgId, Date.now());
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setTestConfirmOpen(false);
      if (err?.isReadOnly) return;
      const msg = err?.message || "Could not send test message.";
      setTestError(msg);
      showToast(msg, "error");
    } finally {
      if (mountedRef.current) setSendingTest(false);
    }
  };

  if (role !== null && !canView) {
    return null;
  }

  if (loading) {
    return (
      <div className={cardStyle} data-testid="whatsapp-connection-loading">
        <div className="flex items-center justify-center h-28">
          <div className="animate-spin rounded-full h-7 w-7 border-b-2 border-primary" />
        </div>
      </div>
    );
  }

  if (loadError) {
    return (
      <div role="alert" className={cardStyle} data-testid="whatsapp-connection-error">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 text-rose-600 dark:text-rose-400 text-sm">
            <AlertCircle size={18} className="shrink-0" />
            <span>{loadError}</span>
          </div>
          <button
            type="button"
            data-testid="wa-conn-retry-btn"
            onClick={() => {
              if (!role) {
                initConnection();
              } else {
                setLoading(true);
                loadData();
              }
            }}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-zinc-100 dark:bg-zinc-800 text-sm font-semibold text-zinc-800 dark:text-zinc-200 hover:bg-zinc-200 dark:hover:bg-zinc-700 cursor-pointer"
          >
            <RefreshCw size={14} /> Try again
          </button>
        </div>
      </div>
    );
  }

  const isConnected = Boolean(connection?.connected);
  const hasSendable = templates.some((t) => SENDABLE_STATUSES.has(t.status));
  const selectedTestTpl = verifiedTemplates.find((t) => t.id === testTemplateId);
  const testCostVal = selectedTestTpl?.cost ?? 0.25;
  const testCostStr = Number.isFinite(Number(testCostVal))
    ? Number(testCostVal).toFixed(2)
    : "0.25";

  const renderKeyForm = (showCancel = false) => (
    <div className="space-y-4">
      <form onSubmit={handleCheckKey} className="space-y-3 max-w-xl">
        <div>
          <label htmlFor="wa-api-key-input" className={labelStyle}>
            API key
          </label>
          <div className="flex flex-col sm:flex-row gap-2">
            <input
              id="wa-api-key-input"
              name="waProviderApiKey"
              type={CAN_MASK_TEXT ? "text" : "password"}
              style={{ WebkitTextSecurity: "disc" }}
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="off"
              data-1p-ignore="true"
              data-lpignore="true"
              disabled={checkingKey || connecting}
              data-testid="wa-api-key-input"
              value={apiKey}
              onChange={(e) => {
                setApiKey(e.target.value);
                setCheckError("");
                if (checkResult) {
                  setCheckResult(null);
                  setSelectedNumberId("");
                }
              }}
              placeholder="Paste Fast2SMS API key"
              className={inputStyle}
            />
            <button
              type="submit"
              data-testid="wa-check-btn"
              disabled={checkingKey || connecting || !apiKey.trim()}
              className="px-4 py-2.5 rounded-lg bg-zinc-900 dark:bg-zinc-700 text-white text-sm font-semibold hover:bg-zinc-800 disabled:opacity-50 cursor-pointer shrink-0"
            >
              {checkingKey ? "Checking..." : "Check"}
            </button>
            {showCancel && (
              <button
                type="button"
                data-testid="wa-change-key-cancel-btn"
                disabled={checkingKey || connecting}
                onClick={() => {
                  setChangingKey(false);
                  setApiKey("");
                  setCheckError("");
                  setCheckResult(null);
                  setSelectedNumberId("");
                }}
                className="px-4 py-2.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-sm font-semibold text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50 cursor-pointer shrink-0"
              >
                Cancel
              </button>
            )}
          </div>
          <p className="text-xs text-zinc-500 mt-1.5" data-testid="wa-api-key-help">
            Make an extra key in Fast2SMS, Settings, API Key, with full access to WhatsApp and Webhooks and view access to Wallet.
          </p>
        </div>
      </form>

      {checkError && (
        <div
          role="alert"
          data-testid="wa-check-error"
          className="flex items-center gap-2 p-3 rounded-lg bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-sm"
        >
          <AlertCircle size={16} className="shrink-0" />
          <span>{checkError}</span>
        </div>
      )}

      {checkResult && (
        <div
          data-testid="wa-check-result"
          className="p-4 rounded-xl bg-zinc-50 dark:bg-zinc-800/50 border border-zinc-200 dark:border-zinc-700 space-y-4 max-w-xl"
        >
          <p className="text-sm font-semibold text-zinc-900 dark:text-white" data-testid="wa-check-balance">
            Balance: {formatCost(checkResult.balance)}
          </p>

          <div className="space-y-2">
            <p className={labelStyle}>Select WhatsApp number</p>
            {(checkResult.numbers || []).map((num) => (
              <label
                key={num.phoneNumberId}
                data-testid={`wa-number-option-${num.phoneNumberId}`}
                className={`flex items-center justify-between gap-3 p-3 rounded-lg border cursor-pointer ${
                  selectedNumberId === num.phoneNumberId
                    ? "border-primary bg-primary/5"
                    : "border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                }`}
              >
                <div className="flex items-center gap-2.5">
                  <input
                    type="radio"
                    name="waNumberChoice"
                    value={num.phoneNumberId}
                    disabled={connecting}
                    checked={selectedNumberId === num.phoneNumberId}
                    onChange={() => setSelectedNumberId(num.phoneNumberId)}
                    className="text-primary focus:ring-primary"
                  />
                  <div>
                    <p className="text-sm font-semibold text-zinc-900 dark:text-white">
                      {num.displayName || "WhatsApp Number"} · {num.displayNumber}
                    </p>
                    <p className="text-xs text-zinc-500">
                      Quality: {num.qualityRating || "—"} · Limit: {num.messagingLimit || "—"}
                    </p>
                  </div>
                </div>
              </label>
            ))}
          </div>

          <button
            type="button"
            data-testid="wa-connect-btn"
            disabled={connecting || !selectedNumberId}
            onClick={handleConnect}
            className="px-5 py-2.5 rounded-lg bg-primary hover:bg-teal-700 text-white text-sm font-semibold cursor-pointer disabled:opacity-50"
          >
            {connecting ? "Connecting..." : "Connect"}
          </button>
        </div>
      )}
    </div>
  );

  return (
    <div className="space-y-6" data-testid="whatsapp-provider-section">
      {/* 1. Connection Card */}
      <div className={cardStyle} data-testid="wa-connection-card">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <div className="flex items-center gap-2">
            <KeyRound size={18} className="text-primary" />
            <h2 className="text-lg font-bold text-zinc-900 dark:text-white">
              Fast2SMS WhatsApp Connection
            </h2>
          </div>
          {isConnected && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="wa-refresh-conn-btn"
                onClick={handleRefreshConnection}
                disabled={refreshingConn}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs font-semibold text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 cursor-pointer disabled:opacity-50"
              >
                <RefreshCw size={13} />
                <span>{refreshingConn ? "Checking..." : "Check again"}</span>
              </button>
              {isOwner && !changingKey && (
                <button
                  type="button"
                  data-testid="wa-change-key-btn"
                  onClick={() => {
                    setChangingKey(true);
                    setApiKey("");
                    setCheckError("");
                    setCheckResult(null);
                    setSelectedNumberId("");
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs font-semibold text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 cursor-pointer"
                >
                  <KeyRound size={13} />
                  <span>Change key</span>
                </button>
              )}
              {isOwner && (
                <button
                  type="button"
                  data-testid="wa-disconnect-btn"
                  onClick={() => setDisconnectOpen(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-rose-200 dark:border-rose-800 text-xs font-semibold text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-900/20 cursor-pointer"
                >
                  <Trash2 size={13} />
                  <span>Disconnect</span>
                </button>
              )}
            </div>
          )}
        </div>

        {!isConnected ? (
          !isOwner ? (
            <p className="text-sm text-zinc-500" data-testid="wa-manager-not-connected">
              No WhatsApp account is connected. Ask the gym owner to connect one.
            </p>
          ) : (
            <div className="space-y-4">
              <p className="text-sm text-zinc-600 dark:text-zinc-400">
                Connect your Fast2SMS account to send WhatsApp messages from EZTRACK. Until then, the phone share works as now.
              </p>
              {renderKeyForm(false)}
            </div>
          )
        ) : (
          <div className="space-y-4">
            {connection.lastError && (
              <div
                role="alert"
                data-testid="wa-conn-last-error"
                className="flex items-center gap-2.5 p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-300 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-sm"
              >
                <AlertCircle size={16} className="shrink-0" />
                <span>{connection.lastError}</span>
              </div>
            )}

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-800/60">
                <p className={labelStyle}>Name</p>
                <p className="text-sm font-semibold text-zinc-900 dark:text-white" data-testid="wa-conn-display-name">
                  {connection.displayName || "—"}
                </p>
              </div>
              <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-800/60">
                <p className={labelStyle}>Number</p>
                <p className="text-sm font-semibold text-zinc-900 dark:text-white" data-testid="wa-conn-number">
                  {connection.displayNumber || "—"}
                </p>
              </div>
              <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-800/60">
                <p className={labelStyle}>Status</p>
                <p
                  data-testid="wa-conn-status"
                  className={`text-sm font-bold ${
                    connection.status === "CONNECTED"
                      ? "text-emerald-600 dark:text-emerald-400"
                      : "text-rose-600 dark:text-rose-400"
                  }`}
                >
                  {connection.status}
                </p>
              </div>
              <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-800/60">
                <p className={labelStyle}>Balance</p>
                <p className="text-sm font-semibold text-zinc-900 dark:text-white" data-testid="wa-conn-balance">
                  {formatCost(connection.balance)}
                </p>
              </div>
              <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-800/60">
                <p className={labelStyle}>Quality</p>
                <p className="text-sm font-semibold text-zinc-900 dark:text-white" data-testid="wa-conn-quality">
                  {connection.qualityRating || "—"}
                </p>
              </div>
              <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-800/60">
                <p className={labelStyle}>Limit</p>
                <p className="text-sm font-semibold text-zinc-900 dark:text-white" data-testid="wa-conn-limit">
                  {connection.messagingLimit || "—"}
                </p>
              </div>
              <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-800/60">
                <p className={labelStyle}>API key</p>
                <p className="text-sm font-mono font-semibold text-zinc-900 dark:text-white" data-testid="wa-conn-key-last4">
                  Ending in {connection.apiKeyLast4}
                </p>
              </div>
              <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-800/60">
                <p className={labelStyle}>Last check</p>
                <p className="text-sm font-semibold text-zinc-900 dark:text-white" data-testid="wa-conn-last-check">
                  {formatDateTime(connection.lastCheckedAt)}
                </p>
              </div>
            </div>

            {isOwner && changingKey && (
              <div
                data-testid="wa-change-key-panel"
                className="pt-4 border-t border-zinc-200 dark:border-zinc-800"
              >
                {renderKeyForm(true)}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 2. Templates & Test Send Card */}
      <div className={cardStyle} data-testid="wa-templates-card">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <div className="flex items-center gap-2">
            <MessageSquare size={18} className="text-primary" />
            <h2 className="text-lg font-bold text-zinc-900 dark:text-white">
              Message Templates
            </h2>
          </div>
          {isConnected && templates.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              {isOwner && hasSendable && (
                <button
                  type="button"
                  data-testid="wa-submit-templates-btn"
                  disabled={submittingTemplates}
                  onClick={() => setSubmitOpen(true)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-primary hover:bg-teal-700 text-white text-xs font-semibold cursor-pointer disabled:opacity-50"
                >
                  <Send size={13} />
                  <span>Send for verification</span>
                </button>
              )}
              <button
                type="button"
                data-testid="wa-refresh-templates-btn"
                disabled={refreshingTemplates}
                onClick={handleRefreshTemplates}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs font-semibold text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 cursor-pointer disabled:opacity-50"
              >
                <RefreshCw size={13} />
                <span>{refreshingTemplates ? "Refreshing..." : "Refresh status"}</span>
              </button>
            </div>
          )}
        </div>
        <p className="-mt-2 mb-4 text-xs text-zinc-500" data-testid="wa-manual-share-note">
          The manual share uses these texts now. Automatic messages need WhatsApp approval.
        </p>

        {templatesError && (
          <div
            role="alert"
            data-testid="wa-templates-error"
            className="flex flex-wrap items-center justify-between gap-3 p-3.5 rounded-xl bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-sm mb-3"
          >
            <div className="flex items-center gap-2">
              <AlertCircle size={16} className="shrink-0" />
              <span>{templatesError}</span>
            </div>
            <button
              type="button"
              data-testid="wa-templates-retry-btn"
              disabled={refreshingTemplates}
              onClick={retryTemplates}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white dark:bg-zinc-800 border border-rose-200 dark:border-rose-700 text-xs font-semibold text-rose-700 dark:text-rose-200 hover:bg-rose-100 dark:hover:bg-zinc-700 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw size={13} />
              <span>Try again</span>
            </button>
          </div>
        )}

        {!templatesError && templates.length === 0 ? (
          <p className="text-sm text-zinc-500" data-testid="wa-no-templates">
            No templates yet. Your EZTRACK administrator must publish them first.
          </p>
        ) : templates.length > 0 ? (
          <div className="space-y-3">
            <p className="text-sm text-zinc-500" data-testid="wa-tpl-help">
              This is the text that goes for approval. EZTRACK fills each coloured box with the
              details of the member and your gym when it sends a message.
            </p>
            <div className="flex flex-wrap gap-2" role="group" aria-label="Filter templates">
              {TEMPLATE_FILTERS.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  data-testid={`wa-tpl-filter-${f.id}`}
                  aria-pressed={templateFilter === f.id}
                  onClick={() => {
                    setTemplateFilter(f.id);
                    setTemplatePage(1);
                  }}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer ${
                    templateFilter === f.id
                      ? "bg-primary text-white shadow-sm"
                      : "bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200 dark:hover:bg-zinc-700"
                  }`}
                >
                  {f.label} ({templates.filter(f.match).length})
                </button>
              ))}
            </div>
            {filteredTemplates.length === 0 && (
              <p className="text-sm text-zinc-500" data-testid="wa-tpl-filter-empty">
                {activeFilter.emptyText}
              </p>
            )}
            {pageTemplates.map((tpl) => {
              const statusMeta = TEMPLATE_STATUS_META[tpl.status] || TEMPLATE_STATUS_META.NOT_SENT;
              return (
                <div
                  key={tpl.id}
                  data-testid={`wa-tpl-card-${tpl.use}`}
                  className="p-4 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50/60 dark:bg-zinc-800/40 space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-bold text-zinc-900 dark:text-white">
                        {USE_LABELS[tpl.use] || tpl.use}
                      </span>
                      <span className="text-xs font-mono text-zinc-500">v{tpl.version}</span>
                      <span className="text-xs text-zinc-500" data-testid={`wa-tpl-cost-${tpl.use}`}>
                        {formatCost(tpl.cost)}
                      </span>
                      {tpl.newVersionAvailable && (
                        <span
                          data-testid={`wa-tpl-new-version-${tpl.use}`}
                          className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-300"
                        >
                          New version available
                        </span>
                      )}
                    </div>
                    <span
                      data-testid={`wa-tpl-status-${tpl.use}`}
                      className={`inline-flex px-2.5 py-0.5 rounded-full text-xs font-semibold ${statusMeta.cls}`}
                    >
                      {statusMeta.label}
                    </span>
                  </div>
                  <p
                    className="text-sm text-zinc-700 dark:text-zinc-300 whitespace-pre-wrap"
                    data-testid={`wa-tpl-body-${tpl.use}`}
                  >
                    <TemplateText body={tpl.body} />
                  </p>
                  {tpl.status === "REJECTED" && tpl.rejectReason && (
                    <p
                      className="text-xs text-rose-600 dark:text-rose-400"
                      data-testid={`wa-tpl-reject-reason-${tpl.use}`}
                    >
                      Reason: {tpl.rejectReason}
                    </p>
                  )}
                </div>
              );
            })}
            {pageCount > 1 && (
              <div className="flex items-center justify-between gap-3">
                <button
                  type="button"
                  data-testid="wa-tpl-prev"
                  disabled={currentPage <= 1}
                  onClick={() => setTemplatePage(currentPage - 1)}
                  className="px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs font-semibold text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 cursor-pointer disabled:opacity-50 disabled:cursor-default"
                >
                  Previous
                </button>
                <span className="text-xs text-zinc-500" data-testid="wa-tpl-page">
                  Page {currentPage} of {pageCount}
                </span>
                <button
                  type="button"
                  data-testid="wa-tpl-next"
                  disabled={currentPage >= pageCount}
                  onClick={() => setTemplatePage(currentPage + 1)}
                  className="px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs font-semibold text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 cursor-pointer disabled:opacity-50 disabled:cursor-default"
                >
                  Next
                </button>
              </div>
            )}
          </div>
        ) : null}

        {/* Send Test */}
        {isConnected && verifiedTemplates.length > 0 && (
          <div
            data-testid="wa-send-test-section"
            className="mt-6 pt-5 border-t border-zinc-200 dark:border-zinc-800 space-y-3"
          >
            <h3 className="text-sm font-bold text-zinc-900 dark:text-white">
              Send test
            </h3>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 max-w-2xl">
              <div>
                <label htmlFor="wa-test-template" className={labelStyle}>
                  Template
                </label>
                <select
                  id="wa-test-template"
                  data-testid="wa-test-template-select"
                  value={testTemplateId}
                  onChange={(e) => setTestTemplateId(e.target.value)}
                  className={inputStyle}
                >
                  {verifiedTemplates.map((t) => (
                    <option key={t.id} value={t.id}>
                      {USE_LABELS[t.use] || t.use}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="wa-test-phone" className={labelStyle}>
                  Phone
                </label>
                <input
                  id="wa-test-phone"
                  type="tel"
                  data-testid="wa-test-phone"
                  value={testPhone}
                  onChange={(e) => {
                    setTestPhone(e.target.value);
                    setTestError("");
                  }}
                  placeholder="9876543210"
                  className={inputStyle}
                />
              </div>
              <div className="flex items-end">
                <button
                  type="button"
                  data-testid="wa-send-test-btn"
                  disabled={sendingTest || !testPhone.trim() || !testTemplateId}
                  onClick={() => {
                    setTestError("");
                    setTestConfirmOpen(true);
                  }}
                  className="w-full inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-lg bg-primary hover:bg-teal-700 text-white text-sm font-semibold cursor-pointer disabled:opacity-50"
                >
                  <Send size={14} />
                  <span>{sendingTest ? "Sending..." : "Send test"}</span>
                </button>
              </div>
            </div>

            {testError && (
              <p className="text-sm text-rose-600 dark:text-rose-400" role="alert" data-testid="wa-test-error">
                {testError}
              </p>
            )}

            {activeTestMsg && (
              <div
                data-testid="wa-test-status-box"
                className="flex flex-wrap items-center gap-2 p-3 rounded-lg bg-zinc-50 dark:bg-zinc-800/60 border border-zinc-200 dark:border-zinc-700 text-sm max-w-2xl"
              >
                <CheckCircle2 size={16} className="text-primary shrink-0" />
                <span>Test message status:</span>
                <span className="font-bold text-zinc-900 dark:text-white" data-testid="wa-test-status">
                  {activeTestMsg.status}
                </span>
                {activeTestMsg.errorMessage && (
                  <span className="text-rose-600 dark:text-rose-400">
                    ({activeTestMsg.errorMessage})
                  </span>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 3. Recent Messages Card */}
      <div className={cardStyle} data-testid="wa-messages-card">
        <div className="flex items-center justify-between gap-3 mb-4">
          <h2 className="text-lg font-bold text-zinc-900 dark:text-white">
            Recent Messages
          </h2>
          <button
            type="button"
            data-testid="wa-refresh-messages-btn"
            disabled={refreshingMessages}
            onClick={refreshMessages}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs font-semibold text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 cursor-pointer disabled:opacity-50"
          >
            <RefreshCw size={13} />
            <span>Refresh</span>
          </button>
        </div>

        {messagesError && (
          <div
            role="alert"
            data-testid="wa-messages-error"
            className="flex flex-wrap items-center justify-between gap-3 p-3.5 rounded-xl bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-sm mb-3"
          >
            <div className="flex items-center gap-2">
              <AlertCircle size={16} className="shrink-0" />
              <span>{messagesError}</span>
            </div>
            <button
              type="button"
              data-testid="wa-messages-retry-btn"
              disabled={refreshingMessages}
              onClick={refreshMessages}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white dark:bg-zinc-800 border border-rose-200 dark:border-rose-700 text-xs font-semibold text-rose-700 dark:text-rose-200 hover:bg-rose-100 dark:hover:bg-zinc-700 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw size={13} />
              <span>Try again</span>
            </button>
          </div>
        )}

        {(!messagesError || messages.length > 0) && (
        <div className="overflow-x-auto">
          <table className="w-full text-sm" data-testid="wa-messages-table">
            <thead>
              <tr className="text-left text-xs uppercase text-zinc-500 border-b border-zinc-200 dark:border-zinc-800">
                <th className="p-2.5">Date</th>
                <th className="p-2.5">Template</th>
                <th className="p-2.5">Bill</th>
                <th className="p-2.5">Phone</th>
                <th className="p-2.5">Status</th>
                <th className="p-2.5">Cost</th>
                <th className="p-2.5">Error</th>
              </tr>
            </thead>
            <tbody>
              {!messagesError && messages.length === 0 && (
                <tr>
                  <td colSpan={7} className="p-6 text-center text-zinc-500" data-testid="wa-no-messages">
                    No messages yet.
                  </td>
                </tr>
              )}
              {messages.map((m) => {
                const cost = m.costActual !== null && m.costActual !== undefined ? m.costActual : m.costEstimate;
                return (
                  <tr
                    key={m.id}
                    data-testid={`wa-msg-row-${m.id}`}
                    className="border-b border-zinc-100 dark:border-zinc-800/60"
                  >
                    <td className="p-2.5 whitespace-nowrap text-xs text-zinc-600 dark:text-zinc-400">
                      {formatDateTime(m.createdAt)}
                    </td>
                    <td className="p-2.5 font-medium text-zinc-900 dark:text-white">
                      {USE_LABELS[m.templateUse] || m.templateUse || m.templateName || "Test message"}
                    </td>
                    <td className="p-2.5 text-xs" data-testid={`wa-msg-bill-${m.id}`}>
                      {m.invoiceNumber && <span className="block font-mono">{m.invoiceNumber}</span>}
                      {m.customerName && <span className="block">{m.customerName}</span>}
                    </td>
                    <td className="p-2.5 font-mono text-xs">{m.phone}</td>
                    <td className="p-2.5 font-semibold" data-testid={`wa-msg-status-${m.id}`}>
                      {m.status}
                    </td>
                    <td className="p-2.5 whitespace-nowrap">{formatCost(cost)}</td>
                    {["FAILED", "CANCELLED", "UNKNOWN"].includes(m.status) ? (
                      // The full reason. It can have more than one line.
                      <td className="p-2.5 text-xs text-rose-600 dark:text-rose-400 max-w-xs" data-testid={`wa-msg-reason-${m.id}`}>
                        {m.reason || m.errorMessage || (m.errorCode ? `Error ${m.errorCode}` : "—")}
                      </td>
                    ) : (
                      <td className="p-2.5 text-xs text-rose-600 dark:text-rose-400 max-w-xs truncate">
                        {m.errorMessage || (m.errorCode ? `Error ${m.errorCode}` : "—")}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        )}
      </div>

      {/* Modals */}
      <LocalConfirmModal
        isOpen={disconnectOpen}
        title="Disconnect WhatsApp?"
        message="Queued messages will be cancelled. Message history stays."
        confirmText="Disconnect"
        isDestructive={true}
        busy={disconnecting}
        dialogTestId="wa-disconnect-confirm-modal"
        confirmTestId="wa-disconnect-confirm"
        cancelTestId="wa-disconnect-cancel"
        onClose={() => setDisconnectOpen(false)}
        onConfirm={handleDisconnect}
      />

      <LocalConfirmModal
        isOpen={submitOpen}
        title="Send for verification?"
        message="Send all ready templates to Meta for verification?"
        confirmText="Send"
        isDestructive={false}
        busy={submittingTemplates}
        dialogTestId="wa-submit-confirm-modal"
        confirmTestId="wa-submit-confirm"
        cancelTestId="wa-submit-cancel"
        onClose={() => setSubmitOpen(false)}
        onConfirm={handleSubmitTemplates}
      />

      <LocalConfirmModal
        isOpen={testConfirmOpen}
        title="Send test message?"
        message={`Send to ${testPhone.trim()}? This sends 1 real message and costs about Rs ${testCostStr}.`}
        confirmText="Send"
        isDestructive={false}
        busy={sendingTest}
        dialogTestId="wa-test-confirm-modal"
        confirmTestId="wa-test-confirm"
        cancelTestId="wa-test-cancel"
        onClose={() => setTestConfirmOpen(false)}
        onConfirm={handleConfirmSendTest}
      />
    </div>
  );
}
